// SOS alarms from radios: storing, reconciling with the radio network, and the process/close/reopen actions.
import { deviceTypeCondition } from "../modules";
import { pool } from "./pool";

// SELECT clause shared by all SOS reads — joins registered device fields
export const SOS_WITH_DEVICE_COLS = `
  s.*,
  d.name        AS dev_name,
  d.company     AS dev_company,
  d.operator    AS dev_operator,
  d.device_type AS dev_type,
  d.notes       AS dev_notes,
  o.name        AS organization_name,
  ou.name       AS unit_name,
  acknowledged_user.name  AS acknowledged_by_name,
  acknowledged_user.email AS acknowledged_by_email,
  resolved_user.name      AS resolved_by_name,
  resolved_user.email     AS resolved_by_email
`;

export function sosScopeSql(scope: any = {}, alias = "s", startIndex = 1) {
  const vals: any[] = [];
  const conds: string[] = [];
  if (scope.organizationId) {
    conds.push(`${alias}.organization_id = $${startIndex + vals.length}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`${alias}.unit_id = $${startIndex + vals.length}`);
    vals.push(scope.unitId);
  }
  // An alarm belongs to the module of the device that raised it.
  const byModule = deviceTypeCondition(
    scope.modules,
    `(SELECT md.device_type FROM devices md WHERE md.device_id = ${alias}.device_id)`,
  );
  if (byModule) conds.push(byModule);
  return { vals, conds };
}

export const SOS_JOINS = `
  LEFT JOIN devices d ON d.device_id = s.device_id
  LEFT JOIN organizations o ON o.id = s.organization_id
  LEFT JOIN organization_units ou ON ou.id = s.unit_id
  LEFT JOIN users acknowledged_user ON acknowledged_user.id = s.acknowledged_by
  LEFT JOIN users resolved_user ON resolved_user.id = s.resolved_by
`;

export async function getSosAlert(sos_msg_id, scope: any = {}) {
  const scoped = sosScopeSql(scope, "s", 2);
  const { rows } = await pool.query(
    `SELECT ${SOS_WITH_DEVICE_COLS}
       FROM sos_alerts s
       ${SOS_JOINS}
      WHERE s.sos_msg_id = $1
        ${scoped.conds.length ? `AND ${scoped.conds.join(" AND ")}` : ""}`,
    [sos_msg_id, ...scoped.vals],
  );
  return rows[0] ?? null;
}

export async function insertSosAlert({
  sos_msg_id,
  device_id,
  device_name,
  triggered_at,
  location_lat,
  location_lon,
  location_raw,
  pocstars_group_id = null,
  pocstars_group_name = null,
  upstream_status = null,
  received_via = null,
}: any) {
  const { rows } = await pool.query(
    `INSERT INTO sos_alerts (
       sos_msg_id, device_id, device_name, triggered_at,
       location_lat, location_lon, location_raw,
       organization_id, unit_id, pocstars_group_id, pocstars_group_name,
       upstream_status, received_via
     )
     VALUES (
       $1,$2,$3,$4,$5,$6,$7,
       (SELECT organization_id FROM devices WHERE device_id=$2),
       (SELECT unit_id FROM devices WHERE device_id=$2),
       $8,$9,$10,$11
     )
     ON CONFLICT (sos_msg_id) DO UPDATE
       SET device_name = COALESCE(EXCLUDED.device_name, sos_alerts.device_name),
           location_lat = COALESCE(EXCLUDED.location_lat, sos_alerts.location_lat),
           location_lon = COALESCE(EXCLUDED.location_lon, sos_alerts.location_lon),
           location_raw = COALESCE(EXCLUDED.location_raw, sos_alerts.location_raw),
           pocstars_group_id = COALESCE(EXCLUDED.pocstars_group_id, sos_alerts.pocstars_group_id),
           pocstars_group_name = COALESCE(EXCLUDED.pocstars_group_name, sos_alerts.pocstars_group_name),
           upstream_status = COALESCE(EXCLUDED.upstream_status, sos_alerts.upstream_status),
           updated_at = NOW()
       WHERE (sos_alerts.location_lat IS NULL AND EXCLUDED.location_lat IS NOT NULL)
          OR (sos_alerts.location_lon IS NULL AND EXCLUDED.location_lon IS NOT NULL)
          OR (sos_alerts.location_raw IS NULL AND EXCLUDED.location_raw IS NOT NULL)
          OR (sos_alerts.pocstars_group_id IS NULL AND EXCLUDED.pocstars_group_id IS NOT NULL)
          OR (sos_alerts.pocstars_group_name IS NULL AND EXCLUDED.pocstars_group_name IS NOT NULL)
          OR (EXCLUDED.upstream_status IS NOT NULL AND EXCLUDED.upstream_status IS DISTINCT FROM sos_alerts.upstream_status)
     RETURNING id, sos_msg_id, xmax = 0 AS inserted`,
    [
      sos_msg_id,
      device_id,
      device_name,
      triggered_at,
      location_lat ?? null,
      location_lon ?? null,
      location_raw ?? null,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name || null,
      upstream_status ?? null,
      received_via,
    ],
  );
  if (!rows[0]?.inserted) return null; // duplicate or location backfill
  await pool.query(
    `INSERT INTO sos_alert_events (sos_alert_id, event_type, metadata)
     VALUES ($1, 'received', $2::jsonb)`,
    [
      rows[0].id,
      JSON.stringify({
        source: "pocstars",
        upstream_status: upstream_status ?? null,
        pocstars_group_id: pocstars_group_id ? String(pocstars_group_id) : null,
      }),
    ],
  );
  return getSosAlert(rows[0].sos_msg_id);
}

/** How many open consoles a new alarm was sent to. Zero means nobody saw it arrive. */
export async function noteSosConsoles(sosAlertId: number, consoles: number) {
  await pool.query(`UPDATE sos_alerts SET consoles_at_receipt = $2 WHERE id = $1`, [sosAlertId, consoles]);
}

/**
 * Advance an existing MOMAS alarm when POCSTARS reports that it was processed
 * or closed outside this application. Upstream state is authoritative only in
 * the forward direction: a stale vendor row must never reopen a locally
 * resolved alarm.
 *
 * Processing/resolved rows that MOMAS never imported are intentionally ignored
 * so enabling reconciliation does not backfill the entire POCSTARS archive.
 */
/** MOMAS's own status for each of these vendor alarm ids, in one round trip. */
export async function sosStatusesByMsgId(sosMsgIds: number[]) {
  const ids = [...new Set(sosMsgIds.filter((id) => Number.isFinite(id)))];
  const statuses = new Map<number, number>();
  if (!ids.length) return statuses;
  const { rows } = await pool.query(
    `SELECT sos_msg_id, status FROM sos_alerts WHERE sos_msg_id = ANY($1::int[])`,
    [ids],
  );
  for (const row of rows) statuses.set(Number(row.sos_msg_id), Number(row.status));
  return statuses;
}

/** Alarms MOMAS still shows as open or in progress, newest first. */
export async function openSosMsgIds(limit = 1000) {
  const { rows } = await pool.query(
    `SELECT sos_msg_id FROM sos_alerts WHERE status < 2 ORDER BY triggered_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => Number(row.sos_msg_id));
}

export async function reconcileSosAlert({
  sos_msg_id,
  upstream_status,
  processed_at = null,
  closed_at = null,
  processor_id = null,
  processor_name = null,
}) {
  const nextStatus = Number(upstream_status);
  if (![1, 2].includes(nextStatus)) return null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query(
      `SELECT id, status
         FROM sos_alerts
        WHERE sos_msg_id=$1
        FOR UPDATE`,
      [sos_msg_id],
    );
    const existing = existingRows[0];
    if (!existing || Number(existing.status) >= nextStatus) {
      await client.query("ROLLBACK");
      return null;
    }

    const eventType = nextStatus === 2 ? "resolved_upstream" : "response_started_upstream";
    const resolutionNote = nextStatus === 2 ? "Resolved on the radio network outside EPAIL Intelligence." : null;
    await client.query(
      `UPDATE sos_alerts
          SET status=$2,
              upstream_status=$2,
              sync_status='synced',
              acknowledged_at=CASE
                WHEN $2 >= 1 THEN COALESCE(acknowledged_at, $3::timestamptz, NOW())
                ELSE acknowledged_at
              END,
              upstream_processed_at=CASE
                WHEN $2 >= 1 THEN COALESCE(upstream_processed_at, $3::timestamptz, NOW())
                ELSE upstream_processed_at
              END,
              resolved_at=CASE
                WHEN $2 = 2 THEN COALESCE(resolved_at, $4::timestamptz, NOW())
                ELSE resolved_at
              END,
              upstream_closed_at=CASE
                WHEN $2 = 2 THEN COALESCE(upstream_closed_at, $4::timestamptz, NOW())
                ELSE upstream_closed_at
              END,
              resolution_note=CASE
                WHEN $2 = 2 THEN COALESCE(resolution_note, $5)
                ELSE resolution_note
              END,
              last_sync_error=NULL,
              updated_at=NOW()
        WHERE id=$1`,
      [existing.id, nextStatus, processed_at, closed_at, resolutionNote],
    );
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, event_type, note, metadata)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [
        existing.id,
        eventType,
        resolutionNote,
        JSON.stringify({
          source: "pocstars_reconciliation",
          upstream_status: nextStatus,
          processor_id: processor_id == null ? null : String(processor_id),
          processor_name: processor_name || null,
        }),
      ],
    );
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const SOS_REQUEST_EVENTS = {
  process: "response_requested",
  close: "resolution_requested",
  reopen: "reopen_requested",
};

