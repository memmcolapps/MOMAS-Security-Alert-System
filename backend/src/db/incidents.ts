// Incidents: the reports on the map, merging duplicates, and their stats.
import { bus } from "../events";
import { AUTO_APPROVAL_THRESHOLD, assessIncidentCandidate, scoreIncident, sourceFamily, sourceReliability } from "../osint/confidence";
import { describeSameEvent, stateOf } from "../osint/corroboration";
import { pool, queryWithRetry } from "./pool";
import { refreshSourceItemConfidence, upsertSourceItem } from "./osint";
import { createAuditLog } from "./audit";

/** Insert one incident. Returns the inserted row, or null on duplicate. */
export async function insertIncident(p) {
  const family = sourceFamily(p);
  const verificationStatus = p.verification_status || (p.verified ? "structured" : "unavailable");
  const eventDateConfirmed = p.event_date_confirmed === true || verificationStatus === "structured";
  const sourceItem = await upsertSourceItem({
    external_id: p.source_item_external_id || p.external_id,
    source_type: p.source_type,
    source: p.source,
    title: p.title,
    description: p.description,
    source_url: p.source_url,
    published_at: p.published_at || p.date,
    raw: {},
    status: "pending",
  });

  const { rows: configuredRows } = await queryWithRetry(
    `SELECT reliability_score
       FROM osint_sources
      WHERE enabled = TRUE
        AND source_type = $1
        AND (LOWER(name) = LOWER($2) OR locator = $3)
      ORDER BY reliability_score DESC
      LIMIT 1`,
    [p.source_type || "", p.source || "", p.source_url || ""],
  );
  const baseReliability = sourceReliability({
    ...p,
    source_reliability: configuredRows[0]?.reliability_score,
  });
  const { rows: historyRows } = await queryWithRetry(
    `SELECT COUNT(*)::int AS resolved,
            COUNT(*) FILTER (WHERE status IN ('incident', 'merged', 'linked'))::int AS approved
       FROM source_items
      WHERE source_family = $1
        AND reviewed_by IS NOT NULL
        AND status IN ('incident', 'merged', 'linked', 'dismissed', 'non_incident')`,
    [family],
  );
  const resolvedHistory = Number(historyRows[0]?.resolved || 0);
  const effectiveReliability = resolvedHistory
    ? Math.round((baseReliability * 5 + Number(historyRows[0]?.approved || 0) * 100) / (5 + resolvedHistory))
    : baseReliability;

  await queryWithRetry(
    `UPDATE source_items
        SET source_family = $2,
            event_type = $3,
            event_date = $4::DATE,
            event_date_confirmed = $5,
            event_state = $6,
            event_location = $7,
            event_lat = $8,
            event_lon = $9,
            verification_status = $10,
            classification_attempted_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [
      sourceItem.id,
      family,
      p.type,
      p.date,
      eventDateConfirmed,
      p.state,
      p.claimed_location || p.location,
      p.lat,
      p.lon,
      verificationStatus,
    ],
  );

  // Reports of the same event from other outlets. The search is wide on
  // purpose - the same state, a week either side - and describeSameEvent
  // (osint/corroboration.ts) decides. A backfill passes assessed_at to judge a
  // report as of when it arrived, with only the reports that existed then.
  const assessedAt = p.assessed_at ? new Date(p.assessed_at) : new Date();
  const eventState = stateOf(p);
  const { rows: nearby } = eventState
    ? await queryWithRetry(
        `SELECT * FROM source_items
          WHERE id <> $1
            AND event_date BETWEEN COALESCE($2::DATE, $4::DATE) - INTERVAL '7 days'
                               AND COALESCE($2::DATE, $4::DATE) + INTERVAL '7 days'
            AND (LOWER(event_state) LIKE $3 || '%' OR COALESCE(event_state, '') = '')
            AND status NOT IN ('dismissed', 'non_incident')
            AND created_at <= $4
          ORDER BY created_at DESC
          LIMIT 200`,
        [sourceItem.id, p.date || null, eventState, assessedAt],
      )
    : { rows: [] };
  const candidate = { ...p, content_text: sourceItem.content_text };
  const dbCorroborators = nearby.filter((item) => describeSameEvent(candidate, reportAsCandidate(item)));
  const corroborators = [
    ...dbCorroborators.map(reportAsCandidate),
    ...(Array.isArray(p.corroborating_sources) ? p.corroborating_sources : []),
  ];
  const assessment = assessIncidentCandidate({
    ...p,
    source_reliability: effectiveReliability,
    verification_status: verificationStatus,
    event_date_confirmed: eventDateConfirmed,
  }, corroborators, assessedAt);

  // The classifier's answer is kept with the report, so it can be published
  // later without classifying it again - when a second outlet finally
  // corroborates it, for instance.
  const classification = {
    external_id: p.external_id,
    title: p.title,
    description: p.description,
    date: p.date,
    location: p.location,
    claimed_location: p.claimed_location || null,
    state: p.state,
    lat: p.lat,
    lon: p.lon,
    type: p.type,
    severity: p.severity,
    fatalities: p.fatalities,
    victims: p.victims,
    source: p.source,
    source_url: p.source_url,
    source_type: p.source_type,
    published_at: p.published_at || null,
    event_date_confirmed: eventDateConfirmed,
    verification_status: verificationStatus,
    source_reliability: effectiveReliability,
  };
  await queryWithRetry(
    `UPDATE source_items
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            source_family = $5,
            status = CASE WHEN $6 THEN 'needs_review' ELSE status END,
            processed_at = CASE WHEN $6 THEN NOW() ELSE processed_at END,
            raw = COALESCE(raw, '{}'::jsonb) || jsonb_build_object('classification', $7::jsonb),
            updated_at = NOW()
      WHERE id = $1`,
    [
      sourceItem.id,
      assessment.score,
      assessment.reason,
      JSON.stringify(assessment.breakdown),
      assessment.sourceFamily,
      assessment.requiresHumanApproval,
      JSON.stringify(classification),
    ],
  );

  // Another outlet's report of this event is already an incident: this one is
  // more evidence for it, not a second incident.
  const published = dbCorroborators.find((item) => item.incident_id);
  if (published) {
    const incident = await attachReportToIncident(sourceItem.id, published.incident_id, {
      source: p.source,
      source_url: p.source_url,
      fatalities: p.fatalities,
      victims: p.victims,
      verification_status: verificationStatus,
    });
    if (incident) return { ...incident, linked: true };
  }

  const humanApproved = p.approval_status === "human_approved";
  if (assessment.score < AUTO_APPROVAL_THRESHOLD && !humanApproved) {
    // Not enough on its own, but it may be the second source an earlier
    // report was waiting for.
    await promoteCorroboratedReport({ ...candidate, id: sourceItem.id, created_at: assessedAt }, dbCorroborators, assessedAt);
    return null;
  }

  return publishIncident(p, assessment, sourceItem.id, dbCorroborators.map((item) => item.id), humanApproved);
}

/** A stored report in the shape the scoring and matching code reads. */
export function reportAsCandidate(item) {
  return {
    ...item,
    date: item.event_date?.toISOString?.().slice(0, 10) || item.event_date,
    state: item.event_state,
    lat: item.event_lat,
    lon: item.event_lon,
    claimed_location: item.event_location,
    type: item.event_type,
  };
}

/** Insert an incident from a report and attach the reports that corroborate it. */
export async function publishIncident(p, assessment, sourceItemId, linkedIds, humanApproved) {
  const result = await queryWithRetry(
    `
    INSERT INTO incidents
      (external_id, title, description, date, location, state, lat, lon,
       type, severity, fatalities, victims, source, source_url, source_type, verified,
       confidence_score, confidence_reason, confidence_breakdown,
       approval_status, approved_by, approved_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,NOW())
    ON CONFLICT (external_id) DO NOTHING
    RETURNING *
  `,
    [
      p.external_id,
      p.title,
      p.description,
      p.date,
      p.location,
      p.state,
      p.lat,
      p.lon,
      p.type,
      p.severity,
      p.fatalities,
      p.victims,
      p.source,
      p.source_url,
      p.source_type,
      1,
      assessment.score,
      assessment.reason,
      JSON.stringify(assessment.breakdown),
      humanApproved ? "human_approved" : "auto_approved",
      p.approved_by || null,
    ],
  );
  const row = result.rows[0] || null;
  if (row) {
    await queryWithRetry(
      `UPDATE source_items
          SET incident_id = $2,
              status = CASE WHEN id = $1 THEN 'incident' ELSE 'linked' END,
              processed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1 OR id = ANY($3::int[])`,
      [sourceItemId, row.id, linkedIds],
    );
    await createAuditLog({
      organization_id: null,
      actor_user_id: p.approved_by || null,
      action: humanApproved ? "osint.human_approved" : "osint.auto_approved",
      target_type: "incident",
      target_id: row.id,
      metadata: {
        evidence_score: assessment.score,
        independent_sources: assessment.breakdown.independent_sources,
        source_families: assessment.breakdown.source_families,
      },
    }).catch(() => null);
    bus.emit("incident:new", row);
  }
  return row;
}

/** Attach a report to an incident another outlet's report already created. */
export async function attachReportToIncident(sourceItemId, incidentId, report) {
  await queryWithRetry(
    `UPDATE source_items
        SET incident_id = $2, status = 'linked', processed_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [sourceItemId, incidentId],
  );
  await mergeIntoIncident(incidentId, report);
  return refreshIncidentConfidence(incidentId);
}

