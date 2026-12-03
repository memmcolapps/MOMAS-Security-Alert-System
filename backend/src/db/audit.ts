// The audit log: who changed what.
import { pool } from "./pool";

/**
 * Audit entries that belong to no organization - staff changes, and any
 * platform act performed outside a tenant. listAuditLogs filters *by* org, so
 * without this these rows are written and never read by anything.
 *
 * Machine work shares this bucket and vastly outnumbers the human record: the
 * automatic inventory sync writes here every few minutes with a null actor, so
 * an unfiltered read buried every staff change under sync chatter. Rows are
 * kept when a person did them, or when they are administrative regardless of
 * actor - `platform.%` rows must survive the removal of the account that
 * performed them, which sets actor_user_id to null.
 */
export async function listPlatformAuditLogs(limit = 100) {
  const { rows } = await pool.query(
    `SELECT a.*, u.email AS actor_email, u.name AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id IS NULL
        AND (a.actor_user_id IS NOT NULL OR a.action LIKE 'platform.%')
      ORDER BY a.created_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function createAuditLog({ organization_id, actor_user_id, action, target_type, target_id, metadata = {} }) {
  const { rows } = await pool.query(
    `INSERT INTO audit_logs (organization_id, actor_user_id, action, target_type, target_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING *`,
    [organization_id || null, actor_user_id || null, action, target_type || null, target_id ? String(target_id) : null, metadata],
  );
  return rows[0];
}

export async function listAuditLogs(organizationId, limit = 100) {
  const { rows } = await pool.query(
    `SELECT a.*, u.email AS actor_email, u.name AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id = $1
      ORDER BY a.created_at DESC
      LIMIT $2`,
    [organizationId, limit],
  );
  return rows;
}
