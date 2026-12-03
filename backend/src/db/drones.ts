// Drones: the sysid registry and the last known telemetry.
import { pool } from "./pool";

export async function listDrones(scope: any = {}) {
  const vals = [];
  const conds = ["1=1"];
  if (scope.organizationId) {
    conds.push(`d.organization_id = $${vals.length + 1}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`d.unit_id = $${vals.length + 1}`);
    vals.push(scope.unitId);
  } else if (scope.assignedOnly) {
    // Same rule as radios: members who don't manage the org see only drones
    // placed in a unit.
    conds.push("d.unit_id IS NOT NULL");
  }
  const { rows } = await pool.query(
    `SELECT d.*, o.name AS organization_name, ou.name AS unit_name, ou.type AS unit_type
       FROM drones d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN organization_units ou ON ou.id = d.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY d.sysid ASC`,
    vals,
  );
  return rows;
}

export async function upsertDrone({ sysid, name, registration, model, operator, notes, active, organization_id, unit_id }) {
  const { rows } = await pool.query(
    `INSERT INTO drones (sysid, organization_id, unit_id, name, registration, model, operator, notes, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (sysid) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id      = EXCLUDED.unit_id,
       name         = EXCLUDED.name,
       registration = EXCLUDED.registration,
       model        = EXCLUDED.model,
       operator     = EXCLUDED.operator,
       notes        = EXCLUDED.notes,
       active       = EXCLUDED.active
     RETURNING *`,
    [
      sysid,
      organization_id || null,
      unit_id || null,
      name || null,
      registration || null,
      model || null,
      operator || null,
      notes || null,
      active ?? true,
    ],
  );
  return rows[0];
}

export async function getDrone(sysid) {
  const { rows } = await pool.query("SELECT * FROM drones WHERE sysid = $1", [sysid]);
  return rows[0] ?? null;
}

export async function updateDroneFields(sysid, { name, registration, model, operator, notes, active }) {
  const { rows } = await pool.query(
    `UPDATE drones SET
       name         = COALESCE($2, name),
       registration = COALESCE($3, registration),
       model        = COALESCE($4, model),
       operator     = COALESCE($5, operator),
       notes        = COALESCE($6, notes),
       active       = COALESCE($7, active)
     WHERE sysid = $1
     RETURNING *`,
    [sysid, name ?? null, registration ?? null, model ?? null, operator ?? null, notes ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

export async function deleteDrone(sysid) {
  const { rowCount } = await pool.query("DELETE FROM drones WHERE sysid = $1", [sysid]);
  return rowCount > 0;
}

/** Persist the latest telemetry snapshot for one drone. */
export async function upsertDroneTelemetry(s) {
  await pool.query(
    `INSERT INTO drone_telemetry
       (sysid, lat, lon, alt_m, relative_alt_m, heading_deg, ground_speed_ms,
        satellites, gps_fix, armed, mav_type, system_status, custom_mode,
        battery_pct, battery_voltage, first_seen, last_seen, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
             to_timestamp($16/1000.0), to_timestamp($17/1000.0), NOW())
     ON CONFLICT (sysid) DO UPDATE SET
       lat = EXCLUDED.lat, lon = EXCLUDED.lon, alt_m = EXCLUDED.alt_m,
       relative_alt_m = EXCLUDED.relative_alt_m, heading_deg = EXCLUDED.heading_deg,
       ground_speed_ms = EXCLUDED.ground_speed_ms, satellites = EXCLUDED.satellites,
       gps_fix = EXCLUDED.gps_fix, armed = EXCLUDED.armed, mav_type = EXCLUDED.mav_type,
       system_status = EXCLUDED.system_status, custom_mode = EXCLUDED.custom_mode,
       battery_pct = EXCLUDED.battery_pct, battery_voltage = EXCLUDED.battery_voltage,
       last_seen = EXCLUDED.last_seen, updated_at = NOW()`,
    [
      s.sysid, s.lat, s.lon, s.alt_m, s.relative_alt_m, s.heading_deg,
      s.ground_speed_ms, s.satellites, s.gps_fix, s.armed, s.mav_type,
      s.system_status, s.custom_mode, s.battery_pct, s.battery_voltage,
      s.first_seen, s.last_seen,
    ],
  );
}

/** Load all persisted telemetry snapshots, with epoch-ms timestamps. */
export async function listDroneTelemetry() {
  const { rows } = await pool.query(
    `SELECT *,
            (EXTRACT(EPOCH FROM first_seen) * 1000)::bigint AS first_seen_ms,
            (EXTRACT(EPOCH FROM last_seen)  * 1000)::bigint AS last_seen_ms
       FROM drone_telemetry`,
  );
  return rows;
}