/**
 * A new report that cannot publish on its own may complete an earlier one:
 * the earlier report had everything but a second outlet, and now has it. The
 * earlier report is re-scored with the newcomer as corroboration, and the
 * first that clears the bar is published from its stored classification.
 */
export async function promoteCorroboratedReport(newReport, matches, assessedAt) {
  for (const earlier of matches) {
    const stored = earlier.raw?.classification;
    if (earlier.status !== "needs_review" || earlier.incident_id || !stored) continue;
    const earlierCandidate = reportAsCandidate(earlier);
    const support = [newReport, ...matches.filter((item) => item.id !== earlier.id).map(reportAsCandidate)]
      .filter((other) => describeSameEvent(earlierCandidate, other));
    const assessment = assessIncidentCandidate({
      ...earlierCandidate,
      ...stored,
      source_reliability: stored.source_reliability,
    }, support, assessedAt);
    if (assessment.score < AUTO_APPROVAL_THRESHOLD) continue;
    await queryWithRetry(
      `UPDATE source_items
          SET confidence_score = $2, confidence_reason = $3, confidence_breakdown = $4::jsonb, updated_at = NOW()
        WHERE id = $1`,
      [earlier.id, assessment.score, assessment.reason, JSON.stringify(assessment.breakdown)],
    );
    return publishIncident(
      stored,
      assessment,
      earlier.id,
      support.map((item) => item.id).filter(Boolean),
      false,
    );
  }
  return null;
}

