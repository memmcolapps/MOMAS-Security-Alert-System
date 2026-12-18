// OSINT pipeline: scraped source items, sources, watchlists, entities, alerts and analytics.
import { scoreEvidenceItem } from "../osint/confidence";
import { queryWithRetry } from "./pool";
import { refreshIncidentConfidence } from "./incidents";

// Only numbered placeholders enter the SQL. Values (including JSON and dates)
// still go through the same pg parameter conversion as single-row writes.
function valueRows(rows: any[][]) {
  let index = 0;
  const values = rows.map((row) => "(" + row.map(() => `$${++index}`).join(",") + ")").join(",");
  return { values, params: rows.flat() };
}

async function writeSources(items: any[]) {
  const { values, params } = valueRows(items.map((p) => [
    p.external_id, p.source_type, p.source ?? null, p.title ?? null, p.description ?? null,
    p.content_text ?? null, p.source_url ?? null, p.published_at ?? null, p.raw ?? {}, p.status ?? "pending",
  ]));
  const { rows } = await queryWithRetry(`
    INSERT INTO source_items
      (external_id, source_type, source, title, description, content_text,
       source_url, published_at, raw, status)
    VALUES ${values}
    ON CONFLICT (external_id) DO UPDATE SET
      source_type  = EXCLUDED.source_type,
      source       = COALESCE(EXCLUDED.source, source_items.source),
      title        = COALESCE(EXCLUDED.title, source_items.title),
      description  = COALESCE(EXCLUDED.description, source_items.description),
      content_text = COALESCE(NULLIF(EXCLUDED.content_text, ''), source_items.content_text),
      source_url   = COALESCE(EXCLUDED.source_url, source_items.source_url),
      published_at = COALESCE(EXCLUDED.published_at, source_items.published_at),
      raw          = CASE
                       WHEN EXCLUDED.raw = '{}'::jsonb THEN source_items.raw
                       ELSE EXCLUDED.raw
                     END,
      updated_at   = NOW()
    RETURNING *, (xmax = 0) AS _inserted
  `, params);
  return rows;
}

export async function upsertSourceItem(item) {
  const rows = await writeSources([item]);
  return rows[0] || null;
}

export async function upsertSourceItems(items) {
  const rows = [];
  for (let start = 0; start < items.length;) {
    // Postgres cannot update the same key twice in one INSERT. Split before
    // duplicates so only the first occurrence can count as newly inserted.
    const keys = new Set<string>();
    let end = start;
    while (end < items.length && end - start < 100) {
      const key = String(items[end].external_id);
      if (keys.has(key)) break;
      keys.add(key);
      end++;
    }
    const batch = items.slice(start, end);
    try {
      const saved = await writeSources(batch);
      const byKey = new Map(saved.map((row) => [row.external_id, row]));
      for (const key of keys) rows.push(byKey.get(key));
    } catch (error) {
      // For invalid data or conflicting lock order the statement rolled back.
      // Retain the previous per-item behaviour up to the first failing item.
      if (batch.length === 1 || !/^(22|23|40P01)/.test(error?.code)) throw error;
      for (const item of batch) rows.push(await upsertSourceItem(item));
    }
    start = end;
  }
  return rows;
}