/** Status an alarm must be in before the given action may be attempted. */
export const SOS_REQUIRED_STATUS = { process: 0, close: 1, reopen: 2 };

export async function beginSosAction(sos_msg_id, action, actor_user_id, scope: any = {}) {
  const alert = await getSosAlert(sos_msg_id, scope);
  if (!alert) return { state: "not_found", alert: null };
  if (Number(alert.status) !== SOS_REQUIRED_STATUS[action]) {
    return { state: "invalid_status", alert };
  }
  if (alert.sync_status === "syncing") return { state: "syncing", alert };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE sos_alerts
          SET sync_status='syncing',
              last_sync_error=NULL,
              sync_attempts=sync_attempts+1,
              updated_at=NOW()
        WHERE id=$1 AND sync_status <> 'syncing'
        RETURNING *`,
      [alert.id],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return { state: "syncing", alert };
    }
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, metadata)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [
        alert.id,
        actor_user_id || null,
        SOS_REQUEST_EVENTS[action],
        JSON.stringify({ upstream_operation: action }),
      ],
    );
    await client.query("COMMIT");
    return { state: "ready", alert: await getSosAlert(sos_msg_id, scope) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const SOS_COMPLETION_SQL = {
  process: `UPDATE sos_alerts
               SET status=1,
                   upstream_status=1,
                   sync_status='synced',
                   acknowledged_at=COALESCE(acknowledged_at, NOW()),
                   acknowledged_by=COALESCE(acknowledged_by, $2),
                   upstream_processed_at=NOW(),
                   last_sync_error=NULL,
                   updated_at=NOW()
             WHERE sos_msg_id=$1
             RETURNING id`,
  close: `UPDATE sos_alerts
             SET status=2,
                 upstream_status=2,
                 sync_status='synced',
                 resolved_at=NOW(),
                 resolved_by=$2,
                 resolution_note=$3,
                 upstream_closed_at=NOW(),
                 last_sync_error=NULL,
                 updated_at=NOW()
           WHERE sos_msg_id=$1
           RETURNING id`,
  // Reopening rewinds the alarm to "in progress" and clears the resolution.
  // The discarded outcome is kept on the reopen event so the record stays whole.
  reopen: `UPDATE sos_alerts
              SET status=1,
                  upstream_status=1,
                  sync_status='synced',
                  resolved_at=NULL,
                  resolved_by=NULL,
                  resolution_note=NULL,
                  upstream_closed_at=NULL,
                  upstream_processed_at=NOW(),
                  acknowledged_by=COALESCE(acknowledged_by, $2),
                  last_sync_error=NULL,
                  updated_at=NOW()
            WHERE sos_msg_id=$1 AND status=2
            RETURNING id`,
};

export const SOS_COMPLETION_EVENTS = { process: "response_started", close: "resolved", reopen: "reopened" };

export async function completeSosAction(
  sos_msg_id,
  action,
  actor_user_id,
  { note = null, upstreamResponse = null, previousNote = null }: any = {},
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: number }>(
      SOS_COMPLETION_SQL[action],
      action === "close"
        ? [sos_msg_id, actor_user_id || null, note || null]
        : [sos_msg_id, actor_user_id || null],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, note, metadata)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [
        rows[0].id,
        actor_user_id || null,
        SOS_COMPLETION_EVENTS[action],
        note || null,
        JSON.stringify({
          upstream_operation: action,
          upstream_response: upstreamResponse,
          ...(action === "reopen" ? { discarded_resolution_note: previousNote || null } : {}),
        }),
      ],
    );
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `message` is operator-facing and is what the UI renders; `detail` is the raw
 * upstream text, kept on the event for administrators and debugging only.
 */
export async function failSosAction(sos_msg_id, action, actor_user_id, message, detail = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE sos_alerts
          SET sync_status='failed',
              last_sync_error=$2,
              updated_at=NOW()
        WHERE sos_msg_id=$1
        RETURNING id`,
      [sos_msg_id, String(message).slice(0, 1000)],
    );
    if (rows[0]) {
      await client.query(
        `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, metadata)
         VALUES ($1,$2,'sync_failed',$3::jsonb)`,
        [
          rows[0].id,
          actor_user_id || null,
          JSON.stringify({
            upstream_operation: action,
            error: String(message).slice(0, 1000),
            detail: detail ? String(detail).slice(0, 1000) : null,
          }),
        ],
      );
    }
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listSosEvents(sos_msg_id, scope: any = {}) {
  const alert = await getSosAlert(sos_msg_id, scope);
  if (!alert) return null;
  const { rows } = await pool.query(
    `SELECT e.*, u.name AS actor_name, u.email AS actor_email
       FROM sos_alert_events e
       LEFT JOIN users u ON u.id=e.actor_user_id
      WHERE e.sos_alert_id=$1
      ORDER BY e.created_at ASC`,
    [alert.id],
  );
  return { alert, events: rows };
}