/** Log a scrape run. */
export async function logScrape(p) {
  await pool.query(
    `
    INSERT INTO scrape_logs (source, status, items_found, items_added, error)
    VALUES ($1,$2,$3,$4,$5)
  `,
    [
      p.source,
      p.status,
      p.items_found ?? 0,
      p.items_added ?? 0,
      p.error ?? null,
    ],
  );
}

/** Get incidents with optional filters + pagination. */
export async function getIncidents({
  state,
  type,
  severity,
  from,
  to,
  limit = 100,
  offset = 0,
  allowedStates,
  allStates = true,
}: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (state) {
    conds.push(`state    = $${i++}`);
    vals.push(state);
  }
  if (type) {
    conds.push(`type     = $${i++}`);
    vals.push(type);
  }
  if (severity) {
    conds.push(`severity = $${i++}`);
    vals.push(severity);
  }
  if (from) {
    conds.push(`date    >= $${i++}`);
    vals.push(from);
  }
  if (to) {
    conds.push(`date    <= $${i++}`);
    vals.push(to);
  }
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }

  vals.push(Math.min(Number(limit) || 100, 500), Number(offset) || 0);

  // Page the incidents first, then count evidence for that page only. Joining
  // a GROUP BY over source_items aggregated the whole scraped archive on every
  // request, however few incidents came back.
  const { rows } = await queryWithRetry(
    `
    WITH page AS (
      SELECT i.*
        FROM incidents i
       WHERE ${conds.join(" AND ")}
       ORDER BY i.date DESC, i.id DESC
       LIMIT $${i++} OFFSET $${i}
    )
    SELECT page.*,
           COALESCE(ev.evidence_count, 0)::int AS evidence_count,
           COALESCE(ev.source_count, 0)::int AS evidence_source_count
      FROM page
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS evidence_count,
               COUNT(DISTINCT COALESCE(source_type, '') || ':' || COALESCE(source, ''))::int AS source_count
          FROM source_items
         WHERE incident_id = page.id
      ) ev ON true
     ORDER BY page.date DESC, page.id DESC
  `,
    vals,
  );

  return rows;
}

/** Count + aggregate incidents matching the same filters. */
export async function countIncidents({ state, type, severity, from, to, allowedStates, allStates = true }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (state)    { conds.push(`state    = $${i++}`); vals.push(state); }
  if (type)     { conds.push(`type     = $${i++}`); vals.push(type); }
  if (severity) { conds.push(`severity = $${i++}`); vals.push(severity); }
  if (from)     { conds.push(`date    >= $${i++}`); vals.push(from); }
  if (to)       { conds.push(`date    <= $${i++}`); vals.push(to); }
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }

  const { rows } = await queryWithRetry(
    `SELECT
       COUNT(*)::int                       AS total,
       COALESCE(SUM(fatalities), 0)::int   AS sum_fatalities,
       COALESCE(SUM(victims),    0)::int   AS sum_victims
     FROM incidents WHERE ${conds.join(" AND ")}`,
    vals,
  );
  return rows[0];
}