export async function markSourceItemProcessed(externalId, { status, incident_id = null, content_text = null }) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = $2::TEXT,
           incident_id = COALESCE($3::INTEGER, incident_id),
           content_text = COALESCE(NULLIF($4::TEXT, ''), content_text),
           classification_error = NULL,
           classification_attempted_at = NOW(),
           processed_at = NOW(),
           updated_at = NOW()
     WHERE external_id = $1
     RETURNING id, incident_id
  `,
    [externalId, status, incident_id, content_text],
  );
  const row = rows[0];
  if (row) await refreshSourceItemConfidence(row.id).catch(() => null);
  if (row?.incident_id) await refreshIncidentConfidence(row.incident_id).catch(() => null);
}

export async function markSourceItemClassificationFailed(externalId, error = "Classifier unavailable", contentText = null) {
  const { rows } = await queryWithRetry(
    `UPDATE source_items
        SET status = 'classification_failed',
            content_text = COALESCE(NULLIF($3::TEXT, ''), content_text),
            classification_error = $2,
            classification_attempted_at = NOW(),
            processed_at = NULL,
            updated_at = NOW()
      WHERE external_id = $1
      RETURNING id`,
    [externalId, String(error || "Classifier unavailable").slice(0, 1000), contentText],
  );
  return rows[0] ?? null;
}

export function normalizeSourceItemStatus(status) {
  const value = String(status || "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (!value || value === "all") return "all";
  if (value === "nonincident") return "non_incident";
  if (value === "needsreview") return "needs_review";
  return value;
}

export function addSourceItemStatusCondition(conds, vals, i, status) {
  const normalized = normalizeSourceItemStatus(status);
  if (!normalized || normalized === "all") return i;
  if (normalized === "attention") {
    conds.push(`si.status = 'needs_review'`);
    return i;
  }
  if (normalized === "incident") {
    conds.push(`(si.status IN ('incident', 'merged', 'linked') OR si.incident_id IS NOT NULL)`);
    return i;
  }
  if (normalized === "non_incident") {
    conds.push(`si.status IN ('non_incident', 'non-incident', 'non incident')`);
    return i;
  }
  conds.push(`si.status = $${i++}`);
  vals.push(normalized);
  return i;
}

export async function listSourceItems({
  status,
  source_type,
  q,
  limit = 100,
  offset = 0,
  organizationId = null,
}: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (organizationId) {
    conds.push(`(si.organization_id IS NULL OR si.organization_id = $${i++})`);
    vals.push(organizationId);
  }
  i = addSourceItemStatusCondition(conds, vals, i, status);
  if (source_type && source_type !== "all") {
    conds.push(`si.source_type = $${i++}`);
    vals.push(source_type);
  }
  if (q) {
    conds.push(`(
      si.title ILIKE $${i}
      OR si.description ILIKE $${i}
      OR si.content_text ILIKE $${i}
      OR si.source ILIKE $${i}
    )`);
    vals.push(`%${q}%`);
    i++;
  }

  vals.push(Math.min(Number(limit) || 50, 200), Number(offset) || 0);
  const { rows } = await queryWithRetry(
    `
    SELECT si.id,
           si.external_id,
           si.source_type,
           si.source,
           si.title,
           si.description,
           si.source_url,
           si.published_at,
           si.status,
           si.incident_id,
           si.processed_at,
           si.created_at,
           si.updated_at,
           si.analyst_note,
           si.reviewed_at,
           si.confidence_score,
           si.confidence_reason,
           si.confidence_breakdown,
           si.verification_status,
           si.event_type,
           si.event_date,
           si.event_date_confirmed,
           si.event_state,
           si.event_location,
           si.source_family,
           i.title AS incident_title,
           i.date AS incident_date,
           u.email AS reviewed_by_email
      FROM source_items si
      LEFT JOIN incidents i ON i.id = si.incident_id
      LEFT JOIN users u ON u.id = si.reviewed_by
     WHERE ${conds.join(" AND ")}
     ORDER BY si.created_at DESC, si.id DESC
     LIMIT $${i++} OFFSET $${i}
  `,
    vals,
  );
  return rows;
}

export async function countSourceItems({ status, source_type, q, organizationId = null }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (organizationId) {
    conds.push(`(si.organization_id IS NULL OR si.organization_id = $${i++})`);
    vals.push(organizationId);
  }
  i = addSourceItemStatusCondition(conds, vals, i, status);
  if (source_type && source_type !== "all") {
    conds.push(`si.source_type = $${i++}`);
    vals.push(source_type);
  }
  if (q) {
    conds.push(`(
      si.title ILIKE $${i}
      OR si.description ILIKE $${i}
      OR si.content_text ILIKE $${i}
      OR si.source ILIKE $${i}
    )`);
    vals.push(`%${q}%`);
    i++;
  }

  const { rows } = await queryWithRetry(
    `SELECT COUNT(*)::int AS total FROM source_items si WHERE ${conds.join(" AND ")}`,
    vals,
  );
  return rows[0] || { total: 0 };
}

export async function getSourceItem(id, organizationId = null) {
  const { rows } = await queryWithRetry(
    `SELECT si.*, i.title AS incident_title, i.date AS incident_date, u.email AS reviewed_by_email
       FROM source_items si
       LEFT JOIN incidents i ON i.id = si.incident_id
       LEFT JOIN users u ON u.id = si.reviewed_by
      WHERE si.id = $1
        AND ($2::INTEGER IS NULL OR si.organization_id IS NULL OR si.organization_id = $2)`,
    [id, organizationId],
  );
  return rows[0] ?? null;
}

export async function updateSourceItemReview(id, { status, analyst_note, reviewed_by, confidence_score, confidence_reason, organization_id = null }) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = COALESCE($2::TEXT, status),
           analyst_note = $3::TEXT,
           reviewed_by = COALESCE($4::INTEGER, reviewed_by),
           reviewed_at = NOW(),
           confidence_score = COALESCE($5::INTEGER, confidence_score),
           confidence_reason = COALESCE($6::TEXT, confidence_reason),
           organization_id = COALESCE(organization_id, $7::INTEGER),
           processed_at = CASE
             WHEN COALESCE($2::TEXT, status) IN ('dismissed', 'linked', 'incident', 'merged', 'non_incident')
             THEN NOW()
             ELSE processed_at
           END,
           updated_at = NOW()
     WHERE id = $1
       AND ($7::INTEGER IS NULL OR organization_id IS NULL OR organization_id = $7)
     RETURNING *
  `,
    [
      id,
      status || null,
      analyst_note ?? null,
      reviewed_by || null,
      Number.isInteger(confidence_score) ? confidence_score : null,
      confidence_reason || null,
      organization_id,
    ],
  );
  const row = rows[0] ?? null;
  if (row) {
    const refreshed = await refreshSourceItemConfidence(row.id).catch(() => null);
    if (row.incident_id) await refreshIncidentConfidence(row.incident_id).catch(() => null);
    return refreshed || row;
  }
  return null;
}

