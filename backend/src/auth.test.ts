/**
 * Platform tier tests.
 *
 * These cover the boundary the rest of the codebase now leans on: ~15 call
 * sites ask isPlatformStaff whether to drop organization scoping, and every
 * platform route asks requirePlatform whether to run at all. A tier that ranks
 * wrong here is a cross-tenant read or an unauthorised write everywhere else.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const usersById = new Map<number, any>();

// Bun shares module mocks across test files. Preserve unrelated database
// functions and restore the original exports when this suite finishes.
const realDb = { ...await import("./db") };
mock.module("./db", () => ({
  ...realDb,
  getUserById: async (id: number) => usersById.get(Number(id)) ?? null,
  getMembershipsForUser: async () => [],
}));

afterAll(() => { mock.module("./db", () => realDb); });

const { env } = await import("./config");
const {
  signToken,
  verifyToken,
  SESSION_TTL_SECONDS,
  SESSION_MAX_SECONDS,
  platformRank,
  isPlatformStaff,
  isPlatformOperator,
  isPlatformOwner,
  normalizePlatformRole,
  requirePlatform,
  orgMemberChangeError,
  userScope,
} = await import("./auth");

function seedUser(id: number, platform_role: string, overrides: Record<string, unknown> = {}) {
  const user = { id, email: `${platform_role}@example.test`, platform_role, status: "active", ...overrides };
  usersById.set(id, user);
  return user;
}

/** Minimal stand-in for the Hono context the guards actually touch. */
function contextFor(token: string | null, method = "GET") {
  const stored: Record<string, unknown> = {};
  let status: number | null = null;
  let body: any = null;
  return {
    ctx: {
      req: {
        method,
        path: "/api/platform/staff",
        header: (name: string) =>
          name.toLowerCase() === "authorization" && token ? `Bearer ${token}` : undefined,
        query: () => undefined,
      },
      set: (key: string, value: unknown) => {
        stored[key] = value;
      },
      get: (key: string) => stored[key],
      json: (value: any, code?: number) => {
        body = value;
        status = code ?? 200;
        return { body, status };
      },
    } as any,
    result: () => ({ status, body, stored }),
  };
}

async function run(guard: any, user: any | null, method = "GET") {
  const token = user
    ? signToken({ sub: user.id, email: user.email, platform_role: user.platform_role })
    : "";
  const { ctx, result } = contextFor(token || null, method);
  let reachedHandler = false;
  await guard(ctx, async () => {
    reachedHandler = true;
  });
  return { reachedHandler, ...result() };
}

beforeEach(() => usersById.clear());

describe("platform ranks", () => {
  test("orders the tiers and treats anything unknown as no access", () => {
    expect(platformRank({ platform_role: "admin" })).toBe(3);
    expect(platformRank({ platform_role: "ops" })).toBe(2);
    expect(platformRank({ platform_role: "support" })).toBe(1);
    expect(platformRank({ platform_role: "none" })).toBe(0);
    // A tier this build does not know must fail closed, not open.
    expect(platformRank({ platform_role: "superuser" })).toBe(0);
    expect(platformRank(null)).toBe(0);
  });

  test("staff covers every tier, operator and owner do not", () => {
    const support = { platform_role: "support" };
    const ops = { platform_role: "ops" };
    const owner = { platform_role: "admin" };
    const tenant = { platform_role: "none" };

    expect([support, ops, owner].every(isPlatformStaff)).toBe(true);
    expect(isPlatformStaff(tenant)).toBe(false);

    expect(isPlatformOperator(support)).toBe(false);
    expect(isPlatformOperator(ops)).toBe(true);
    expect(isPlatformOperator(owner)).toBe(true);

    expect(isPlatformOwner(ops)).toBe(false);
    expect(isPlatformOwner(owner)).toBe(true);
  });

  test("only the three named tiers may be assigned", () => {
    expect(normalizePlatformRole("ops")).toBe("ops");
    expect(() => normalizePlatformRole("none")).toThrow(/not a platform role/);
    expect(() => normalizePlatformRole("owner")).toThrow(/not a platform role/);
    expect(() => normalizePlatformRole("")).toThrow(/not a platform role/);
  });
});

