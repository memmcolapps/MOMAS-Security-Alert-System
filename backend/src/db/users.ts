// Users and platform staff: accounts, passwords and memberships.
import { env } from "../config";
import { pool } from "./pool";
import { assertCanJoinOrganization } from "./organizations";

export async function bootstrapPlatformAdmin() {
  if (!env.EPAIL_ADMIN_EMAIL || !env.EPAIL_ADMIN_PASSWORD) return;
  const existing = await getUserByEmail(env.EPAIL_ADMIN_EMAIL);
  if (existing) return;
  const password_hash = await (Bun as any).password.hash(env.EPAIL_ADMIN_PASSWORD, {
    algorithm: "bcrypt",
    cost: 10,
  });
  await pool.query(
    `INSERT INTO users (email, name, password_hash, platform_role)
     VALUES ($1, $2, $3, 'admin')`,
    [env.EPAIL_ADMIN_EMAIL.toLowerCase(), "EPAIL Admin", password_hash],
  );
  console.log(`[DB] Bootstrapped EPAIL admin user ${env.EPAIL_ADMIN_EMAIL}`);
}

export async function getUserByEmail(email) {
  const { rows } = await pool.query("SELECT * FROM users WHERE lower(email) = lower($1)", [email]);
  return rows[0] ?? null;
}

export async function getUserById(id) {
  const { rows } = await pool.query(
    `SELECT id, email, name, platform_role, must_change_password, status, created_at, sessions_valid_after,
            phone_allowed, app_pin_hash IS NOT NULL AS has_app_pin, duress_password_hash IS NOT NULL AS has_panic_password,
            duress_pin_hash IS NOT NULL AS has_panic_pin
       FROM users WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function getMembershipsForUser(userId) {
  const { rows } = await pool.query(
    `SELECT m.organization_id, m.role, m.unit_id, m.scope_level,
            o.name, o.slug, o.status, o.all_states, o.modules,
            u.name AS unit_name, u.type AS unit_type, u.state AS unit_state,
            COUNT(os.state)::int AS state_count
       FROM organization_memberships m
       JOIN organizations o ON o.id = m.organization_id
       LEFT JOIN organization_units u ON u.id = m.unit_id
       LEFT JOIN organization_states os ON os.organization_id = o.id
      WHERE m.user_id = $1
      GROUP BY m.organization_id, m.role, m.unit_id, m.scope_level, o.name, o.slug, o.status, o.all_states, o.modules, u.name, u.type, u.state
      ORDER BY o.name`,
    [userId],
  );
  return rows;
}

export async function getMembership(organizationId, userId) {
  const { rows } = await pool.query(
    `SELECT m.*, u.name AS unit_name, u.type AS unit_type, u.state AS unit_state
       FROM organization_memberships m
       LEFT JOIN organization_units u ON u.id = m.unit_id
      WHERE m.organization_id = $1 AND m.user_id = $2`,
    [organizationId, userId],
  );
  return rows[0] ?? null;
}

// Every account created through a console starts on a temporary password. This
// used to exempt platform admins, which was harmless while the only admin came
// from the VPS bootstrap and never passed through here - an invited admin would
// otherwise keep the password whoever invited them had typed.
export async function createUser({ email, name, password, platform_role = "none", must_change_password = true }) {
  if (String(password || "").length < 8) {
    throw new Error("Enter a temporary password of at least 8 characters.");
  }
  const password_hash = await (Bun as any).password.hash(password, {
    algorithm: "bcrypt",
    cost: 10,
  });
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, password_hash, platform_role, must_change_password)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, email, name, platform_role, must_change_password, status, created_at`,
    [email.toLowerCase(), name || null, password_hash, platform_role, Boolean(must_change_password)],
  );
  return rows[0];
}

export async function updateUserPassword(userId, password) {
  const password_hash = await (Bun as any).password.hash(password, {
    algorithm: "bcrypt",
    cost: 10,
  });
  const { rows } = await pool.query(
    `UPDATE users
        SET password_hash = $2,
            must_change_password = false,
            sessions_valid_after = NOW(),
            updated_at = NOW()
      WHERE id = $1
      RETURNING id, email, name, platform_role, must_change_password, status, created_at`,
    [userId, password_hash],
  );
  return rows[0] ?? null;
}

// Staff are users with a platform_role above 'none'. They hold no organization
// membership: the tenancy line runs between the two, and getMembershipsForUser
// is what every scope check reads.

// Signed-in devices and devices waiting for approval, shown beside each person
// so an admin can see at a glance whose phone to sign out or approve.
export const USER_SECURITY_COLUMNS = `
  phone_allowed,
  (SELECT COUNT(*)::int FROM user_sessions s WHERE s.user_id = users.id AND s.ended_at IS NULL) AS open_sessions,
  (SELECT COUNT(*)::int FROM user_devices d WHERE d.user_id = users.id AND d.status = 'pending') AS pending_devices`;