export async function linkSourceItemToIncident(
  id,
  incidentId,
  { analyst_note, reviewed_by, organization_id = null }: any = {},
) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = 'linked',
           incident_id = $2,
           analyst_note = COALESCE($3::TEXT, analyst_note),
           reviewed_by = COALESCE($4::INTEGER, reviewed_by),
           reviewed_at = NOW(),
           organization_id = COALESCE(organization_id, $5::INTEGER),
           processed_at = NOW(),
           updated_at = NOW()
     WHERE id = $1
       AND ($5::INTEGER IS NULL OR organization_id IS NULL OR organization_id = $5)
     RETURNING *
  `,
    [id, incidentId, analyst_note ?? null, reviewed_by || null, organization_id],
  );
  const row = rows[0] ?? null;
  if (row) {
    await refreshSourceItemConfidence(row.id).catch(() => null);
    await refreshIncidentConfidence(incidentId).catch(() => null);
  }
  return row;
}

export async function refreshSourceItemConfidence(id) {
  const item = await getSourceItem(id);
  if (!item) return null;
  const confidence = scoreEvidenceItem(item);
  const { rows } = await queryWithRetry(
    `UPDATE source_items
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [id, confidence.score, confidence.reason, JSON.stringify(confidence.breakdown || {})],
  );
  return rows[0] ?? null;
}

export async function listOsintSources() {
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_sources ORDER BY enabled DESC, source_type, name`,
  );
  return rows;
}

export async function upsertOsintSource(p) {
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_sources
       (name, source_type, locator, keywords, reliability_score, cadence_minutes, enabled, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (source_type, locator) DO UPDATE SET
       name = EXCLUDED.name,
       keywords = EXCLUDED.keywords,
       reliability_score = EXCLUDED.reliability_score,
       cadence_minutes = EXCLUDED.cadence_minutes,
       enabled = EXCLUDED.enabled,
       notes = EXCLUDED.notes,
       updated_at = NOW()
     RETURNING *`,
    [
      p.name,
      p.source_type,
      p.locator,
      p.keywords || "",
      Math.max(0, Math.min(100, Number(p.reliability_score ?? 50))),
      Math.max(1, Number(p.cadence_minutes || 30)),
      p.enabled !== false,
      p.notes || null,
    ],
  );
  return rows[0];
}

