// Organizations: their settings, members and units.
import { DISCOVERED_STATUS } from "../pocstars/vendor-companies";
import { MODULES, normalizeModules } from "../modules";
import { pool } from "./pool";
import { organizationsSharingCompanyId } from "./radio-network";
import { USER_SECURITY_COLUMNS, createUser, getUserByEmail, getUserById, prepareExistingUser } from "./users";
import { createAuditLog } from "./audit";

export function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export async function getStatesForOrganization(organizationId) {
  const { rows } = await pool.query(
    "SELECT state FROM organization_states WHERE organization_id = $1 ORDER BY state",
    [organizationId],
  );
  return rows.map((row) => row.state);
}

export async function createOrganization({
  name,
  slug,
  all_states = false,
  states = [],
  status = "active",
  pocstars_company_id = null,
  pocstars_company_name = null,
  radio_seats = 2,
  platform_radio_seats = 1,
  modules = [...MODULES] as string[],
}) {
  const selectedModules = normalizeModules((Array.isArray(modules) ? modules : [...MODULES]).map((module) => String(module).toLowerCase()));
  if (!selectedModules.length) throw new Error("Select at least one module.");
  const finalSlug = slugify(slug || name);
  const { rows } = await pool.query(
    `INSERT INTO organizations (
       name, slug, status, all_states, pocstars_company_id, pocstars_company_name,
       radio_seats, platform_radio_seats, modules
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      name,
      finalSlug,
      status,
      Boolean(all_states),
      pocstars_company_id ? String(pocstars_company_id) : null,
      pocstars_company_name || null,
      Math.max(1, Number(radio_seats) || 2),
      Math.max(0, Number(platform_radio_seats) || 0),
      selectedModules,
    ],
  );
  await setOrganizationStates(rows[0].id, states);
  return getOrganization(rows[0].id);
}

export async function listOrganizations() {
  const { rows } = await pool.query(`
    SELECT o.*,
      COALESCE(json_agg(DISTINCT os.state) FILTER (WHERE os.state IS NOT NULL), '[]') AS states,
      COUNT(DISTINCT d.device_id)::int AS device_count,
      COUNT(DISTINCT m.user_id)::int AS user_count,
      COUNT(DISTINCT c.id)::int AS channel_count
    FROM organizations o
    LEFT JOIN organization_states os ON os.organization_id = o.id
    LEFT JOIN devices d ON d.organization_id = o.id
    LEFT JOIN organization_memberships m ON m.organization_id = o.id
    LEFT JOIN channels c ON c.organization_id = o.id
    GROUP BY o.id
    ORDER BY o.created_at DESC
  `);
  return rows;
}

export async function getOrganization(id) {
  const { rows } = await pool.query(
    `SELECT o.*,
      COALESCE(json_agg(DISTINCT os.state) FILTER (WHERE os.state IS NOT NULL), '[]') AS states
     FROM organizations o
     LEFT JOIN organization_states os ON os.organization_id = o.id
     WHERE o.id = $1
     GROUP BY o.id`,
    [id],
  );
  return rows[0] ?? null;
}

export async function updateOrganizationAccess(id, {
  all_states,
  states,
  status,
  name,
  pocstars_company_id,
  pocstars_company_name,
  radio_seats,
  platform_radio_seats,
  modules,
}) {
  // Promotion is the only way out of 'discovered'. Without this an operator
  // could set the status here instead and take on another operator's company
  // without the owner's decision, the audit row, or the seats that make the
  // company usable - every guard bypassed by editing one dropdown.
  if (status !== undefined && status !== null && String(status) !== DISCOVERED_STATUS) {
    const current = await getOrganization(id);
    if (current && String(current.status) === DISCOVERED_STATUS) {
      throw new Error(
        `${current.name} was discovered on the radio network. Promote it rather than changing its status.`,
      );
    }
  }

  let selectedModules;
  if (modules !== undefined) {
    selectedModules = normalizeModules((Array.isArray(modules) ? modules : []).map((module) => String(module).toLowerCase()));
    if (!selectedModules.length) throw new Error("Select at least one module.");
  }

  const { rows } = await pool.query(
    `UPDATE organizations
        SET all_states = COALESCE($2, all_states),
            status = COALESCE($3, status),
            name = COALESCE($4, name),
            pocstars_company_id = CASE WHEN $5::boolean THEN $6 ELSE pocstars_company_id END,
            pocstars_company_name = CASE WHEN $7::boolean THEN $8 ELSE pocstars_company_name END,
            radio_seats = COALESCE($9, radio_seats),
            platform_radio_seats = COALESCE($10, platform_radio_seats),
            modules = COALESCE($11, modules),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      id,
      all_states === undefined ? null : Boolean(all_states),
      status || null,
      name || null,
      pocstars_company_id !== undefined,
      pocstars_company_id ? String(pocstars_company_id) : null,
      pocstars_company_name !== undefined,
      pocstars_company_name || null,
      // Seats were set once at creation and then unreachable, so a company that
      // outgrew its allowance had no path that did not go through the database.
      radio_seats === undefined ? null : Math.max(1, Number(radio_seats) || 1),
      platform_radio_seats === undefined ? null : Math.max(0, Number(platform_radio_seats) || 0),
      selectedModules || null,
    ],
  );
  if (!rows[0]) return null;
  if (states !== undefined) await setOrganizationStates(id, states);
  return getOrganization(id);
}