describe("requirePlatform", () => {
  test("admits the required tier and everything above it", async () => {
    const ops = seedUser(1, "ops");
    const owner = seedUser(2, "admin");

    expect((await run(requirePlatform("ops"), ops)).reachedHandler).toBe(true);
    expect((await run(requirePlatform("ops"), owner)).reachedHandler).toBe(true);
  });

  test("refuses a tier below the requirement", async () => {
    const support = seedUser(3, "support");
    const denied = await run(requirePlatform("ops"), support);
    expect(denied.reachedHandler).toBe(false);
    expect(denied.status).toBe(403);

    const ops = seedUser(4, "ops");
    const owners_only = await run(requirePlatform("admin"), ops);
    expect(owners_only.reachedHandler).toBe(false);
    expect(owners_only.status).toBe(403);
  });

  test("refuses a tenant user and an anonymous request", async () => {
    const tenant = seedUser(5, "none");
    const asTenant = await run(requirePlatform("support"), tenant);
    expect(asTenant.reachedHandler).toBe(false);
    expect(asTenant.status).toBe(403);

    const anonymous = await run(requirePlatform("support"), null);
    expect(anonymous.reachedHandler).toBe(false);
    expect(anonymous.status).toBe(401);
  });

  test("holds a staff account on its temporary password", async () => {
    const fresh = seedUser(6, "admin", { must_change_password: true });
    const held = await run(requirePlatform("admin"), fresh);
    expect(held.reachedHandler).toBe(false);
    expect(held.status).toBe(403);
    expect(held.body.must_change_password).toBe(true);
  });

  test("refuses a disabled account whose token is still valid", async () => {
    const suspended = seedUser(7, "admin", { status: "disabled" });
    const refused = await run(requirePlatform("support"), suspended);
    expect(refused.reachedHandler).toBe(false);
    expect(refused.status).toBe(401);
  });

  test("reads the tier from the database, not from the token", async () => {
    // A token minted while somebody was an owner must not keep owner powers
    // after they are demoted - the guard re-reads the row every request.
    const demoted = seedUser(8, "admin");
    const token = signToken({ sub: 8, email: demoted.email, platform_role: "admin" });
    usersById.set(8, { ...demoted, platform_role: "support" });

    const { ctx } = contextFor(token);
    let reached = false;
    await requirePlatform("admin")(ctx, async () => {
      reached = true;
    });
    expect(reached).toBe(false);
  });

  test("refuses a malformed or tampered token instead of crashing", async () => {
    // A signature of the wrong length used to throw inside the comparison and
    // surface as a 500. Each of these must be a plain 401.
    const owner = seedUser(9, "admin");
    const good = signToken({ sub: 9, email: owner.email, platform_role: "admin" });
    const [header, body, signature] = good.split(".");
    const forgedBody = Buffer.from(JSON.stringify({ sub: 9, platform_role: "admin", exp: 9999999999 })).toString("base64url");
    for (const token of [`${header}.${body}.short`, `${header}.${forgedBody}.${signature}`, "a.b.c", `${header}.!!!.${signature}`]) {
      const { ctx, result } = contextFor(token);
      let reached = false;
      await requirePlatform("support")(ctx, async () => {
        reached = true;
      });
      expect(reached).toBe(false);
      expect(result().status).toBe(401);
    }
  });
});

describe("session keys and length", () => {
  const now = () => Math.floor(Date.now() / 1000);

  test("a sign-in lasts 12 hours", () => {
    const payload = verifyToken(signToken({ sub: 1, email: "a@example.test", platform_role: "none" }))!;
    expect(payload.exp - payload.iat!).toBe(SESSION_TTL_SECONDS);
    expect(SESSION_TTL_SECONDS).toBe(12 * 60 * 60);
  });

  test("renewing never stretches a session past 7 days from sign-in", () => {
    const signedIn = now() - SESSION_MAX_SECONDS + 60;
    const renewed = verifyToken(signToken({ sub: 1, email: "a@example.test", platform_role: "none", auth_time: signedIn }))!;
    expect(renewed.auth_time).toBe(signedIn);
    expect(renewed.exp).toBe(signedIn + SESSION_MAX_SECONDS);
    const tooOld = signToken({ sub: 1, email: "a@example.test", platform_role: "none", auth_time: now() - SESSION_MAX_SECONDS - 1 });
    expect(verifyToken(tooOld)).toBeNull();
  });

  test("after a key change, old sign-ins still work and unknown keys do not", () => {
    const original = { current: env.AUTH_JWT_SECRET, previous: env.AUTH_JWT_SECRET_PREVIOUS };
    try {
      const oldToken = signToken({ sub: 1, email: "a@example.test", platform_role: "none" });
      env.AUTH_JWT_SECRET = "a-brand-new-key-that-is-long-enough-000";
      env.AUTH_JWT_SECRET_PREVIOUS = "";
      expect(verifyToken(oldToken)).toBeNull();
      env.AUTH_JWT_SECRET_PREVIOUS = original.current;
      expect(verifyToken(oldToken)?.sub).toBe(1);
      const newToken = signToken({ sub: 2, email: "b@example.test", platform_role: "none" });
      env.AUTH_JWT_SECRET_PREVIOUS = "";
      expect(verifyToken(newToken)?.sub).toBe(2);
    } finally {
      env.AUTH_JWT_SECRET = original.current;
      env.AUTH_JWT_SECRET_PREVIOUS = original.previous;
    }
  });
});

