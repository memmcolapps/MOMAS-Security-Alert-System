// The link to the POCSTARS radio network: its companies and group allocation.
// The inventory sync itself is in inventory-sync.ts.
import { pool } from "./pool";

// The vendor company id is not carried by the voice protocol, so it is
// recovered once from a claimed channel and cached on the organization.
export async function getOrganizationCompanyId(organizationId: number) {
  const { rows } = await pool.query(
    "SELECT pocstars_company_id FROM organizations WHERE id = $1",
    [organizationId],
  );
  const stored = rows[0]?.pocstars_company_id;
  return stored ? Number(stored) : null;
}

// Which other MOMAS organization already claims this vendor company. Two
// tenants sharing one company would share its dispatcher seats, so anything
// one created would be visible to the other.
export async function organizationsSharingCompanyId(companyId: number, exceptOrganizationId: number) {
  const { rows } = await pool.query(
    `SELECT id, name FROM organizations
      WHERE pocstars_company_id = $1 AND id <> $2`,
    [String(companyId), exceptOrganizationId],
  );
  return rows;
}

export async function setOrganizationCompanyId(organizationId: number, companyId: number) {
  await pool.query(
    "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
    [organizationId, String(companyId)],
  );
}

export async function hasPocstarsDispatchers() {
  const { rows } = await pool.query("SELECT 1 FROM pocstars_dispatchers LIMIT 1");
  return Boolean(rows[0]);
}

// Vendor companies an organization already records. Every organization created
// since per-tenant provisioning has one; the platform's original company
// predates that and is recovered from a registry group instead.
export async function listOrganizationCompanyIds() {
  const { rows } = await pool.query(
    `SELECT DISTINCT pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'`,
  );
  return rows.map((row: any) => Number(row.company_id));
}

// Companies belonging to organizations MOMAS actually operates. A discovered
// organization is another tenant's control room that the sync found on this
// shared install; we can see it, and that is all. Anything that writes into a
// company - a dispatcher seat above all - has to ask this rather than
// listOrganizationCompanyIds, which answers with the whole install.
// The companies whose tk4849 watcher should run. includeWatcherOff widens it to
// every company MOMAS operates, whether or not the watcher is switched on.
export async function listOperatedCompanyIds({ includeWatcherOff = false } = {}) {
  const { rows } = await pool.query(
    `SELECT DISTINCT pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'
        AND status IS DISTINCT FROM 'discovered'
        AND (presence_watcher_enabled OR $1)`,
    [includeWatcherOff],
  );
  return rows.map((row: any) => Number(row.company_id));
}

// Every slug already spoken for. The company import needs these before it can
// derive slugs of its own, because a vendor company named after an
// organization somebody already created by hand is the ordinary case, not the
// exceptional one.
export async function listOrganizationSlugs() {
  const { rows } = await pool.query("SELECT slug FROM organizations");
  return rows.map((row: any) => String(row.slug));
}

// A vendor company IS an organization on this platform, so discovery writes the
// organizations table directly rather than a shadow registry that would then
// have to be kept in step with it. Landing them here also closes the
// enumeration loop: listOrganizationCompanyIds feeds the next sync, so a
// company only has to be discovered once.
//
// Two rules make this safe to run on every sync:
//   - It only ever inserts. Once a company is an organization here, its name,
//     seats and status are things a human sets in MOMAS, and the vendor is not
//     the authority on any of them - a rename in our UI must not be reverted by
//     a five-minute sync.
//   - It lands the organization as 'discovered', never 'active'. Importing a
//     company is not the same as taking responsibility for operating it.
export async function importPocstarsCompanies(companies: Array<{
  companyId: number;
  name: string;
  slug: string;
  radioSeats: number;
  platformRadioSeats: number;
}>) {
  const imported: any[] = [];
  let skipped = 0;
  if (!Array.isArray(companies) || !companies.length) return { imported, skipped };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const company of companies) {
      // ON CONFLICT carries no target on purpose: the company id and the slug
      // both have unique indexes, and either one already being taken means the
      // same thing here - somebody got there first, leave their row alone.
      const { rows } = await client.query(
        `INSERT INTO organizations (
           name, slug, status, all_states, pocstars_company_id, pocstars_company_name,
           radio_seats, platform_radio_seats, pocstars_imported_at
         )
         VALUES ($1,$2,'discovered',false,$3,$4,$5,$6,NOW())
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          company.name,
          company.slug,
          String(company.companyId),
          company.name,
          Math.max(1, Number(company.radioSeats) || 2),
          Math.max(0, Number(company.platformRadioSeats) || 0),
        ],
      );
      if (rows[0]) imported.push(rows[0]);
      else skipped += 1;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { imported, skipped };
}

// Which organization owns each vendor company, for attributing a radio that
// sits in no group at all.
export async function organizationIdsByCompanyId() {
  const { rows } = await pool.query(
    `SELECT id, pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'`,
  );
  return new Map<string, number>(
    rows.map((row: any) => [String(row.company_id), Number(row.id)]),
  );
}