export const PLATFORM_STAFF_COLUMNS =
  `id, email, name, platform_role, must_change_password, status, created_at, updated_at, ${USER_SECURITY_COLUMNS}`;

export async function listPlatformStaff() {
  const { rows } = await pool.query(
    `SELECT ${PLATFORM_STAFF_COLUMNS}
       FROM users
      WHERE platform_role <> 'none'
      ORDER BY CASE platform_role WHEN 'admin' THEN 0 WHEN 'ops' THEN 1 ELSE 2 END,
               lower(coalesce(name, email))`,
  );
  return rows;
}

export async function countPlatformOwners(excludeUserId = null) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count
       FROM users
      WHERE platform_role = 'admin' AND status = 'active' AND ($1::int IS NULL OR id <> $1)`,
    [excludeUserId],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Invite somebody onto the platform side.
 *
 * An address that already belongs to a tenant user is refused rather than
 * promoted: their memberships would survive the change and leave an account
 * that is both platform staff and a member of one organization, which every
 * scope check in the codebase reads as "sees everything" and every org console
 * reads as "one of ours". A previously removed staffer has no memberships left,
 * so re-inviting them is allowed and simply restores the role.
 */
export async function createPlatformStaff({ email, name, password, platform_role }) {
  const existing = await getUserByEmail(email);
  if (existing) {
    const memberships = await getMembershipsForUser(existing.id);
    if (memberships.length) {
      throw new Error(
        "That email already belongs to an organization user. Remove them from their organization first.",
      );
    }
    const { rows } = await pool.query(
      `UPDATE users SET platform_role = $2, updated_at = NOW() WHERE id = $1
       RETURNING ${PLATFORM_STAFF_COLUMNS}`,
      [existing.id, platform_role],
    );
    return rows[0];
  }
  if (!password) throw new Error("Enter a temporary password for the new platform user.");
  const user = await createUser({ email, name, password, platform_role, must_change_password: true });
  return user;
}

export async function updatePlatformStaffRole(userId, platform_role) {
  const { rows } = await pool.query(
    `UPDATE users SET platform_role = $2, updated_at = NOW()
      WHERE id = $1 AND platform_role <> 'none'
      RETURNING ${PLATFORM_STAFF_COLUMNS}`,
    [userId, platform_role],
  );
  return rows[0] ?? null;
}

export async function deletePlatformStaff(userId) {
  const { rows } = await pool.query(
    `DELETE FROM users WHERE id = $1 AND platform_role <> 'none'
     RETURNING ${PLATFORM_STAFF_COLUMNS}`,
    [userId],
  );
  return rows[0] ?? null;
}

/**
 * Puts an account back on a temporary password: the person must choose a new
 * one at their next sign-in, and every device still signed in is signed out.
 */
export async function restartTemporaryPassword(userId: number, password: string, name?: string | null) {
  if (String(password || "").length < 8) {
    throw new Error("Enter a temporary password of at least 8 characters.");
  }
  const password_hash = await (Bun as any).password.hash(password, { algorithm: "bcrypt", cost: 10 });
  await Promise.all([
    pool.query(
      `UPDATE users
          SET password_hash = $2,
              must_change_password = true,
              sessions_valid_after = NOW(),
              name = COALESCE(NULLIF($3, ''), name),
              updated_at = NOW()
        WHERE id = $1`,
      [userId, password_hash, name ?? null],
    ),
    pool.query(
      `UPDATE user_sessions SET ended_at = NOW(), end_reason = 'added back with a temporary password'
        WHERE user_id = $1 AND ended_at IS NULL`,
      [userId],
    ),
  ]);
}

/**
 * An account that already exists. Removing someone from their organization
 * keeps the account (and the password they chose), so adding them back used to
 * ignore the temporary password typed in the form and leave whoever added them
 * not knowing the password. An account with no organization left is treated
 * like a new one: it needs a temporary password and starts that flow again.
 * Someone still in an organization keeps their password; changing their role
 * must not lock them out.
 */
export async function prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization }) {
  assertCanJoinOrganization(user);
  const memberships = await getMembershipsForUser(user.id);
  // An organization admin must not be able to attach somebody else's account
  // to their tenant by guessing an email. Only a platform admin may place a
  // user who already belongs to another organization.
  if (
    !allowCrossOrganization &&
    memberships.some((membership: any) => Number(membership.organization_id) !== Number(organization_id))
  ) {
    throw new Error("That email already belongs to another organization.");
  }
  if (memberships.length) return { password_reset: false };
  if (!password) {
    throw new Error("This person was removed earlier. Enter a temporary password so they can sign back in.");
  }
  await restartTemporaryPassword(user.id, password, name);
  return { password_reset: true };
}