export function isDiscoveredOrganization(organization: any) {
  return String(organization?.status || "") === DISCOVERED_STATUS;
}

export async function getOrganizationByCompanyId(companyId: number | string) {
  const { rows } = await pool.query(
    "SELECT * FROM organizations WHERE pocstars_company_id = $1",
    [String(companyId)],
  );
  return rows[0] ?? null;
}

// Chokepoint one of three. No membership means no login, which forecloses the
// whole external-admin question until somebody has deliberately promoted the
// organization - and it does so in one place rather than in every route that
// can reach a user.
export async function assertOrganizationAcceptsUsers(organizationId: number) {
  const organization = await getOrganization(organizationId);
  if (organization && isDiscoveredOrganization(organization)) {
    throw new Error(
      `${organization.name} was discovered on the radio network and is not operated by EPAIL yet. `
      + "Promote it before adding users.",
    );
  }
}

// Taking responsibility for a discovered organization. This is the line between
// "a company we can see" and "a company we run": it is the moment its seat
// count stops being a record of what the vendor gave them and becomes an
// allocation we own, so the seat decision is made here rather than at import.
export async function promoteDiscoveredOrganization(id: number, {
  radio_seats,
  platform_radio_seats,
  actorUserId = null,
}: {
  radio_seats?: number;
  platform_radio_seats?: number;
  actorUserId?: number | null;
} = {}) {
  const organization = await getOrganization(id);
  if (!organization) return null;
  if (!isDiscoveredOrganization(organization)) {
    throw new Error(`${organization.name} is already operated by EPAIL.`);
  }

  const tenantSeats = radio_seats === undefined
    ? Math.max(1, Number(organization.radio_seats) || 1)
    : Math.max(1, Number(radio_seats) || 1);
  const platformSeats = platform_radio_seats === undefined
    ? 0
    : Math.max(0, Number(platform_radio_seats) || 0);

  const { rows } = await pool.query(
    `UPDATE organizations
        SET status = 'active', radio_seats = $2, platform_radio_seats = $3, updated_at = NOW()
      WHERE id = $1 AND status = $4
      RETURNING *`,
    [id, tenantSeats, platformSeats, DISCOVERED_STATUS],
  );
  if (!rows[0]) throw new Error("That organization was promoted by somebody else already.");

  await createAuditLog({
    organization_id: id,
    actor_user_id: actorUserId,
    action: "organization.promoted",
    target_type: "organization",
    target_id: String(id),
    metadata: {
      pocstars_company_id: organization.pocstars_company_id || null,
      seats_before: Number(organization.radio_seats) || null,
      radio_seats: tenantSeats,
      platform_radio_seats: platformSeats,
    },
  });
  return getOrganization(id);
}

