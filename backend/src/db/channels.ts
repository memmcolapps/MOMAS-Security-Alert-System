// Channels (talk groups): which organization owns each, and which radios are on it.
import { hasRadioNetwork } from "../modules";
import { pool } from "./pool";

// Channels the caller may live-monitor. Platform admins see every org's
// channels; org members see their own; unit-scoped members only channels
// pinned to their unit (or org-wide ones). Channels are never cross-org.
export async function listMonitorableChannels(scope: any = {}) {
  // Channels carry handhelds and vehicles together, so either module opens them.
  if (!hasRadioNetwork(scope.modules)) return [];
  const vals: any[] = [];
  const conds = ["c.active", "c.pocstars_group_id IS NOT NULL"];
  if (scope.organizationId) {
    conds.push(`c.organization_id = $${vals.length + 1}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`(c.unit_id IS NULL OR c.unit_id = $${vals.length + 1})`);
    vals.push(scope.unitId);
  }
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.organization_id, c.unit_id, c.pocstars_group_id,
            o.name AS organization_name,
            ou.name AS unit_name,
            (SELECT COUNT(*)::int FROM channel_devices cd
               JOIN devices d ON d.device_id = cd.device_id
              WHERE cd.channel_id = c.id AND d.active AND d.pocstars_online) AS online_count
       FROM channels c
       JOIN organizations o ON o.id = c.organization_id
       LEFT JOIN organization_units ou ON ou.id = c.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY o.name, c.name`,
    vals,
  );
  return rows;
}

export async function anyClaimedGroupId(organizationId: number) {
  const { rows } = await pool.query(
    `SELECT pocstars_group_id FROM channels
      WHERE organization_id = $1 AND pocstars_group_id IS NOT NULL
      ORDER BY id LIMIT 1`,
    [organizationId],
  );
  return rows[0]?.pocstars_group_id ? Number(rows[0].pocstars_group_id) : null;
}

export async function markChannelProvisioned(channelId: number, groupId: number) {
  const { rows } = await pool.query(
    `UPDATE channels
        SET pocstars_group_id = $2, provision_state = 'ready', updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [channelId, String(groupId)],
  );
  return rows[0] ?? null;
}

export async function listChannels(organizationId: number) {
  const { rows } = await pool.query(
    `SELECT c.*, ou.name AS unit_name,
            (SELECT COUNT(*)::int FROM channel_devices cd WHERE cd.channel_id = c.id) AS device_count,
            (SELECT COUNT(*)::int FROM channel_devices cd
               JOIN devices d ON d.device_id = cd.device_id
              WHERE cd.channel_id = c.id AND d.active AND d.pocstars_online) AS online_count
       FROM channels c
       LEFT JOIN organization_units ou ON ou.id = c.unit_id
      WHERE c.organization_id = $1
      ORDER BY c.active DESC, c.name`,
    [organizationId],
  );
  return rows;
}

export async function getChannel(channelId: number) {
  const { rows } = await pool.query("SELECT * FROM channels WHERE id = $1", [channelId]);
  return rows[0] ?? null;
}

// A newly created channel has no vendor group yet: it is provisioned into
// POCSTARS separately, and cannot carry audio until it is.
export async function createChannel({ organization_id, name, unit_id }: {
  organization_id: number; name: string; unit_id?: number | null;
}) {
  const { rows } = await pool.query(
    `INSERT INTO channels (organization_id, unit_id, name, provision_state)
     VALUES ($1,$2,$3,'pending')
     RETURNING *`,
    [organization_id, unit_id || null, name],
  );
  return rows[0];
}

export async function updateChannel(channelId: number, { name, unit_id, active }: any) {
  const { rows } = await pool.query(
    `UPDATE channels
        SET name = COALESCE($2, name),
            unit_id = CASE WHEN $3::boolean THEN $4 ELSE unit_id END,
            active = COALESCE($5, active),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [channelId, name ?? null, unit_id !== undefined, unit_id ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

export async function deleteChannel(channelId: number) {
  const { rowCount } = await pool.query("DELETE FROM channels WHERE id = $1", [channelId]);
  return rowCount > 0;
}

export async function listChannelDevices(channelId: number) {
  const { rows } = await pool.query(
    `SELECT d.device_id, d.name, d.pocstars_online, d.active
       FROM channel_devices cd
       JOIN devices d ON d.device_id = cd.device_id
      WHERE cd.channel_id = $1
      ORDER BY d.name`,
    [channelId],
  );
  return rows;
}

// Membership changes are validated against the channel's own organization so a
// tenant can only ever arrange radios that were allocated to it.
export async function setChannelDevice(channelId: number, deviceId: string, member: boolean) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: channels } = await client.query(
      "SELECT organization_id FROM channels WHERE id = $1 FOR UPDATE",
      [channelId],
    );
    const channel = channels[0];
    if (!channel) throw new Error("That channel could not be found.");
    const { rows: devices } = await client.query(
      "SELECT organization_id FROM devices WHERE device_id = $1",
      [deviceId],
    );
    const device = devices[0];
    if (!device) throw new Error("That radio could not be found.");
    if (Number(device.organization_id) !== Number(channel.organization_id)) {
      throw new Error("That radio belongs to a different organization.");
    }
    if (member) {
      await client.query(
        `INSERT INTO channel_devices (channel_id, device_id) VALUES ($1,$2)
         ON CONFLICT DO NOTHING`,
        [channelId, deviceId],
      );
    } else {
      await client.query(
        "DELETE FROM channel_devices WHERE channel_id = $1 AND device_id = $2",
        [channelId, deviceId],
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Vendor group ids a radio currently carries in MOMAS. Needed when a platform
// admin rewrites memberships: the network move only adds, so channels dropped
// from the same company have to be left explicitly afterwards.
export async function getDeviceChannelGroups(deviceId: string) {
  const { rows } = await pool.query(
    `SELECT c.id AS channel_id, c.pocstars_group_id
       FROM channel_devices cd
       JOIN channels c ON c.id = cd.channel_id
      WHERE cd.device_id = $1`,
    [deviceId],
  );
  return rows as Array<{ channel_id: number; pocstars_group_id: string | null }>;
}

// A platform picker hands back MOMAS channel ids. They must all belong to the
// target organization and already be live on the radio network - a pending
// channel has no vendor group to put the radio on.
export async function validateOrganizationChannels(channelIds: number[], organizationId: number) {
  const ids = [...new Set(channelIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return [];
  const { rows } = await pool.query(
    "SELECT id, name, organization_id, pocstars_group_id FROM channels WHERE id = ANY($1)",
    [ids],
  );
  if (rows.length !== ids.length) throw new Error("One of the selected channels could not be found.");
  const foreign = rows.find((row: any) => Number(row.organization_id) !== Number(organizationId));
  if (foreign) throw new Error(`Channel ${foreign.name} belongs to a different organization.`);
  const pending = rows.find((row: any) => !row.pocstars_group_id);
  if (pending) throw new Error(`Channel ${pending.name} is not live on the radio network yet.`);
  return rows as Array<{ id: number; name: string; pocstars_group_id: string }>;
}

// Rewrite a radio's memberships to exactly the picked set. The radio must
// already sit in the organization the channels belong to - allocate first.
export async function setDeviceChannels(deviceId: string, channelIds: number[]) {
  const ids = [...new Set(channelIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: devices } = await client.query(
      "SELECT organization_id FROM devices WHERE device_id = $1",
      [deviceId],
    );
    if (!devices[0]) throw new Error("That radio could not be found.");
    if (ids.length) {
      const { rows: channels } = await client.query(
        "SELECT id, organization_id FROM channels WHERE id = ANY($1)",
        [ids],
      );
      if (channels.length !== ids.length) throw new Error("One of the selected channels could not be found.");
      const foreign = channels.find(
        (row: any) => Number(row.organization_id) !== Number(devices[0].organization_id),
      );
      if (foreign) throw new Error("That radio belongs to a different organization.");
    }
    await client.query("DELETE FROM channel_devices WHERE device_id = $1", [deviceId]);
    for (const id of ids) {
      await client.query(
        "INSERT INTO channel_devices (channel_id, device_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [id, deviceId],
      );
    }
    await client.query("COMMIT");
    return ids;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