describe("orgMemberChangeError", () => {
  const owner = { role: "org_owner", unit_id: null, scope_level: "organization" };
  const orgAdmin = { role: "org_admin", unit_id: null, scope_level: "organization" };
  const unitAdmin = { role: "unit_admin", unit_id: 7, scope_level: "unit" };
  const check = (actor: any, rest: Record<string, unknown>) => orgMemberChangeError({ actor, actorUserId: 1, ...rest });

  test("a unit admin cannot promote themselves to owner", () => {
    expect(check(unitAdmin, { targetUserId: 1, target: unitAdmin, next: { role: "org_owner", unit_id: 7 } })).not.toBeNull();
  });

  test("a unit admin cannot hand out a role at or above their own", () => {
    expect(check(unitAdmin, { next: { role: "unit_admin", unit_id: 7 } })).not.toBeNull();
    expect(check(unitAdmin, { next: { role: "org_admin", unit_id: 7 } })).not.toBeNull();
    expect(check(unitAdmin, { next: { role: "operator", unit_id: 7 } })).toBeNull();
  });

  test("a unit admin stays inside their unit", () => {
    expect(check(unitAdmin, { next: { role: "viewer", unit_id: 8 } })).not.toBeNull();
    expect(check(unitAdmin, { targetUserId: 5, target: { role: "viewer", unit_id: 8 } })).not.toBeNull();
  });

  test("nobody can remove or change the owner unless they are an owner", () => {
    expect(check(orgAdmin, { targetUserId: 5, target: owner })).not.toBeNull();
    expect(check(unitAdmin, { targetUserId: 5, target: { role: "org_owner", unit_id: 7 } })).not.toBeNull();
  });

  test("an org admin manages roles below theirs", () => {
    expect(check(orgAdmin, { next: { role: "org_admin", unit_id: null } })).not.toBeNull();
    expect(check(orgAdmin, { next: { role: "unit_admin", unit_id: 3 } })).toBeNull();
    expect(check(orgAdmin, { targetUserId: 5, target: { role: "operator", unit_id: 3 } })).toBeNull();
  });

  test("an owner can appoint another owner but not change themselves", () => {
    expect(check(owner, { next: { role: "org_owner", unit_id: null } })).toBeNull();
    expect(check(owner, { targetUserId: 1, target: owner, next: { role: "viewer", unit_id: null } })).not.toBeNull();
  });
});

// userScope is the filter every list of radios, drones, alarms and fences is
// read through. A wrong field here shows one company another's data, or shows
// members stock their managers haven't handed out yet.
describe("userScope", () => {
  const member = (role: string, extra: Record<string, unknown> = {}) => ({
    platform_role: "none",
    active_membership: { organization_id: 7, unit_id: 3, scope_level: "organization", role, modules: ["radio"], ...extra },
  });

  test("platform staff see everything", () => {
    expect(userScope({ platform_role: "support" })).toEqual({});
  });

  test("no user or no membership matches nothing", () => {
    expect(userScope(null)).toEqual({ organizationId: -1 });
    expect(userScope({ platform_role: "none", memberships: [] })).toEqual({ organizationId: -1 });
  });

  test("org managers see the whole org, unplaced stock included", () => {
    expect(userScope(member("org_admin"))).toEqual({ organizationId: 7, unitId: null, assignedOnly: false, modules: ["radio"] });
  });

  test("other org-level members see only what is placed in a unit", () => {
    for (const role of ["operator", "viewer", "unit_admin"]) {
      expect(userScope(member(role))).toMatchObject({ organizationId: 7, unitId: null, assignedOnly: true });
    }
  });

  test("unit-scoped members are held to their unit", () => {
    expect(userScope(member("operator", { scope_level: "unit" }))).toMatchObject({ organizationId: 7, unitId: 3 });
  });
});