// Everything a deletion would take with it, counted before anything is taken.
// Deleting a company is the one irreversible act on this page, so the console
// shows this first and the delete itself acts on exactly these rows.
export async function getOrganizationDeletionImpact(id) {
  const organization = await getOrganization(id);
  if (!organization) return null;
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM organization_memberships WHERE organization_id = $1) AS members,
       (SELECT COUNT(*)::int FROM devices WHERE organization_id = $1) AS radios,
       (SELECT COUNT(*)::int FROM channels WHERE organization_id = $1) AS channels,
       (SELECT COUNT(*)::int FROM organization_units WHERE organization_id = $1) AS units,
       (SELECT COUNT(*)::int FROM channels
         WHERE organization_id = $1 AND pocstars_group_id IS NOT NULL) AS claimed_groups,
       (SELECT COUNT(*)::int FROM geofences WHERE organization_id = $1) AS geofences,
       (SELECT COUNT(*)::int FROM operational_alerts WHERE organization_id = $1) AS alerts,
       (SELECT COUNT(*)::int FROM audit_logs WHERE organization_id = $1) AS audit_entries,
       (SELECT COUNT(*)::int FROM users u
         WHERE u.platform_role = 'none'
           AND EXISTS (SELECT 1 FROM organization_memberships m
                        WHERE m.user_id = u.id AND m.organization_id = $1)
           AND NOT EXISTS (SELECT 1 FROM organization_memberships m
                            WHERE m.user_id = u.id AND m.organization_id <> $1)) AS accounts_deleted`,
    [id],
  );
  const companyId = organization.pocstars_company_id ? Number(organization.pocstars_company_id) : null;
  return {
    organization,
    counts: rows[0],
    radio: {
      company_id: companyId,
      // The vendor install is shared with other operators and keeps recordings
      // against its own ids, so the radio-network company is never deleted from
      // here. Saying which one is left behind is the honest version.
      shared_with: companyId ? await organizationsSharingCompanyId(companyId, id) : [],
    },
  };
}

// Deleting the organization row is enough for most of its data: memberships,
// states, units, channels, geofences, alerts and audit entries all cascade, and
// its radios fall back to organization_id NULL - the unallocated pool, which is
// where a returned handset belongs. The vendor company is deliberately left
// alone; see getOrganizationDeletionImpact.
export async function deleteOrganization(id) {
  const impact = await getOrganizationDeletionImpact(id);
  if (!impact) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // An account with no memberships still authenticates - it just sees an
    // empty console - so accounts that existed only for this company would
    // otherwise survive it as working logins.
    await client.query(
      `DELETE FROM users u
        WHERE u.platform_role = 'none'
          AND EXISTS (SELECT 1 FROM organization_memberships m
                       WHERE m.user_id = u.id AND m.organization_id = $1)
          AND NOT EXISTS (SELECT 1 FROM organization_memberships m
                           WHERE m.user_id = u.id AND m.organization_id <> $1)`,
      [id],
    );
    const { rowCount } = await client.query("DELETE FROM organizations WHERE id = $1", [id]);
    if (!rowCount) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return impact;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function setOrganizationStates(organizationId, states = []) {
  await pool.query("DELETE FROM organization_states WHERE organization_id = $1", [organizationId]);
  const clean = [...new Set((states || []).map((state) => String(state).trim()).filter(Boolean))];
  for (const state of clean) {
    await pool.query(
      `INSERT INTO organization_states (organization_id, state)
       VALUES ($1,$2)
       ON CONFLICT DO NOTHING`,
      [organizationId, state],
    );
  }
}

export function assertCanJoinOrganization(user) {
  if (user && String(user.platform_role || "none") !== "none") {
    throw new Error("This email belongs to platform staff and cannot be added to an organization.");
  }
}

export async function addOrganizationUser({ organization_id, email, name, password, role = "viewer" }) {
  await assertOrganizationAcceptsUsers(organization_id);
  let user = await getUserByEmail(email);
  if (!user) {
    user = await createUser({ email, name, password, platform_role: "none" });
  } else {
    await prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization: true });
  }
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1,$2,$3)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [organization_id, user.id, role],
  );
  return getUserById(user.id);
}

export async function upsertOrganizationUser({
  organization_id,
  email,
  name,
  password,
  role = "viewer",
  unit_id = null,
  scope_level = "organization",
  allowCrossOrganization = false,
}) {
  await assertOrganizationAcceptsUsers(organization_id);
  let user = await getUserByEmail(email);
  let password_reset = false;
  if (!user) {
    if (!password) throw new Error("Enter a temporary password for new users.");
    user = await createUser({ email, name, password, platform_role: "none" });
  } else {
    ({ password_reset } = await prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization }));
  }
  const finalUnitId = unit_id ? Number(unit_id) : null;
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, unit_id, scope_level)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET
       role = EXCLUDED.role,
       unit_id = EXCLUDED.unit_id,
       scope_level = EXCLUDED.scope_level`,
    [organization_id, user.id, role, finalUnitId, scope_level || (finalUnitId ? "unit" : "organization")],
  );
  return { ...(await getUserById(user.id)), password_reset };
}