/** Check which external_ids already exist (for dedup before LLM classification). */
export async function existingExternalIds(ids) {
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    `SELECT external_id FROM incidents WHERE external_id = ANY($1)`,
    [ids],
  );
  return new Set(rows.map((r) => r.external_id));
}

/**
 * The stored id for each of these article links, where one exists. Lets a
 * scraper keep an article's original id when the way ids are built changes,
 * instead of treating every stored article as new.
 */
export async function externalIdsByUrl(urls) {
  const clean = [...new Set(urls.filter(Boolean))];
  if (!clean.length) return new Map();
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (source_url) source_url, external_id
       FROM source_items
      WHERE source_url = ANY($1)
      ORDER BY source_url, created_at ASC`,
    [clean],
  );
  return new Map(rows.map((row) => [row.source_url, row.external_id]));
}

/** An article link without tracking parameters or fragment, for comparing. */
export function articleUrl(url) {
  return String(url || "").split("#")[0].split("?")[0].replace(/\/$/, "").toLowerCase();
}

/**
 * Links among these that another stored report already carries - the same
 * publisher article reached through a different feed (Punch via its own RSS
 * with tracking parameters, and again via NewsAPI without). Compared without
 * query strings; returns the matching links in that form.
 */
export async function processedSourceUrls(urls, exceptIds = []) {
  const clean = [...new Set(urls.filter(Boolean).map(articleUrl))].filter(Boolean);
  if (!clean.length) return new Set();
  const { rows } = await pool.query(
    `SELECT DISTINCT rtrim(lower(split_part(split_part(source_url, '#', 1), '?', 1)), '/') AS url
       FROM source_items
      WHERE rtrim(lower(split_part(split_part(source_url, '#', 1), '?', 1)), '/') = ANY($1)
        AND processed_at IS NOT NULL
        AND NOT (external_id = ANY($2))`,
    [clean, exceptIds],
  );
  return new Set(rows.map((row) => row.url));
}

export async function existingProcessedSourceItemIds(ids) {
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    `SELECT external_id FROM source_items
      WHERE external_id = ANY($1)
        AND processed_at IS NOT NULL
        AND status IN ('incident', 'merged', 'non_incident', 'dismissed', 'linked', 'needs_review')`,
    [ids],
  );
  return new Set(rows.map((r) => r.external_id));
}

/** Find incidents matching a fingerprint within the dedup window. */
export async function findMatchingIncidents({ date, state, type }) {
  const { rows } = await pool.query(
    `SELECT id, date, state, type, fatalities, victims, title, description,
            report_count, sources, severity
     FROM incidents
     WHERE date >= $1::DATE - INTERVAL '1 day'
       AND date <= $1::DATE + INTERVAL '1 day'
       AND type = $2::TEXT
       AND (state IS NULL OR LOWER(state) = $3::TEXT OR $3::TEXT IS NULL)
     ORDER BY date DESC, report_count DESC`,
    [date, type, state?.toLowerCase() || null],
  );
  return rows;
}

/**
 * Merge a new report into an existing incident.
 * Updates report_count, sources array, and takes the max casualty count.
 * Returns true if merged successfully.
 */
export async function mergeIntoIncident(incidentId, { source, source_url, fatalities, victims, verification_status }) {
  if (!["confirmed", "structured", "human_approved"].includes(String(verification_status || ""))) {
    return false;
  }
  const result = await queryWithRetry(
    `UPDATE incidents
     SET report_count = report_count + 1,
        sources = jsonb_build_array(
          jsonb_build_object('source', $2::TEXT, 'url', $3::TEXT)
        ) || sources,
        fatalities = GREATEST(fatalities, $4::INTEGER),
        victims = GREATEST(victims, $5::INTEGER),
         updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [incidentId, source, source_url, fatalities || 0, victims || 0],
  );
  return result.rowCount > 0;
}

