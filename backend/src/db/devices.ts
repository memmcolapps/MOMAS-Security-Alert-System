// The device registry: radios and vehicle trackers, and which organization and unit each belongs to.
import { deviceTypeCondition } from "../modules";
import { pool } from "./pool";

// One device's type, for live pushes that must respect the Radio/Vehicle
// modules without re-running a scoped query per listener.
export async function deviceTypeOf(deviceId: unknown) {
  if (deviceId === undefined || deviceId === null || deviceId === "") return null;
  const { rows } = await pool.query("SELECT device_type FROM devices WHERE device_id = $1", [String(deviceId)]);
  return rows[0]?.device_type ?? null;
}

export async function listDevices(scope: any = {}) {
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
    conds.push("d.unit_id IS NOT NULL");
  }
  const byModule = deviceTypeCondition(scope.modules, "d.device_type");
  if (byModule) conds.push(byModule);
  const { rows } = await pool.query(
    `SELECT d.*,
            -- A radio the network no longer lists and that was never traced to
            -- a replacement uid. Superseded rows are excluded deliberately:
            -- those handsets are still in service under a new id, and their old
            -- row is history rather than something to go and clean up.
            (d.pocstars_managed
              AND d.pocstars_missing_since IS NOT NULL
              AND d.pocstars_superseded_by IS NULL) AS pocstars_orphaned,
            o.name AS organization_name,
            o.pocstars_company_id,
            o.pocstars_company_name,
            ou.name AS unit_name,
            ou.type AS unit_type,
            ou.pocstars_group_id,
            ou.pocstars_group_name,
            COALESCE(
              (SELECT json_agg(json_build_object('id', c.id, 'name', c.name) ORDER BY c.name)
                 FROM channel_devices cd
                 JOIN channels c ON c.id = cd.channel_id
                WHERE cd.device_id = d.device_id AND c.active),
              '[]'::json
            ) AS channels,
            -- The talk groups the radio network itself has the radio in, so a
            -- radio on no claimed channel can still say where it is listening.
            -- Temporary private-call groups (type 2) are left out.
            COALESCE(
              (SELECT json_agg(COALESCE(m.group_name, m.group_id) ORDER BY m.group_name)
                 FROM pocstars_radio_group_memberships m
                WHERE m.device_id = d.device_id
                  AND m.group_type IS DISTINCT FROM 2),
              '[]'::json
            ) AS talk_groups
       FROM devices d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN organization_units ou ON ou.id = d.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY d.created_at DESC`,
    vals,
  );
  return rows;
}

// Platform-admin allocation: a radio is a physical handset and belongs to
// exactly one organization. Moving it clears its channel memberships, which
// belong to the previous owner.
export async function allocateDeviceToOrganization(deviceId: string, organizationId: number | null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE devices SET organization_id = $2, unit_id = NULL
        WHERE device_id = $1 RETURNING *`,
      [deviceId, organizationId],
    );
    if (!rows[0]) throw new Error("That radio could not be found.");
    await client.query("DELETE FROM channel_devices WHERE device_id = $1", [deviceId]);
    await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function upsertDevice({ device_id, name, company, operator, device_type, notes, active, organization_id, unit_id }) {
  const { rows } = await pool.query(
    `INSERT INTO devices (device_id, organization_id, unit_id, name, company, operator, device_type, notes, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (device_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id     = EXCLUDED.unit_id,
       name        = EXCLUDED.name,
       company     = EXCLUDED.company,
       operator    = EXCLUDED.operator,
       device_type = EXCLUDED.device_type,
       notes       = EXCLUDED.notes,
       -- On a radio the network owns, "active" means "the vendor still lists
       -- it", which is not something a person editing a form can know. Letting
       -- the form write it produced a fight nobody could win: the sync marked a
       -- vanished radio inactive, saving any other field on it set active back
       -- to true, and the next sync marked it inactive again. Hand-created
       -- devices have no such authority behind them and stay editable.
       active      = CASE WHEN devices.pocstars_managed THEN devices.active
                          ELSE EXCLUDED.active END
     RETURNING *`,
    [device_id, organization_id || null, unit_id || null, name || null, company || null, operator || null, device_type || null, notes || null, active ?? true],
  );
  return rows[0];
}

// A radio that was just created on the radio network. Unlike upsertDevice this
// marks the row pocstars_managed, so the inventory sync reconciles it like any
// other radio instead of leaving it as a hand-entered row that never resolves.
export async function upsertPocstarsDevice({
  device_id, organization_id, unit_id, name, operator, device_type, notes, imei,
}) {
  const { rows } = await pool.query(
    `INSERT INTO devices (
       device_id, organization_id, unit_id, name, operator, device_type, notes,
       imei, active, pocstars_managed, pocstars_online
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,true,NULL)
     ON CONFLICT (device_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id         = EXCLUDED.unit_id,
       name            = EXCLUDED.name,
       operator        = EXCLUDED.operator,
       device_type     = EXCLUDED.device_type,
       notes           = EXCLUDED.notes,
       imei            = COALESCE(EXCLUDED.imei, devices.imei),
       active          = true,
       pocstars_managed = true
     RETURNING *`,
    [device_id, organization_id || null, unit_id || null, name || null,
     operator || null, device_type || "handheld", notes || null,
     imei ? String(imei).trim() : null],
  );
  return rows[0];
}

export async function getDevice(device_id) {
  const { rows } = await pool.query("SELECT * FROM devices WHERE device_id = $1", [device_id]);
  return rows[0] ?? null;
}

export async function updateDeviceFields(device_id, { name, operator, device_type = undefined, notes, active }: any) {
  const { rows } = await pool.query(
    `UPDATE devices SET
       name        = COALESCE($2, name),
       operator    = COALESCE($3, operator),
       device_type = COALESCE($4, device_type),
       notes       = COALESCE($5, notes),
       -- Same rule as upsertDevice: the sync owns "active" on a managed radio.
       active      = CASE WHEN pocstars_managed THEN active
                          ELSE COALESCE($6, active) END
     WHERE device_id = $1
     RETURNING *`,
    [device_id, name ?? null, operator ?? null, device_type ?? null, notes ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

// One statement for the whole selection; returns how many rows changed.
export async function setDeviceTypes(deviceIds: string[], deviceType: string) {
  const { rowCount } = await pool.query(
    `UPDATE devices SET device_type = $2
      WHERE device_id = ANY($1::text[]) AND device_type IS DISTINCT FROM $2`,
    [deviceIds, deviceType],
  );
  return rowCount ?? 0;
}

export async function deleteDevice(device_id) {
  const { rowCount } = await pool.query(
    "DELETE FROM devices WHERE device_id = $1",
    [device_id],
  );
  return rowCount > 0;
}

export async function assignDeviceToOrganization(deviceId, organizationId) {
  const { rows } = await pool.query(
    `UPDATE devices SET organization_id = $2, unit_id = CASE WHEN $2::int IS NULL THEN NULL ELSE unit_id END WHERE device_id = $1 RETURNING *`,
    [deviceId, organizationId],
  );
  return rows[0] ?? null;
}

export async function assignDeviceToUnit(deviceId, organizationId, unitId) {
  const { rows } = await pool.query(
    `UPDATE devices
        SET unit_id = $3
      WHERE device_id = $1 AND organization_id = $2
      RETURNING *`,
    [deviceId, organizationId, unitId || null],
  );
  return rows[0] ?? null;
}