export async function deleteOsintSource(id) {
  const { rowCount } = await queryWithRetry(
    `DELETE FROM osint_sources WHERE id = $1`,
    [id],
  );
  return rowCount > 0;
}

export async function discoveredOsintSources() {
  const { rows } = await queryWithRetry(
    `SELECT source_type,
            COALESCE(source, source_type) AS name,
            COALESCE(source, source_type) AS locator,
            COUNT(*)::int AS item_count,
            MAX(created_at) AS last_seen
       FROM source_items
      GROUP BY source_type, COALESCE(source, source_type)
      ORDER BY item_count DESC
      LIMIT 100`,
  );
  return rows;
}

export async function listWatchlists({ organizationId = null } = {}) {
  const vals = [];
  const conds = ["1=1"];
  if (organizationId) {
    vals.push(organizationId);
    conds.push(`(organization_id = $${vals.length} OR organization_id IS NULL)`);
  }
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_watchlists
      WHERE ${conds.join(" AND ")}
      ORDER BY enabled DESC, updated_at DESC, id DESC`,
    vals,
  );
  return rows;
}

export async function upsertWatchlist(p) {
  if (p.id) {
    const { rows } = await queryWithRetry(
      `UPDATE osint_watchlists
          SET name = COALESCE($2, name),
              query_text = COALESCE($3, query_text),
              severity = COALESCE($4, severity),
              enabled = COALESCE($5, enabled),
              rule_type = COALESCE($6, rule_type),
              min_confidence = COALESCE($7, min_confidence),
              window_hours = COALESCE($8, window_hours),
              updated_at = NOW()
        WHERE id = $1
          AND ($9::INTEGER IS NULL OR organization_id = $9)
        RETURNING *`,
      [
        p.id,
        p.name || null,
        p.query_text || null,
        p.severity || null,
        typeof p.enabled === "boolean" ? p.enabled : null,
        p.rule_type || null,
        Number.isFinite(Number(p.min_confidence)) ? Number(p.min_confidence) : null,
        Number.isFinite(Number(p.window_hours)) ? Number(p.window_hours) : null,
        p.organization_id || null,
      ],
    );
    return rows[0] ?? null;
  }
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_watchlists
       (organization_id, name, query_text, severity, enabled, created_by, rule_type, min_confidence, window_hours)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      p.organization_id || null,
      p.name,
      p.query_text,
      p.severity || "YELLOW",
      p.enabled !== false,
      p.created_by || null,
      p.rule_type || "all_terms",
      Math.max(0, Math.min(100, Number(p.min_confidence || 0))),
      Math.max(1, Number(p.window_hours || 24)),
    ],
  );
  return rows[0];
}

export async function deleteWatchlist(id, organizationId = null) {
  const { rowCount } = await queryWithRetry(
    `DELETE FROM osint_watchlists
      WHERE id = $1
        AND ($2::INTEGER IS NULL OR organization_id = $2)`,
    [id, organizationId],
  );
  return rowCount > 0;
}

// The extractor de-duplicates (type, value) within each source item.
export async function writeOsintEntities(entities: any[], returnRows = false) {
  if (!entities.length) return [];
  const { values, params } = valueRows(entities.map((e) => [e.source_item_id, e.entity_type, e.value, e.confidence || 70]));
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_entities (source_item_id, entity_type, value, confidence)
     VALUES ${values}
     ON CONFLICT (source_item_id, entity_type, value) DO UPDATE SET
       confidence = GREATEST(osint_entities.confidence, EXCLUDED.confidence)
     ${returnRows ? "RETURNING *" : ""}`,
    params,
  );
  return rows;
}

export async function upsertOsintEntities(sourceItemId, entities) {
  return writeOsintEntities((entities || []).map((e) => ({ ...e, source_item_id: sourceItemId })), true);
}