/**
 * Shared scope + search/date predicate for the alarm list and its counts, so a
 * badge count can never describe a different population than the rows below it.
 * `includeStatus: false` leaves the status axis open for FILTER aggregates.
 */
export function sosFilterSql(scope: any = {}, filters: any = {}, { includeStatus = true } = {}) {
  const scoped = sosScopeSql(scope);
  const vals = [...scoped.vals];
  const conds = [...scoped.conds];
  if (includeStatus) {
    const status = filters.status || "all";
    if (status === "open") conds.push("s.status < 2");
    if (status === "new") conds.push("s.status = 0");
    if (status === "in_progress") conds.push("s.status = 1");
    if (status === "resolved") conds.push("s.status = 2");
    if (status === "sync_failed") conds.push("s.sync_status = 'failed'");
  }
  if (filters.search) {
    vals.push(`%${String(filters.search).trim()}%`);
    conds.push(`(
      s.device_id ILIKE $${vals.length}
      OR COALESCE(s.device_name, '') ILIKE $${vals.length}
      OR COALESCE(d.name, '') ILIKE $${vals.length}
      OR COALESCE(d.operator, '') ILIKE $${vals.length}
      OR COALESCE(o.name, '') ILIKE $${vals.length}
      OR COALESCE(ou.name, '') ILIKE $${vals.length}
      OR COALESCE(s.pocstars_group_name, '') ILIKE $${vals.length}
    )`);
  }
  if (filters.from) {
    vals.push(filters.from);
    conds.push(`s.triggered_at >= $${vals.length}::timestamptz`);
  }
  if (filters.to) {
    vals.push(filters.to);
    conds.push(`s.triggered_at < ($${vals.length}::date + INTERVAL '1 day')`);
  }
  return { vals, where: conds.length ? `WHERE ${conds.join(" AND ")}` : "" };
}

