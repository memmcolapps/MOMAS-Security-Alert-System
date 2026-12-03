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
//
// The steps below run in this order inside one transaction; each is a function
// of its own so the order and what each step hands the next can be read at a
// glance in syncPocstarsPlatformInventory at the bottom.
import type { PoolClient } from "pg";
import { pool } from "./pool";
import { organizationIdsByCompanyId } from "./radio-network";

type Group = { id: string; name: string; type: number; companyId: string | null };
type ClaimedChannel = { channelId: number; unitId: number | null; organizationId: number };

/** The snapshot's groups, cleaned, plus one row per group for the bulk writes. */
export function normaliseGroups(inventory: any) {
  const groups: Group[] = inventory.groups
    .map((group: any) => ({
      id: String(group.id || ""),
      name: String(group.name || `Group ${group.id}`),
      type: Number(group.type || 0),
      // The vendor company that owns the talk group. This is what lets a
      // channel find its organization without anybody claiming it by hand.
      companyId: /^\d+$/.test(String(group.companyId || "")) ? String(group.companyId) : null,
    }))
    .filter((group: Group) => /^\d+$/.test(group.id));
  // One row per group for the bulk writes, folded the way repeated sequential
  // upserts would have left it: the last name and type win, and the company
  // is the last one the vendor actually named.
  const groupRows = new Map<string, Group>();
  for (const group of groups) {
    const earlier = groupRows.get(group.id);
    groupRows.set(group.id, { ...group, companyId: group.companyId ?? earlier?.companyId ?? null });
  }
  return { groups, uniqueGroups: [...groupRows.values()] };
}