export async function listEntitiesForSourceItem(sourceItemId) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_entities WHERE source_item_id = $1 ORDER BY entity_type, value`,
    [sourceItemId],
  );
  return rows;
}

export async function listOsintEntities({ q, entity_type, limit = 100 }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;
  if (q) {
    conds.push(`value ILIKE $${i++}`);
    vals.push(`%${q}%`);
  }
  if (entity_type && entity_type !== "all") {
    conds.push(`entity_type = $${i++}`);
    vals.push(entity_type);
  }
  vals.push(Math.min(Number(limit) || 100, 500));
  const { rows } = await queryWithRetry(
    `SELECT entity_type, value, COUNT(*)::int AS mentions, MAX(created_at) AS last_seen
       FROM osint_entities
      WHERE ${conds.join(" AND ")}
      GROUP BY entity_type, value
      ORDER BY mentions DESC, last_seen DESC
      LIMIT $${i}`,
    vals,
  );
  return rows;
}

export async function upsertOsintAlerts(alerts: any[]) {
  if (!alerts.length) return [];
  const { values, params } = valueRows(alerts.map((a) => [
    a.watchlist_id, a.source_item_id, a.title || null, a.reason || null, a.score || 0,
  ]));
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_alerts (watchlist_id, source_item_id, title, reason, score)
     VALUES ${values}
     ON CONFLICT (watchlist_id, source_item_id) DO UPDATE SET
       title = EXCLUDED.title,
       reason = EXCLUDED.reason,
       score = EXCLUDED.score,
       matched_at = NOW(),
       updated_at = NOW()
     RETURNING *, xmax = 0 AS created`,
    params,
  );
  // RETURNING order is unspecified. Publish alerts in item/watchlist order.
  const key = (a) => `${a.source_item_id}:${a.watchlist_id}`;
  const saved = new Map(rows.map((row) => [key(row), row]));
  return alerts.map((a) => saved.get(key(a)));
}

export async function upsertOsintAlert(alert) {
  const rows = await upsertOsintAlerts([alert]);
  return rows[0];
}

export async function listOsintAlerts({ status = "new", limit = 100, organizationId = null } = {}) {
  const vals = [];
  const conds = ["1=1"];
  let i = 1;
  if (status && status !== "all") {
    conds.push(`a.status = $${i++}`);
    vals.push(status);
  }
  if (organizationId) {
    conds.push(`w.organization_id = $${i++}`);
    vals.push(organizationId);
  }
  vals.push(Math.min(Number(limit) || 100, 500));
  const { rows } = await queryWithRetry(
    `SELECT a.*, w.name AS watchlist_name, w.severity AS watchlist_severity,
            si.source_type, si.source, si.source_url, si.published_at
       FROM osint_alerts a
       LEFT JOIN osint_watchlists w ON w.id = a.watchlist_id
       LEFT JOIN source_items si ON si.id = a.source_item_id
      WHERE ${conds.join(" AND ")}
      ORDER BY a.matched_at DESC
      LIMIT $${i}`,
    vals,
  );
  return rows;
}

export async function updateOsintAlertStatus(id, status, organizationId = null) {
  const { rows } = await queryWithRetry(
    `UPDATE osint_alerts a
        SET status = $2,
            updated_at = NOW()
       FROM osint_watchlists w
      WHERE a.id = $1
        AND w.id = a.watchlist_id
        AND ($3::INTEGER IS NULL OR w.organization_id = $3)
     RETURNING a.*`,
    [id, status, organizationId],
  );
  return rows[0] ?? null;
}

