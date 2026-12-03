// The link to the POCSTARS radio network: its companies, the inventory sync and group allocation.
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

// Platform-pool inventory sync. POCSTARS has no tenant concept, so the whole
// visible network lands in a platform-level registry: groups go to
// pocstars_groups, radios become pool devices (organization_id NULL) until a
// platform admin assigns their group — or the radio itself — to an
// organization. Radios whose group is already assigned follow it automatically.
//
// The whole network is ~700 radios across every tenant. This used to walk them
// one at a time - four to six statements each, several thousand in all, every
// one a round trip to the database - inside a single transaction. A run took
// about nineteen minutes and held row locks on the devices table throughout,
// so presence updates queued behind it for minutes at a time. It now reads and
// locks what it needs in a few queries, decides each radio in memory with
// exactly the rules below, and writes the outcome in a handful of bulk
// statements. Same decisions, same order, about twenty round trips.
export async function syncPocstarsPlatformInventory(inventory: any) {
  const dispatcherUid = String(inventory?.dispatcher?.id || "");
  if (!dispatcherUid || !Array.isArray(inventory?.groups) || !Array.isArray(inventory?.radios)) {
    throw new Error("The radio network returned an invalid inventory snapshot.");
  }
  // Who is online is a property of the voice plane. A snapshot taken from the
  // vendor database knows which handsets exist and which channels they sit on
  // but nothing about presence, so it must leave the presence columns as it
  // found them rather than reporting the whole fleet offline.
  const presenceKnown = inventory.presenceKnown !== false;

  const groups = inventory.groups
    .map((group: any) => ({
      id: String(group.id || ""),
      name: String(group.name || `Group ${group.id}`),
      type: Number(group.type || 0),
      // The vendor company that owns the talk group. This is what lets a
      // channel find its organization without anybody claiming it by hand.
      companyId: /^\d+$/.test(String(group.companyId || "")) ? String(group.companyId) : null,
    }))
    .filter((group: any) => /^\d+$/.test(group.id));
  // One row per group for the bulk writes, folded the way repeated sequential
  // upserts would have left it: the last name and type win, and the company
  // is the last one the vendor actually named.
  const groupRows = new Map<string, any>();
  for (const group of groups) {
    const earlier = groupRows.get(group.id);
    groupRows.set(group.id, { ...group, companyId: group.companyId ?? earlier?.companyId ?? null });
  }
  const uniqueGroups = [...groupRows.values()];

  // Read-only and untouched by this sync, so it is resolved once, up front.
  // Which organization owns each vendor company. A radio that sits in no
  // claimed group used to be unattributable however well we knew its company;
  // now that companies are organizations here, it is not.
  const organizationByCompany = await organizationIdsByCompanyId();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO pocstars_dispatchers (dispatcher_uid, name)
       VALUES ($1,$2)
       ON CONFLICT (dispatcher_uid) DO UPDATE SET name = EXCLUDED.name`,
      [dispatcherUid, String(inventory.dispatcher?.name || dispatcherUid)],
    );

    let groupsCreated = 0;
    if (uniqueGroups.length) {
      const { rows } = await client.query(
        `INSERT INTO pocstars_groups (group_id, name, type, source_dispatcher_uid, company_id, active, last_seen_at)
         SELECT g.id, g.name, g.type, $5, g.company_id, true, NOW()
           FROM unnest($1::text[], $2::text[], $3::int[], $4::text[]) AS g(id, name, type, company_id)
         ON CONFLICT (group_id) DO UPDATE SET
           name = EXCLUDED.name,
           type = EXCLUDED.type,
           source_dispatcher_uid = EXCLUDED.source_dispatcher_uid,
           company_id = COALESCE(EXCLUDED.company_id, pocstars_groups.company_id),
           active = true,
           last_seen_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          uniqueGroups.map((group) => group.id),
          uniqueGroups.map((group) => group.name),
          uniqueGroups.map((group) => group.type),
          uniqueGroups.map((group) => group.companyId),
          dispatcherUid,
        ],
      );
      groupsCreated = rows.filter((row: any) => row.inserted).length;
      // Keep an already-claimed channel's name in step with the vendor.
      await client.query(
        `UPDATE channels c
            SET name = g.name, updated_at = NOW()
           FROM unnest($1::text[], $2::text[]) AS g(id, name)
          WHERE c.pocstars_group_id = g.id AND c.name IS DISTINCT FROM g.name`,
        [uniqueGroups.map((group) => group.id), uniqueGroups.map((group) => group.name)],
      );
    }
    // Every snapshot entry that was not a first sighting counted as an update.
    const groupsUpdated = groups.length - groupsCreated;
    const seenGroupIds = groups.map((group: any) => group.id);
    if (seenGroupIds.length) {
      await client.query(
        `UPDATE pocstars_groups SET active = false
          WHERE source_dispatcher_uid = $1 AND NOT (group_id = ANY($2::text[]))`,
        [dispatcherUid, seenGroupIds],
      );
    }

    // Channels follow their vendor company, exactly as radios do. Every company
    // the sync enumerates is already an organization here, so a talk group's
    // owner is known without anybody claiming it by hand - and claiming each
    // one by hand is the whole job this removes.
    //
    // Two rules, both borrowed from the radio path because the reasoning is the
    // same. A channel row that already exists is a decision somebody made here
    // and is never touched, so an operator's assignment always outranks the
    // company. And a group whose company maps to no organization is left in the
    // registry unclaimed rather than guessed at.
    const claims = new Map<string, { organizationId: number; name: string }>();
    for (const group of groups) {
      if (!group.companyId || claims.has(group.id)) continue;
      const organizationId = organizationByCompany.get(group.companyId);
      if (!organizationId) continue;
      claims.set(group.id, { organizationId, name: group.name || `Channel ${group.id}` });
    }
    let channelsClaimed = 0;
    if (claims.size) {
      const { rowCount } = await client.query(
        // DO NOTHING is the rule, not an optimisation: a group already claimed
        // belongs to whoever claimed it, whether that was an operator or an
        // earlier cycle, and it is also what makes this safe against a manual
        // claim landing while the sync is mid-run.
        `INSERT INTO channels (organization_id, name, pocstars_group_id, provision_state)
         SELECT c.organization_id, c.name, c.group_id, 'ready'
           FROM unnest($1::int[], $2::text[], $3::text[]) WITH ORDINALITY AS c(organization_id, name, group_id, ord)
          ORDER BY c.ord
         ON CONFLICT (pocstars_group_id) WHERE pocstars_group_id IS NOT NULL
         DO NOTHING`,
        [
          [...claims.values()].map((claim) => claim.organizationId),
          [...claims.values()].map((claim) => claim.name),
          [...claims.keys()],
        ],
      );
      channelsClaimed = rowCount || 0;
    }

    // Channels already claimed by an organization - including any just claimed
    // above, so a newly discovered channel carries its radios on this same run
    // rather than the next one. Radios in these groups follow the owner.
    const { rows: claimedChannels } = await client.query(
      `SELECT id, organization_id, unit_id, pocstars_group_id FROM channels
        WHERE pocstars_group_id IS NOT NULL`,
    );
    const unitByGroup = new Map<string, { channelId: number; unitId: number | null; organizationId: number }>();
    for (const channel of claimedChannels) {
      unitByGroup.set(String(channel.pocstars_group_id), {
        channelId: Number(channel.id),
        unitId: channel.unit_id ? Number(channel.unit_id) : null,
        organizationId: Number(channel.organization_id),
      });
    }

    const membershipsByRadio = new Map<string, string[]>();
    const groupById = new Map<string, any>(groups.map((group: any) => [group.id, group]));
    for (const membership of inventory.memberships || []) {
      const radioId = String(membership.radioId || "");
      const groupId = String(membership.groupId || "");
      if (!/^\d+$/.test(radioId) || !groupById.has(groupId)) continue;
      const current = membershipsByRadio.get(radioId) || [];
      if (!current.includes(groupId)) current.push(groupId);
      membershipsByRadio.set(radioId, current);
    }

    // Every row any radio could touch, read and locked once: the radios
    // themselves, and the rows holding their IMEIs, which are the only rows
    // the re-flash rule below can retire.
    const radioIds = inventory.radios
      .map((radio: any) => String(radio.id || ""))
      .filter((radioId: string) => /^\d+$/.test(radioId));
    const radioImeis = inventory.radios
      .map((radio: any) => (radio.imei ? String(radio.imei).trim() : ""))
      .filter(Boolean);
    const { rows: lockedRows } = await client.query(
      `SELECT * FROM devices
        WHERE device_id = ANY($1::text[])
           OR (imei = ANY($2::text[]) AND pocstars_managed = true)
        ORDER BY device_id
          FOR UPDATE`,
      [radioIds, radioImeis],
    );
    // The working copy every decision reads from and writes to, so each radio
    // sees exactly what the one before it left behind.
    const rowsById = new Map<string, any>(lockedRows.map((row: any) => [String(row.device_id), { ...row }]));
    const presentAtStart = new Set<string>(rowsById.keys());
    const upserted = new Set<string>();
    const superseded = new Set<string>();

    let radiosCreated = 0;
    let radiosUpdated = 0;
    let radiosSuperseded = 0;
    let pooled = 0;
    let dispatchersSkipped = 0;
    const seenRadioIds: string[] = [];

    for (const radio of inventory.radios) {
      const radioId = String(radio.id || "");
      if (!/^\d+$/.test(radioId)) continue;
      // Other dispatcher consoles show up in group membership; they are not
      // field radios and must not be imported as devices.
      if (Number(radio.role) === 3) {
        dispatchersSkipped += 1;
        continue;
      }
      const existing = rowsById.get(radioId);
      const membershipIds = membershipsByRadio.get(radioId) || [];
      const radioCompanyId = /^\d+$/.test(String(radio.companyId || ""))
        ? String(radio.companyId)
        : null;
      const radioImei = radio.imei ? String(radio.imei).trim() : null;

      // IMEI-first reconciliation. The vendor issues a fresh uid when a handset
      // is re-flashed or re-provisioned, and the uid is what every MOMAS row
      // keys on - so without this the same physical radio arrives as a brand
      // new pool device while its old row goes stale, and an organization
      // silently loses a handset it is still holding in its hand.
      //
      // Only the MOMAS-side facts move across. The history stays with the old
      // device_id, which is the honest record: the vendor considers it a
      // different user, and those locations and recordings really were made
      // under it. The uid remains the storage key; the IMEI is how we recognise
      // the hardware behind two of them.
      let predecessor: any = null;
      if (!existing && radioImei) {
        for (const row of rowsById.values()) {
          if (row.imei === radioImei && String(row.device_id) !== radioId && row.pocstars_managed === true) {
            predecessor = row;
            break;
          }
        }
      }
      const prior = existing || predecessor;

      let organizationId: number | null = prior?.organization_id
        ? Number(prior.organization_id)
        : null;
      let unitId: number | null = prior?.unit_id ? Number(prior.unit_id) : null;

      if (organizationId) {
        // Assigned radio: keep its organization. Re-derive the unit only from
        // groups mapped inside that same organization, preserving a still-valid
        // assignment first.
        const validUnitIds = membershipIds
          .map((groupId) => unitByGroup.get(groupId))
          .filter((entry) => entry && entry.organizationId === organizationId)
          .map((entry) => entry!.unitId);
        if (!unitId || !validUnitIds.includes(unitId)) {
          unitId = validUnitIds[0] ?? unitId ?? null;
        }
      } else {
        // Pool radio: follow an assigned group if one exists, otherwise stay
        // platform-level until an admin decides.
        const assignedGroupId = membershipIds
          .slice()
          .sort((left, right) => {
            const typeDifference = Number(groupById.get(left)?.type || 0) - Number(groupById.get(right)?.type || 0);
            return typeDifference || Number(left) - Number(right);
          })
          .find((groupId) => unitByGroup.has(groupId));
        if (assignedGroupId) {
          const target = unitByGroup.get(assignedGroupId)!;
          organizationId = target.organizationId;
          unitId = target.unitId;
        } else {
          // The vendor company, second and not first. A claimed channel is a
          // decision somebody made here, and it must keep outranking the
          // company the radio happens to sit in - otherwise importing a company
          // would quietly pull radios back off the channels an operator had
          // already given them away on.
          //
          // Where it does apply, this is what stops another tenant's handsets
          // from sitting in our allocatable pool looking like spare hardware.
          const companyOrganizationId = radioCompanyId
            ? organizationByCompany.get(radioCompanyId)
            : undefined;
          if (companyOrganizationId) organizationId = companyOrganizationId;
          else pooled += 1;
        }
      }

      // An IMEI identifies one handset, so it has to be released by the old row
      // before the new one can take it. Both rows are written in the same
      // transaction below, so a failure leaves the old row intact and still
      // owning the radio, instead of two rows owning it or neither.
      if (predecessor) {
        Object.assign(predecessor, {
          imei: null,
          active: false,
          pocstars_online: false,
          pocstars_superseded_by: radioId,
        });
        superseded.add(String(predecessor.device_id));
        radiosSuperseded += 1;
      }

      if (existing) {
        // What the upsert's ON CONFLICT clause did to a row already there.
        Object.assign(existing, {
          organization_id: organizationId,
          unit_id: unitId,
          name: String(radio.name || `Radio ${radioId}`),
          device_type: existing.device_type ?? "handheld",
          active: true,
          // Seen again: whatever made it disappear before, it is back, and a
          // stale marker here would keep flagging a working radio as an orphan.
          pocstars_missing_since: null,
          pocstars_managed: true,
          pocstars_online: presenceKnown ? Boolean(radio.online) : existing.pocstars_online,
          pocstars_source_dispatcher_uid: dispatcherUid,
          // Only the database plane carries the IMEI (the voice plane's contact
          // list has no account), so keep the known value when a sync omits it.
          imei: radioImei ?? existing.imei,
          // A radio's company changes when a platform admin reassigns it, and
          // the vendor is the authority on where it ended up.
          pocstars_company_id: radioCompanyId ?? existing.pocstars_company_id,
        });
        radiosUpdated += 1;
      } else {
        rowsById.set(radioId, {
          device_id: radioId,
          organization_id: organizationId,
          unit_id: unitId,
          name: String(radio.name || `Radio ${radioId}`),
          // Inherited only when this row is replacing a re-registered handset;
          // null on an ordinary radio.
          operator: predecessor?.operator || null,
          device_type: predecessor?.device_type || "handheld",
          notes: predecessor?.notes || null,
          active: true,
          pocstars_missing_since: null,
          pocstars_managed: true,
          pocstars_online: presenceKnown ? Boolean(radio.online) : null,
          pocstars_source_dispatcher_uid: dispatcherUid,
          imei: radioImei,
          pocstars_company_id: radioCompanyId,
          pocstars_superseded_by: null,
        });
        radiosCreated += 1;
      }
      upserted.add(radioId);
      seenRadioIds.push(radioId);
    }

    // Write the outcome. Rows that were here already are updated in place
    // (they are locked, so the working copy is exactly what they hold); rows
    // first seen this run are inserted. Columns this sync never sets are left
    // alone, and the seen-at stamps are taken from the database clock.
    const changed = [...rowsById.values()].filter(
      (row) => presentAtStart.has(String(row.device_id))
        && (upserted.has(String(row.device_id)) || superseded.has(String(row.device_id))),
    );
    if (changed.length) {
      await client.query(
        `UPDATE devices d SET
           organization_id = v.organization_id,
           unit_id = v.unit_id,
           name = v.name,
           device_type = v.device_type,
           active = v.active,
           pocstars_missing_since = CASE WHEN v.seen THEN NULL ELSE d.pocstars_missing_since END,
           pocstars_managed = v.pocstars_managed,
           pocstars_online = v.pocstars_online,
           pocstars_last_seen_at = CASE WHEN v.seen AND $14::boolean THEN NOW() ELSE d.pocstars_last_seen_at END,
           pocstars_source_dispatcher_uid = v.source_uid,
           imei = v.imei,
           pocstars_company_id = v.company_id,
           pocstars_superseded_by = v.superseded_by
         FROM unnest($1::text[], $2::int[], $3::int[], $4::text[], $5::text[], $6::boolean[],
                     $7::boolean[], $8::boolean[], $9::text[], $10::text[], $11::text[], $12::text[],
                     $13::boolean[])
           AS v(device_id, organization_id, unit_id, name, device_type, active,
                pocstars_managed, pocstars_online, source_uid, imei, company_id, superseded_by, seen)
        WHERE d.device_id = v.device_id`,
        [
          changed.map((row) => String(row.device_id)),
          changed.map((row) => row.organization_id ?? null),
          changed.map((row) => row.unit_id ?? null),
          changed.map((row) => row.name ?? null),
          changed.map((row) => row.device_type ?? null),
          changed.map((row) => row.active ?? null),
          changed.map((row) => row.pocstars_managed ?? null),
          changed.map((row) => row.pocstars_online ?? null),
          changed.map((row) => row.pocstars_source_dispatcher_uid ?? null),
          changed.map((row) => row.imei ?? null),
          changed.map((row) => row.pocstars_company_id ?? null),
          changed.map((row) => row.pocstars_superseded_by ?? null),
          changed.map((row) => upserted.has(String(row.device_id))),
          presenceKnown,
        ],
      );
    }
    const created = [...rowsById.values()].filter((row) => !presentAtStart.has(String(row.device_id)));
    if (created.length) {
      // ON CONFLICT covers a radio that someone added by hand between the read
      // above and this write; it updates exactly as the sync always has.
      await client.query(
        `INSERT INTO devices (
           device_id, organization_id, unit_id, name, company, operator,
           device_type, notes, active, pocstars_managed, pocstars_online,
           pocstars_last_seen_at, pocstars_source_dispatcher_uid, imei,
           pocstars_company_id, pocstars_superseded_by
         )
         SELECT v.device_id, v.organization_id, v.unit_id, v.name, NULL, v.operator,
                v.device_type, v.notes, v.active, true, v.pocstars_online,
                CASE WHEN $15::boolean THEN NOW() ELSE NULL END,
                v.source_uid, v.imei, v.company_id, v.superseded_by
           FROM unnest($1::text[], $2::int[], $3::int[], $4::text[], $5::text[], $6::text[],
                       $7::text[], $8::boolean[], $9::boolean[], $10::text[], $11::text[],
                       $12::text[], $13::text[], $14::int[])
             AS v(device_id, organization_id, unit_id, name, operator, device_type,
                  notes, active, pocstars_online, source_uid, imei, company_id, superseded_by, ord)
          ORDER BY v.ord
         ON CONFLICT (device_id) DO UPDATE SET
           organization_id = EXCLUDED.organization_id,
           unit_id = EXCLUDED.unit_id,
           name = EXCLUDED.name,
           operator = devices.operator,
           device_type = COALESCE(devices.device_type, EXCLUDED.device_type),
           active = true,
           pocstars_missing_since = NULL,
           pocstars_managed = true,
           pocstars_online = CASE WHEN $15::boolean THEN EXCLUDED.pocstars_online ELSE devices.pocstars_online END,
           pocstars_last_seen_at = CASE WHEN $15::boolean THEN NOW() ELSE devices.pocstars_last_seen_at END,
           pocstars_source_dispatcher_uid = EXCLUDED.pocstars_source_dispatcher_uid,
           imei = COALESCE(EXCLUDED.imei, devices.imei),
           pocstars_company_id = COALESCE(EXCLUDED.pocstars_company_id, devices.pocstars_company_id)`,
        [
          created.map((row) => String(row.device_id)),
          created.map((row) => row.organization_id ?? null),
          created.map((row) => row.unit_id ?? null),
          created.map((row) => row.name ?? null),
          created.map((row) => row.operator ?? null),
          created.map((row) => row.device_type ?? null),
          created.map((row) => row.notes ?? null),
          created.map((row) => row.active ?? null),
          created.map((row) => row.pocstars_online ?? null),
          created.map((row) => row.pocstars_source_dispatcher_uid ?? null),
          created.map((row) => row.imei ?? null),
          created.map((row) => row.pocstars_company_id ?? null),
          created.map((row) => row.pocstars_superseded_by ?? null),
          created.map((_, index) => index),
          presenceKnown,
        ],
      );
    }

    // Mirror vendor group membership onto the claimed channels of the radio's
    // own organization, so a tenant's channel list reflects the radio network
    // without anyone re-entering it.
    const touchedRadioIds = [...upserted];
    if (touchedRadioIds.length) {
      await client.query(
        `DELETE FROM channel_devices cd USING channels c
          WHERE cd.channel_id = c.id AND cd.device_id = ANY($1::text[])
            AND c.pocstars_group_id IS NOT NULL`,
        [touchedRadioIds],
      );
      const channelPairs: Array<[number, string]> = [];
      const membershipRows: Array<[string, string, string | null, number | null]> = [];
      for (const radioId of touchedRadioIds) {
        const organizationId = rowsById.get(radioId)?.organization_id
          ? Number(rowsById.get(radioId).organization_id)
          : null;
        const membershipIds = membershipsByRadio.get(radioId) || [];
        if (organizationId) {
          for (const groupId of membershipIds) {
            const target = unitByGroup.get(groupId);
            if (!target || target.organizationId !== organizationId) continue;
            channelPairs.push([target.channelId, radioId]);
          }
        }
        for (const groupId of membershipIds) {
          const group = groupById.get(groupId);
          membershipRows.push([radioId, groupId, group?.name || null, group?.type ?? null]);
        }
      }
      if (channelPairs.length) {
        await client.query(
          `INSERT INTO channel_devices (channel_id, device_id)
           SELECT * FROM unnest($1::int[], $2::text[])
           ON CONFLICT DO NOTHING`,
          [channelPairs.map((pair) => pair[0]), channelPairs.map((pair) => pair[1])],
        );
      }
      await client.query(
        "DELETE FROM pocstars_radio_group_memberships WHERE device_id = ANY($1::text[])",
        [touchedRadioIds],
      );
      if (membershipRows.length) {
        await client.query(
          `INSERT INTO pocstars_radio_group_memberships (
             device_id, group_id, group_name, group_type, last_seen_at
           )
           SELECT m.device_id, m.group_id, m.group_name, m.group_type, NOW()
             FROM unnest($1::text[], $2::text[], $3::text[], $4::int[])
               AS m(device_id, group_id, group_name, group_type)`,
          [
            membershipRows.map((row) => row[0]),
            membershipRows.map((row) => row[1]),
            membershipRows.map((row) => row[2]),
            membershipRows.map((row) => row[3]),
          ],
        );
      }
    }

    const staleParams: any[] = [dispatcherUid];
    let staleSql = `
      UPDATE devices
         SET active = false,
             pocstars_online = false,
             -- COALESCE, so this records when the radio first went missing
             -- rather than when the most recent sync noticed it again. The
             -- console reports the age of the disappearance, and a radio that
             -- has been gone a week should not look like it went this minute.
             pocstars_missing_since = COALESCE(pocstars_missing_since, NOW())
       WHERE pocstars_managed = true
         AND pocstars_source_dispatcher_uid = $1`;
    if (seenRadioIds.length) {
      staleParams.push(seenRadioIds);
      staleSql += " AND NOT (device_id = ANY($2::text[]))";
    }
    const staleResult = await client.query(staleSql, staleParams);

    const summary = {
      dispatcher: inventory.dispatcher,
      groupsFound: groups.length,
      groupsCreated,
      groupsUpdated,
      radiosFound: inventory.radios.length,
      radiosCreated,
      radiosUpdated,
      radiosMarkedInactive: staleResult.rowCount,
      // Handsets the vendor re-registered under a new uid, recognised by IMEI
      // and carried across rather than left behind as a stale row.
      radiosSuperseded,
      dispatchersSkipped,
      pooled,
      channelsClaimed,
      companiesImported: inventory.companiesImported || [],
      source: String(inventory.source || "voice"),
      presenceKnown,
      observedAt: inventory.observedAt || new Date().toISOString(),
    };
    await client.query(
      `UPDATE pocstars_dispatchers
          SET last_sync_at = NOW(), last_sync_summary = $2::jsonb
        WHERE dispatcher_uid = $1`,
      [dispatcherUid, JSON.stringify(summary)],
    );
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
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