/** Aggregate stats + breakdowns for the dashboard. */
export async function getStats(scope: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;
  if (!scope.allStates) {
    const states = Array.isArray(scope.allowedStates) ? scope.allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }
  const where = conds.join(" AND ");
  const {
    rows: [stats],
  } = await pool.query(`
    SELECT
      COUNT(*)::int                                                  AS total,
      COALESCE(SUM(fatalities), 0)::int                             AS total_fatalities,
      COALESCE(SUM(victims),    0)::int                             AS total_victims,
      COUNT(*) FILTER (WHERE severity = 'RED')::int                 AS red_count,
      COUNT(*) FILTER (WHERE severity = 'ORANGE')::int              AS orange_count,
      COUNT(*) FILTER (WHERE severity = 'YELLOW')::int              AS yellow_count,
      COUNT(*) FILTER (WHERE severity = 'BLUE')::int                AS blue_count,
      COUNT(*) FILTER (WHERE source_type = 'acled')::int            AS acled_count,
      COUNT(*) FILTER (WHERE source_type = 'rss')::int              AS rss_count,
      COUNT(DISTINCT state) FILTER (WHERE state IS NOT NULL)::int   AS states_affected
    FROM incidents WHERE ${where}
  `, vals);

  const { rows: byState } = await pool.query(`
    SELECT state, COUNT(*)::int AS count, COALESCE(SUM(fatalities),0)::int AS fatalities
    FROM incidents WHERE state IS NOT NULL AND ${where}
    GROUP BY state ORDER BY count DESC LIMIT 15
  `, vals);

  const { rows: byType } = await pool.query(`
    SELECT type, COUNT(*)::int AS count
    FROM incidents WHERE ${where} GROUP BY type ORDER BY count DESC
  `, vals);

  const { rows: last30 } = await pool.query(`
    SELECT date::text, COUNT(*)::int AS count
    FROM incidents
    WHERE date >= NOW() - INTERVAL '30 days' AND ${where}
    GROUP BY date ORDER BY date
  `, vals);

  const { rows: logs } = await pool.query(`
    SELECT * FROM scrape_logs ORDER BY created_at DESC LIMIT 20
  `);

  return { stats, byState, byType, last30, logs };
}

/** Get a single incident by id. */
export async function getById(id) {
  const { rows } = await pool.query("SELECT * FROM incidents WHERE id = $1", [
    id,
  ]);
  return rows[0] ?? null;
}

/**
 * An incident, but only when it falls inside the caller's state scope.
 *
 * getById stays unscoped for internal callers - evidence confidence refresh,
 * OSINT promotion - which act on an incident they already resolved. Route
 * handlers must use this instead: incident ids are SERIAL, so a detail read
 * that skips the same predicate the list applies lets any tenant walk the
 * entire corpus by counting upwards.
 */
export async function getIncidentInScope(id, scope: any = {}) {
  const { allStates = true, allowedStates } = scope || {};
  const values: any[] = [id];
  let condition = "";
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) return null;
    values.push(states);
    condition = " AND state = ANY($2)";
  }
  const { rows } = await pool.query(
    `SELECT * FROM incidents WHERE id = $1${condition}`,
    values,
  );
  return rows[0] ?? null;
}

export async function getIncidentEvidence(incidentId) {
  const { rows } = await queryWithRetry(
    `SELECT si.*, u.email AS reviewed_by_email
       FROM source_items si
       LEFT JOIN users u ON u.id = si.reviewed_by
      WHERE si.incident_id = $1
      ORDER BY COALESCE(si.published_at, si.created_at) DESC, si.id DESC`,
    [incidentId],
  );
  return rows;
}

export async function refreshIncidentConfidence(incidentId) {
  const incident = await getById(incidentId);
  if (!incident) return null;
  const evidence = await getIncidentEvidence(incidentId);
  const scoredEvidence = [];
  for (const item of evidence) {
    if (!Number(item.confidence_score)) {
      scoredEvidence.push((await refreshSourceItemConfidence(item.id)) || item);
    } else {
      scoredEvidence.push(item);
    }
  }
  const confidence = scoreIncident(incident, scoredEvidence);
  const { rows } = await queryWithRetry(
    `UPDATE incidents
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [incidentId, confidence.score, confidence.reason, JSON.stringify(confidence.breakdown || {})],
  );
  return rows[0] ?? null;
}

/** What a purge would destroy. Recorded in the audit entry, since afterwards
 *  there is nothing left to count. */
export async function countAllIncidents() {
  const { rows } = await pool.query(
    `SELECT (SELECT COUNT(*)::int FROM incidents)   AS incidents,
            (SELECT COUNT(*)::int FROM scrape_logs) AS scrape_logs`,
  );
  return rows[0] ?? { incidents: 0, scrape_logs: 0 };
}

/** Clear all incidents and scrape logs. */
export async function clearAll() {
  await pool.query("DELETE FROM incidents");
  await pool.query("DELETE FROM scrape_logs");
  console.log("[DB] All incidents and scrape logs cleared");
}