export async function recentSourceItems({ hours = 24, limit = 500 } = {}) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM source_items
      WHERE created_at >= NOW() - ($1::TEXT || ' hours')::INTERVAL
      ORDER BY created_at DESC
      LIMIT $2`,
    [String(Math.max(1, Number(hours || 24))), Math.min(Number(limit) || 500, 1000)],
  );
  return rows;
}

export async function getSourceAnalytics() {
  const { rows } = await queryWithRetry(
    `SELECT
       COALESCE(source_type, 'unknown') AS source_type,
       COALESCE(source, source_type, 'unknown') AS source,
       COUNT(*)::int AS item_count,
       COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS evidence_count,
       COUNT(*) FILTER (WHERE status IN ('incident', 'merged', 'linked'))::int AS useful_count,
       COUNT(*) FILTER (WHERE status IN ('dismissed', 'non_incident'))::int AS rejected_count,
       ROUND(AVG(NULLIF(confidence_score, 0)))::int AS avg_confidence,
       MAX(created_at) AS last_seen
     FROM source_items
     GROUP BY COALESCE(source_type, 'unknown'), COALESCE(source, source_type, 'unknown')
     ORDER BY useful_count DESC, item_count DESC
     LIMIT 100`,
  );
  return rows;
}

export async function getAdvancedSourceAnalytics() {
  const [sources, trendsResult, alertsResult] = await Promise.all([
    getSourceAnalytics(),
    queryWithRetry(
      `SELECT date_trunc('day', created_at)::date::text AS day,
              COALESCE(source_type, 'unknown') AS source_type,
              COUNT(*)::int AS items,
              COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS evidence
         FROM source_items
        WHERE created_at >= NOW() - INTERVAL '30 days'
        GROUP BY date_trunc('day', created_at)::date, COALESCE(source_type, 'unknown')
        ORDER BY day`,
    ),
    queryWithRetry(
      `SELECT COALESCE(si.source_type, 'unknown') AS source_type,
              COALESCE(si.source, si.source_type, 'unknown') AS source,
              COUNT(a.*)::int AS alert_count,
              ROUND(AVG(NULLIF(a.score, 0)))::int AS avg_alert_score
         FROM osint_alerts a
         LEFT JOIN source_items si ON si.id = a.source_item_id
        GROUP BY COALESCE(si.source_type, 'unknown'), COALESCE(si.source, si.source_type, 'unknown')
        ORDER BY alert_count DESC
        LIMIT 100`,
    ),
  ]);

  const alertMap = new Map(
    alertsResult.rows.map((row) => [`${row.source_type}:${row.source}`, row]),
  );
  const enriched = sources.map((source) => {
    const usefulRate = Number(source.item_count) ? Math.round((Number(source.useful_count) / Number(source.item_count)) * 100) : 0;
    const rejectionRate = Number(source.item_count) ? Math.round((Number(source.rejected_count) / Number(source.item_count)) * 100) : 0;
    const alert: any = alertMap.get(`${source.source_type}:${source.source}`);
    const reliabilityIndex = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          (Number(source.avg_confidence || 0) * 0.45) +
          (usefulRate * 0.35) +
          (Math.min(Number(source.evidence_count || 0), 20) * 1) -
          (rejectionRate * 0.25),
        ),
      ),
    );
    return {
      ...source,
      useful_rate: usefulRate,
      rejection_rate: rejectionRate,
      alert_count: alert?.alert_count || 0,
      avg_alert_score: alert?.avg_alert_score || 0,
      reliability_index: reliabilityIndex,
    };
  });

  return { sources: enriched, trends: trendsResult.rows };
}

export async function getOsintPipelineHealth() {
  const { rows } = await queryWithRetry(
    `SELECT
       (SELECT MAX(created_at) FROM scrape_logs) AS last_scrape_at,
       (SELECT MAX(created_at) FROM source_items) AS last_collected_at,
       (SELECT MAX(created_at) FROM incidents) AS last_incident_at,
       (SELECT COUNT(*)::int FROM source_items
         WHERE status = 'classification_failed'
           AND updated_at >= NOW() - INTERVAL '24 hours') AS classification_failures_24h,
       (SELECT COUNT(*)::int FROM source_items
         WHERE created_at >= NOW() - INTERVAL '24 hours') AS collected_24h,
       (SELECT COUNT(*)::int FROM incidents
         WHERE created_at >= NOW() - INTERVAL '24 hours') AS incidents_24h`,
  );
  return rows[0] ?? null;
}

// Entity-centric link graph. The backbone is entity↔entity *co-occurrence*
// (two entities mentioned in the same source item are likely related), so
// actors/orgs/locations form the structure. Incidents stay as anchors. Sources
// are demoted to provenance — kept as an attribute on each node, and only drawn
// as nodes when `includeSources` is set (the optional overlay).
export async function getOsintGraph({ limit = 80, minEdge = 2, includeSources = false } = {}) {
  const max = Math.min(Number(limit) || 80, 150);
  const minWeight = Math.max(1, Math.min(Number(minEdge) || 2, 10));
  const edgeCap = 400;

  // Top entities by mention volume — these become the node set and bound the
  // pairwise co-occurrence below.
  const { rows: entityRows } = await queryWithRetry(
    `SELECT e.entity_type, e.value, COUNT(*)::int AS mentions,
            ARRAY_AGG(DISTINCT COALESCE(si.source, si.source_type, 'unknown')) AS sources,
            ARRAY_AGG(DISTINCT si.incident_id) FILTER (WHERE si.incident_id IS NOT NULL) AS incident_ids
       FROM osint_entities e
       JOIN source_items si ON si.id = e.source_item_id
      GROUP BY e.entity_type, e.value
      ORDER BY mentions DESC
      LIMIT $1`,
    [max],
  );

  // Co-occurrence pairs restricted to those same top entities. ROW(...) < ROW(...)
  // yields each unordered pair once and excludes self-pairs; weight = number of
  // distinct items the pair shares.
  const { rows: pairRows } = await queryWithRetry(
    `WITH ranked AS (
       SELECT entity_type, value
         FROM osint_entities
        GROUP BY entity_type, value
        ORDER BY COUNT(*) DESC
        LIMIT $1
     ),
     kept AS (
       SELECT e.source_item_id, e.entity_type, e.value
         FROM osint_entities e
         JOIN ranked r ON r.entity_type = e.entity_type AND r.value = e.value
     )
     SELECT a.entity_type AS a_type, a.value AS a_value,
            b.entity_type AS b_type, b.value AS b_value,
            COUNT(DISTINCT a.source_item_id)::int AS weight
       FROM kept a
       JOIN kept b
         ON a.source_item_id = b.source_item_id
        AND ROW(a.entity_type, a.value) < ROW(b.entity_type, b.value)
      GROUP BY a.entity_type, a.value, b.entity_type, b.value
     HAVING COUNT(DISTINCT a.source_item_id) >= $2
      ORDER BY weight DESC
      LIMIT $3`,
    [max, minWeight, edgeCap],
  );

  const nodes: any[] = [];
  const edges: any[] = [];
  const nodeIds = new Set<string>();

  function addNode(id: string, label: string, type: string, weight = 1, extra: any = {}) {
    if (nodeIds.has(id)) return;
    nodeIds.add(id);
    nodes.push({ id, label, type, weight, ...extra });
  }

  const entityNodeId = (type: string, value: string) => `entity:${type}:${value}`;

  for (const row of entityRows) {
    const id = entityNodeId(row.entity_type, row.value);
    addNode(id, row.value, row.entity_type, Number(row.mentions || 1), {
      sources: row.sources || [], // provenance kept on the node, not as a hub
    });
    for (const incidentId of row.incident_ids || []) {
      const incidentNodeId = `incident:${incidentId}`;
      addNode(incidentNodeId, `Incident #${incidentId}`, "incident", 2);
      edges.push({ source: id, target: incidentNodeId, type: "supports", weight: 1 });
    }
  }

  // Co-occurrence backbone — both endpoints are guaranteed present (drawn above).
  for (const row of pairRows) {
    edges.push({
      source: entityNodeId(row.a_type, row.a_value),
      target: entityNodeId(row.b_type, row.b_value),
      type: "related",
      weight: Number(row.weight || 1),
    });
  }

  // Optional provenance overlay: re-introduce source nodes + mention edges.
  if (includeSources) {
    for (const row of entityRows) {
      const id = entityNodeId(row.entity_type, row.value);
      for (const source of row.sources || []) {
        const sourceId = `source:${source}`;
        addNode(sourceId, source, "source", 1);
        edges.push({ source: sourceId, target: id, type: "mentions", weight: Number(row.mentions || 1) });
      }
    }
  }

  return { nodes, edges };
}