/** Records the groups, renames claimed channels to match, and retires groups no longer seen. */
async function writeGroups(client: PoolClient, dispatcherUid: string, groups: Group[], uniqueGroups: Group[]) {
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
  const seenGroupIds = groups.map((group) => group.id);
  if (seenGroupIds.length) {
    await client.query(
      `UPDATE pocstars_groups SET active = false
        WHERE source_dispatcher_uid = $1 AND NOT (group_id = ANY($2::text[]))`,
      [dispatcherUid, seenGroupIds],
    );
  }
  return { groupsCreated, groupsUpdated };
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
async function claimChannelsByCompany(client: PoolClient, groups: Group[], organizationByCompany: Map<string, number>) {
  const claims = new Map<string, { organizationId: number; name: string }>();
  for (const group of groups) {
    if (!group.companyId || claims.has(group.id)) continue;
    const organizationId = organizationByCompany.get(group.companyId);
    if (!organizationId) continue;
    claims.set(group.id, { organizationId, name: group.name || `Channel ${group.id}` });
  }
  if (!claims.size) return 0;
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
  return rowCount || 0;
}

// Channels already claimed by an organization - including any just claimed
// above, so a newly discovered channel carries its radios on this same run
// rather than the next one. Radios in these groups follow the owner.
async function loadClaimedChannels(client: PoolClient) {
  const { rows: claimedChannels } = await client.query(
    `SELECT id, organization_id, unit_id, pocstars_group_id FROM channels
      WHERE pocstars_group_id IS NOT NULL`,
  );
  const unitByGroup = new Map<string, ClaimedChannel>();
  for (const channel of claimedChannels) {
    unitByGroup.set(String(channel.pocstars_group_id), {
      channelId: Number(channel.id),
      unitId: channel.unit_id ? Number(channel.unit_id) : null,
      organizationId: Number(channel.organization_id),
    });
  }
  return unitByGroup;
}

/** Each radio's groups, in snapshot order, counting only groups in the snapshot. */
export function membershipsByRadioId(inventory: any, groupById: Map<string, Group>) {
  const membershipsByRadio = new Map<string, string[]>();
  for (const membership of inventory.memberships || []) {
    const radioId = String(membership.radioId || "");
    const groupId = String(membership.groupId || "");
    if (!/^\d+$/.test(radioId) || !groupById.has(groupId)) continue;
    const current = membershipsByRadio.get(radioId) || [];
    if (!current.includes(groupId)) current.push(groupId);
    membershipsByRadio.set(radioId, current);
  }
  return membershipsByRadio;
}

// Every row any radio could touch, read and locked once: the radios
// themselves, and every row holding one of their IMEIs. Managed rows are the
// only ones the re-flash rule below can retire; a hand-added device is read
// too, so a radio reporting its IMEI is seen before the unique index refuses
// the write.
async function lockRadioRows(client: PoolClient, inventory: any) {
  const radioIds = inventory.radios
    .map((radio: any) => String(radio.id || ""))
    .filter((radioId: string) => /^\d+$/.test(radioId));
  const radioImeis = inventory.radios
    .map((radio: any) => (radio.imei ? String(radio.imei).trim() : ""))
    .filter(Boolean);
  const { rows: lockedRows } = await client.query(
    `SELECT * FROM devices
      WHERE device_id = ANY($1::text[])
         OR imei = ANY($2::text[])
      ORDER BY device_id
        FOR UPDATE`,
    [radioIds, radioImeis],
  );
  return lockedRows;
}

/**
 * Decides every radio in the snapshot, in order, against a working copy of
 * the locked rows. No database: rowsById is changed in place so each radio
 * sees exactly what the one before it left behind, and the caller writes the
 * outcome.
 */
export function decideRadios({
  inventory,
  rowsById,
  membershipsByRadio,
  groupById,
  unitByGroup,
  organizationByCompany,
  dispatcherUid,
  presenceKnown,
}: {
  inventory: any;
  rowsById: Map<string, any>;
  membershipsByRadio: Map<string, string[]>;
  groupById: Map<string, Group>;
  unitByGroup: Map<string, ClaimedChannel>;
  organizationByCompany: Map<string, number>;
  dispatcherUid: string;
  presenceKnown: boolean;
}) {
  const upserted = new Set<string>();
  const superseded = new Set<string>();
  let radiosCreated = 0;
  let radiosUpdated = 0;
  let radiosSuperseded = 0;
  let pooled = 0;
  let dispatchersSkipped = 0;
  const seenRadioIds: string[] = [];
  // Which row holds each IMEI right now. The database allows one row per
  // IMEI, and one radio clashing with it used to abort the whole sync, so a
  // radio whose IMEI another row still holds is synced without it instead,
  // and the clash is reported for someone to resolve.
  const imeiHolder = new Map<string, string>();
  for (const row of rowsById.values()) {
    if (row.imei) imeiHolder.set(row.imei, String(row.device_id));
  }
  const imeiConflicts: Array<{ radioId: string; imei: string; heldBy: string }> = [];
  const claimImei = (radioId: string, wanted: string | null, current: string | null) => {
    const holder = wanted ? imeiHolder.get(wanted) : undefined;
    if (wanted && holder && holder !== radioId) {
      imeiConflicts.push({ radioId, imei: wanted, heldBy: holder });
      return current;
    }
    const imei = wanted ?? current;
    if (current && current !== imei && imeiHolder.get(current) === radioId) imeiHolder.delete(current);
    if (imei) imeiHolder.set(imei, radioId);
    return imei;
  };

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
      imeiHolder.delete(predecessor.imei);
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
        imei: claimImei(radioId, radioImei, existing.imei),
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
        imei: claimImei(radioId, radioImei, null),
        pocstars_company_id: radioCompanyId,
        pocstars_superseded_by: null,
      });
      radiosCreated += 1;
    }
    upserted.add(radioId);
    seenRadioIds.push(radioId);
  }

  return {
    upserted, superseded, seenRadioIds, radiosCreated, radiosUpdated, radiosSuperseded, pooled, dispatchersSkipped,
    imeiConflicts,
  };
}