export async function listSosAlerts(scope: any = {}, filters: any = {}) {
  const { vals, where } = sosFilterSql(scope, filters);
  vals.push(Math.min(Math.max(Number(filters.limit) || 200, 1), 500));
  const { rows } = await pool.query(`
    SELECT ${SOS_WITH_DEVICE_COLS}
      FROM sos_alerts s
      ${SOS_JOINS}
      ${where}
     ORDER BY s.triggered_at DESC
     LIMIT $${vals.length}
  `, vals);
  return rows;
}

export async function countSosAlerts(scope: any = {}, filters: any = {}) {
  const { vals, where } = sosFilterSql(scope, filters, { includeStatus: false });
  const { rows } = await pool.query(`
    SELECT COUNT(*)::int                                          AS all,
           COUNT(*) FILTER (WHERE s.status < 2)::int              AS open,
           COUNT(*) FILTER (WHERE s.status = 0)::int              AS new,
           COUNT(*) FILTER (WHERE s.status = 1)::int              AS in_progress,
           COUNT(*) FILTER (WHERE s.status = 2)::int              AS resolved,
           COUNT(*) FILTER (WHERE s.sync_status = 'failed')::int  AS sync_failed
      FROM sos_alerts s
      ${SOS_JOINS}
      ${where}
  `, vals);
  return rows[0];
}

export async function allSosMsgIds(scope: any = {}) {
  const scoped = sosScopeSql(scope);
  const { rows } = await pool.query(
    `SELECT sos_msg_id FROM sos_alerts s
     ${scoped.conds.length ? `WHERE ${scoped.conds.join(" AND ")}` : ""}`,
    scoped.vals,
  );
  return new Set(rows.map((r) => r.sos_msg_id));
}