// Group ids the registry has seen. Their vendor company is the only handle we
// have on a company no organization records.
export async function listRegistryGroupIds() {
  const { rows } = await pool.query(
    "SELECT group_id FROM pocstars_groups WHERE active ORDER BY group_id",
  );
  return rows
    .map((row: any) => Number(row.group_id))
    .filter((groupId: number) => Number.isSafeInteger(groupId) && groupId > 0);
}

export async function getPocstarsDispatcherName(dispatcherUid: string) {
  const { rows } = await pool.query(
    "SELECT name FROM pocstars_dispatchers WHERE dispatcher_uid = $1",
    [String(dispatcherUid)],
  );
  return rows[0]?.name ? String(rows[0].name) : null;
}

// Platform-admin choice: attach a POCSTARS group to an organization as a unit
// and pull that group's pool radios into it.
// Claiming a group for an organization. The channel takes the vendor group's
// name and nothing else: the group id is the identity, and the inventory sync
// copies the vendor's name back over this row every cycle, so a local label
// chosen here would quietly revert within minutes. Renaming is done through
// PUT /api/org/channels/:id, which renames on the network first.
export async function assignPocstarsGroupToOrganization({ group_id, organization_id, group_company_id }: {
  group_id: string;
  organization_id: number;
  // The vendor company that actually owns this talk group. Supplied by the
  // caller because only the bridge can resolve it.
  group_company_id?: number | null;
}) {
  const groupId = String(group_id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: groups } = await client.query(
      "SELECT * FROM pocstars_groups WHERE group_id = $1 FOR UPDATE",
      [groupId],
    );
    const group = groups[0];
    if (!group) throw new Error("That channel is not in the registry. Run a sync first.");
    const { rows: organizations } = await client.query(
      "SELECT id, name FROM organizations WHERE id = $1",
      [organization_id],
    );
    if (!organizations[0]) throw new Error("The selected organization could not be found.");

    const { rows: existingChannels } = await client.query(
      `SELECT c.id, c.organization_id, o.name AS organization_name
         FROM channels c JOIN organizations o ON o.id = c.organization_id
        WHERE c.pocstars_group_id = $1`,
      [groupId],
    );
    const existingChannel = existingChannels[0];
    if (existingChannel && Number(existingChannel.organization_id) !== Number(organization_id)) {
      throw new Error(`Channel ${group.name} is already claimed by ${existingChannel.organization_name}.`);
    }

    // An organization must own the company its channels live in, or its
    // dispatcher seats are leased from a company that cannot reach them - the
    // seat signs in fine and then has no membership of the group it was asked
    // to monitor. Creating an organization provisions it a company up front,
    // which is right for a new customer and wrong for one that already has an
    // estate on the network: the provisioned company is a placeholder, and the
    // first inherited channel is what reveals where the organization really is.
    const claimedCompanyId = Number(group_company_id);
    if (Number.isSafeInteger(claimedCompanyId) && claimedCompanyId > 0) {
      const { rows: orgRows } = await client.query(
        "SELECT pocstars_company_id FROM organizations WHERE id = $1",
        [organization_id],
      );
      const ownCompanyId = Number(orgRows[0]?.pocstars_company_id) || null;

      if (ownCompanyId && ownCompanyId !== claimedCompanyId) {
        // Is the organization's own company still an empty placeholder? Only
        // then is it safe to correct silently.
        const { rows: inUse } = await client.query(
          `SELECT
             (SELECT COUNT(*) FROM devices d
               WHERE d.organization_id = $1 AND d.pocstars_managed) AS radios,
             (SELECT COUNT(*) FROM channels c
               WHERE c.organization_id = $1 AND c.pocstars_group_id IS NOT NULL
                 AND c.pocstars_group_id <> $2) AS channels`,
          [organization_id, groupId],
        );
        const holdsSomething = Number(inUse[0]?.radios || 0) > 0 || Number(inUse[0]?.channels || 0) > 0;
        if (holdsSomething) {
          throw new Error(
            `${organizations[0].name} already has radios on company ${ownCompanyId}, but `
            + `${group.name} belongs to company ${claimedCompanyId}. Move the channel or the radios first.`,
          );
        }
        await client.query(
          "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
          [organization_id, String(claimedCompanyId)],
        );
      } else if (!ownCompanyId) {
        await client.query(
          "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
          [organization_id, String(claimedCompanyId)],
        );
      }
    }

    let channelId: number;
    if (existingChannel) {
      channelId = Number(existingChannel.id);
    } else {
      const { rows } = await client.query(
        `INSERT INTO channels (organization_id, name, pocstars_group_id, provision_state)
         VALUES ($1,$2,$3,'ready')
         RETURNING id`,
        [organization_id, group.name || `Channel ${groupId}`, groupId],
      );
      channelId = Number(rows[0].id);
    }

    // Claim this group's unallocated radios for the organization, then mirror
    // their membership onto the new channel.
    const { rows: moved } = await client.query(
      `UPDATE devices d
          SET organization_id = $2
         FROM pocstars_radio_group_memberships m
        WHERE m.device_id = d.device_id
          AND m.group_id = $1
          AND d.organization_id IS NULL
        RETURNING d.device_id`,
      [groupId, organization_id],
    );
    await client.query(
      `INSERT INTO channel_devices (channel_id, device_id)
       SELECT $1, d.device_id
         FROM pocstars_radio_group_memberships m
         JOIN devices d ON d.device_id = m.device_id
        WHERE m.group_id = $2 AND d.organization_id = $3
       ON CONFLICT DO NOTHING`,
      [channelId, groupId, organization_id],
    );

    await client.query("COMMIT");
    return {
      group_id: groupId,
      group_name: group.name,
      organization_id: Number(organization_id),
      channel_id: channelId,
      radiosMoved: moved.length,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Release a channel back to the registry. Assignment was one-way, so a channel
// pointed at the wrong company could only be corrected in the database. This is
// the inverse of assignPocstarsGroupToOrganization: the claim record goes, and
// the radios it pulled in go back to the unallocated pool. The talk group on
// the radio network is untouched - releasing a claim is not retiring a channel.
export async function unassignPocstarsGroup(group_id: string) {
  const groupId = String(group_id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: channels } = await client.query(
      `SELECT c.id, c.name, c.organization_id, o.name AS organization_name
         FROM channels c
         JOIN organizations o ON o.id = c.organization_id
        WHERE c.pocstars_group_id = $1
        FOR UPDATE OF c`,
      [groupId],
    );
    const channel = channels[0];
    if (!channel) throw new Error("That channel is not assigned to any company.");

    // Only radios this group brought in. A handset that also sits on another
    // channel the company still holds stays where it is.
    const { rows: released } = await client.query(
      `UPDATE devices d
          SET organization_id = NULL, unit_id = NULL
        WHERE d.organization_id = $2
          AND EXISTS (
            SELECT 1 FROM pocstars_radio_group_memberships m
             WHERE m.device_id = d.device_id AND m.group_id = $1)
          AND NOT EXISTS (
            SELECT 1 FROM pocstars_radio_group_memberships m2
              JOIN channels c2 ON c2.pocstars_group_id = m2.group_id
             WHERE m2.device_id = d.device_id
               AND c2.organization_id = $2
               AND c2.pocstars_group_id <> $1)
        RETURNING d.device_id`,
      [groupId, channel.organization_id],
    );
    for (const device of released) {
      await client.query("DELETE FROM channel_devices WHERE device_id = $1", [device.device_id]);
    }
    await client.query("DELETE FROM channels WHERE id = $1", [channel.id]);
    await client.query("COMMIT");
    return {
      group_id: groupId,
      channel_id: Number(channel.id),
      channel_name: channel.name,
      organization_id: Number(channel.organization_id),
      organization_name: channel.organization_name,
      radiosReleased: released.length,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listPocstarsRegistry() {
  const [{ rows: dispatchers }, { rows: groups }, { rows: pool_radios }] = await Promise.all([
    pool.query("SELECT * FROM pocstars_dispatchers ORDER BY dispatcher_uid"),
    pool.query(
      // Assignment lives on channels - units carried it before channels
      // existed, and the migration above moved every mapping across. Reading
      // units here meant a successful assignment still displayed as
      // unassigned, so the button looked broken and got pressed again.
      `SELECT g.*,
              c.id AS channel_id,
              c.name AS channel_name,
              c.unit_id,
              ou.name AS unit_name,
              c.organization_id,
              o.name AS organization_name,
              (SELECT COUNT(*)::int FROM pocstars_radio_group_memberships m WHERE m.group_id = g.group_id) AS radio_count
         FROM pocstars_groups g
         LEFT JOIN channels c ON c.pocstars_group_id = g.group_id
         LEFT JOIN organizations o ON o.id = c.organization_id
         LEFT JOIN organization_units ou ON ou.id = c.unit_id
        ORDER BY g.active DESC, g.name`,
    ),
    pool.query(
      `SELECT d.device_id, d.name, d.active, d.pocstars_online, d.pocstars_last_seen_at,
              COALESCE(
                (SELECT json_agg(json_build_object('group_id', m.group_id, 'group_name', m.group_name))
                   FROM pocstars_radio_group_memberships m WHERE m.device_id = d.device_id),
                '[]'::json
              ) AS memberships
         FROM devices d
        WHERE d.pocstars_managed = true AND d.organization_id IS NULL
        ORDER BY d.pocstars_online DESC NULLS LAST, d.name`,
    ),
  ]);
  return { dispatchers, groups, pool_radios };
}

// The whole radio estate in one read, for the platform's "who owns what" view.
// Membership comes from the vendor sync rather than channel_devices, because a
// group can hold radios that were added outside MOMAS - that is exactly what the
// view has to show.
export async function listRadioNetwork() {
  const [{ rows: organizations }, { rows: channels }, { rows: foreign }, { rows: radios }] = await Promise.all([
    pool.query(
      `SELECT o.id, o.name, o.status, o.radio_seats, o.pocstars_company_id,
              COUNT(d.device_id)::int AS radio_count,
              COUNT(d.device_id) FILTER (WHERE d.pocstars_online)::int AS online_count
         FROM organizations o
         LEFT JOIN devices d ON d.organization_id = o.id AND d.pocstars_managed AND d.active
        GROUP BY o.id
        ORDER BY COUNT(d.device_id) DESC, o.name`,
    ),
    pool.query(
      `SELECT c.id, c.name, c.organization_id, c.unit_id, ou.name AS unit_name,
              c.pocstars_group_id, c.provision_state,
              COUNT(m.device_id)::int AS radio_count,
              COUNT(m.device_id) FILTER (WHERE d.pocstars_online)::int AS online_count
         FROM channels c
         LEFT JOIN organization_units ou ON ou.id = c.unit_id
         LEFT JOIN pocstars_radio_group_memberships m ON m.group_id = c.pocstars_group_id
         LEFT JOIN devices d ON d.device_id = m.device_id
        WHERE c.active
        GROUP BY c.id, ou.name
        ORDER BY c.name`,
    ),
    pool.query(
      `SELECT c.id AS channel_id, d.organization_id, COUNT(*)::int AS radio_count
         FROM channels c
         JOIN pocstars_radio_group_memberships m ON m.group_id = c.pocstars_group_id
         JOIN devices d ON d.device_id = m.device_id
        WHERE c.active AND d.organization_id IS DISTINCT FROM c.organization_id
        GROUP BY c.id, d.organization_id`,
    ),
    pool.query(
      `SELECT d.device_id, d.name, d.imei, d.organization_id, d.pocstars_online, d.pocstars_last_seen_at,
              COALESCE(array_agg(c.id ORDER BY c.name) FILTER (WHERE c.id IS NOT NULL), '{}') AS channel_ids
         FROM devices d
         LEFT JOIN pocstars_radio_group_memberships m ON m.device_id = d.device_id
         LEFT JOIN channels c ON c.pocstars_group_id = m.group_id AND c.active
        WHERE d.pocstars_managed AND d.active
        GROUP BY d.device_id
        ORDER BY d.name`,
    ),
  ]);
  return { organizations, channels, foreign, radios };
}