/** Changes a member's role and unit in place. Their account and password are untouched. */
export async function updateOrganizationMembership(organizationId, userId, { role, unit_id, scope_level }) {
  const { rowCount } = await pool.query(
    `UPDATE organization_memberships
        SET role = $3, unit_id = $4, scope_level = $5
      WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, userId, role, unit_id, scope_level],
  );
  return rowCount > 0;
}

export async function listOrganizationUsers(organizationId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.name, u.platform_role, u.status, u.created_at,
            m.role, m.unit_id, m.scope_level,
            ou.name AS unit_name, ou.type AS unit_type,
            ${USER_SECURITY_COLUMNS.replaceAll("users.id", "u.id").replace("phone_allowed", "u.phone_allowed")}
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN organization_units ou ON ou.id = m.unit_id
      WHERE m.organization_id = $1
      ORDER BY u.created_at DESC`,
    [organizationId],
  );
  return rows;
}

export async function removeOrganizationUser(organizationId, userId) {
  const { rowCount } = await pool.query(
    `DELETE FROM organization_memberships WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, userId],
  );
  return rowCount > 0;
}

export async function getOrganizationScope(organizationId) {
  const organization = await getOrganization(organizationId);
  if (!organization) return null;
  return {
    organizationId,
    allStates: Boolean(organization.all_states),
    allowedStates: organization.all_states ? [] : await getStatesForOrganization(organizationId),
  };
}

export async function listOrganizationUnits(organizationId) {
  const { rows } = await pool.query(
    `SELECT ou.*,
            parent.name AS parent_name,
            COUNT(DISTINCT child.id)::int AS child_count,
            COUNT(DISTINCT m.user_id)::int AS user_count,
            COUNT(DISTINCT d.device_id)::int AS device_count
       FROM organization_units ou
       LEFT JOIN organization_units parent ON parent.id = ou.parent_unit_id
       LEFT JOIN organization_units child ON child.parent_unit_id = ou.id
       LEFT JOIN organization_memberships m ON m.unit_id = ou.id
       LEFT JOIN devices d ON d.unit_id = ou.id
      WHERE ou.organization_id = $1
      GROUP BY ou.id, parent.name
      ORDER BY ou.created_at DESC`,
    [organizationId],
  );
  return rows;
}

export async function getOrganizationUnit(organizationId, unitId) {
  const { rows } = await pool.query(
    "SELECT * FROM organization_units WHERE organization_id = $1 AND id = $2",
    [organizationId, unitId],
  );
  return rows[0] ?? null;
}

export async function createOrganizationUnit({
  organization_id,
  parent_unit_id,
  name,
  type,
  state,
  lga,
  location,
  pocstars_group_id = null,
  pocstars_group_name = null,
}) {
  const { rows } = await pool.query(
    `INSERT INTO organization_units (
       organization_id, parent_unit_id, name, type, state, lga, location,
       pocstars_group_id, pocstars_group_name
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      organization_id,
      parent_unit_id || null,
      name,
      type || null,
      state || null,
      lga || null,
      location || null,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name || null,
    ],
  );
  return rows[0];
}

export async function updateOrganizationUnit(organizationId, unitId, {
  parent_unit_id,
  name,
  type,
  state,
  lga,
  location,
  pocstars_group_id = undefined,
  pocstars_group_name = undefined,
}) {
  const { rows } = await pool.query(
    `UPDATE organization_units
        SET parent_unit_id = $3,
            name = COALESCE($4, name),
            type = COALESCE($5, type),
            state = $6,
            lga = $7,
            location = $8,
            pocstars_group_id = CASE WHEN $9::boolean THEN $10 ELSE pocstars_group_id END,
            pocstars_group_name = CASE WHEN $11::boolean THEN $12 ELSE pocstars_group_name END,
            updated_at = NOW()
      WHERE organization_id = $1 AND id = $2
      RETURNING *`,
    [
      organizationId,
      unitId,
      parent_unit_id || null,
      name || null,
      type || null,
      state || null,
      lga || null,
      location || null,
      pocstars_group_id !== undefined,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name !== undefined,
      pocstars_group_name || null,
    ],
  );
  return rows[0] ?? null;
}

export async function deleteOrganizationUnit(organizationId, unitId) {
  const { rowCount } = await pool.query(
    "DELETE FROM organization_units WHERE organization_id = $1 AND id = $2",
    [organizationId, unitId],
  );
  return rowCount > 0;
}