// Write the outcome. Rows that were here already are updated in place
// (they are locked, so the working copy is exactly what they hold); rows
// first seen this run are inserted. Columns this sync never sets are left
// alone, and the seen-at stamps are taken from the database clock.
async function writeRadios(
  client: PoolClient,
  { rowsById, presentAtStart, imeiAtStart, upserted, superseded, presenceKnown }: {
    rowsById: Map<string, any>;
    presentAtStart: Set<string>;
    imeiAtStart: Map<string, string | null>;
    upserted: Set<string>;
    superseded: Set<string>;
    presenceKnown: boolean;
  },
) {
  const changed = [...rowsById.values()].filter(
    (row) => presentAtStart.has(String(row.device_id))
      && (upserted.has(String(row.device_id)) || superseded.has(String(row.device_id))),
  );
  // The unique IMEI index is checked row by row, so one bulk UPDATE in which
  // two radios trade IMEIs would collide halfway through. Clearing just the
  // IMEIs that change first makes the order irrelevant; the decisions already
  // guarantee the final values are unique.
  const movingImei = changed.filter(
    (row) => imeiAtStart.get(String(row.device_id)) && imeiAtStart.get(String(row.device_id)) !== row.imei,
  );
  if (movingImei.length) {
    await client.query(
      "UPDATE devices SET imei = NULL WHERE device_id = ANY($1::text[])",
      [movingImei.map((row) => String(row.device_id))],
    );
  }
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
}

// Mirror vendor group membership onto the claimed channels of the radio's
// own organization, so a tenant's channel list reflects the radio network
// without anyone re-entering it.
async function mirrorMemberships(
  client: PoolClient,
  { upserted, rowsById, membershipsByRadio, unitByGroup, groupById }: {
    upserted: Set<string>;
    rowsById: Map<string, any>;
    membershipsByRadio: Map<string, string[]>;
    unitByGroup: Map<string, ClaimedChannel>;
    groupById: Map<string, Group>;
  },
) {
  const touchedRadioIds = [...upserted];
  if (!touchedRadioIds.length) return;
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

/** Radios this dispatcher used to see and no longer does: inactive, and when they went missing. */
async function markMissingRadios(client: PoolClient, dispatcherUid: string, seenRadioIds: string[]) {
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
  return staleResult.rowCount;
}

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
  const { groups, uniqueGroups } = normaliseGroups(inventory);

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

    const { groupsCreated, groupsUpdated } = await writeGroups(client, dispatcherUid, groups, uniqueGroups);
    const channelsClaimed = await claimChannelsByCompany(client, groups, organizationByCompany);
    const unitByGroup = await loadClaimedChannels(client);
    const groupById = new Map<string, Group>(groups.map((group) => [group.id, group]));
    const membershipsByRadio = membershipsByRadioId(inventory, groupById);

    const lockedRows = await lockRadioRows(client, inventory);
    // The working copy every decision reads from and writes to, so each radio
    // sees exactly what the one before it left behind.
    const rowsById = new Map<string, any>(lockedRows.map((row: any) => [String(row.device_id), { ...row }]));
    const presentAtStart = new Set<string>(rowsById.keys());
    const imeiAtStart = new Map<string, string | null>(
      lockedRows.map((row: any) => [String(row.device_id), row.imei ?? null]),
    );

    const decided = decideRadios({
      inventory,
      rowsById,
      membershipsByRadio,
      groupById,
      unitByGroup,
      organizationByCompany,
      dispatcherUid,
      presenceKnown,
    });
    const { upserted, superseded, seenRadioIds } = decided;

    await writeRadios(client, { rowsById, presentAtStart, imeiAtStart, upserted, superseded, presenceKnown });
    await mirrorMemberships(client, { upserted, rowsById, membershipsByRadio, unitByGroup, groupById });
    const radiosMarkedInactive = await markMissingRadios(client, dispatcherUid, seenRadioIds);

    const summary = {
      dispatcher: inventory.dispatcher,
      groupsFound: groups.length,
      groupsCreated,
      groupsUpdated,
      radiosFound: inventory.radios.length,
      radiosCreated: decided.radiosCreated,
      radiosUpdated: decided.radiosUpdated,
      radiosMarkedInactive,
      // Handsets the vendor re-registered under a new uid, recognised by IMEI
      // and carried across rather than left behind as a stale row.
      radiosSuperseded: decided.radiosSuperseded,
      dispatchersSkipped: decided.dispatchersSkipped,
      // Radios synced without their IMEI because another device row holds it,
      // usually one added by hand before the network knew the handset.
      imeiConflicts: decided.imeiConflicts,
      pooled: decided.pooled,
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
