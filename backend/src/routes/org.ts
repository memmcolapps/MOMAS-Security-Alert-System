import { Hono } from "hono";
import {
  canManageOrganization,
  canManageUnit,
  isPlatformStaff,
  managesOnlyOneUnit,
  normalizeOrgRole,
  orgMemberChangeError,
  primaryOrganization,
  requireOrgManager,
} from "../auth";
import * as db from "../db";
import { provisionOnNetwork } from "../pocstars/live-gateway";
import { setPhoneAllowed } from "../security/credentials";
import { raisePersonAlarm } from "../security/person-alarms";
import { getOrgPolicy, getPlatformPolicy, mergePolicies, setOrgPolicy } from "../security/policy";
import { endOtherSessions, endSession, listDevices, listPendingDevices, listSessions, setDeviceStatus } from "../security/sessions";

const router = new Hono();

router.use("*", requireOrgManager);

function jsonError(error: unknown) {
  return { error: error instanceof Error ? error.message : String(error) };
}

function clientError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("platform admin") ||
    message.includes("temporary password") ||
    message.includes("already belongs to") ||
    message.includes("duplicate key") ||
    message.includes("is not a role")
  ) {
    return { status: 400 as const, body: { error: message.includes("duplicate key") ? "A record with these details already exists." : message } };
  }
  return { status: 500 as const, body: { error: message } };
}

function organizationIdFor(c: any) {
  const user = c.get("user");
  if (isPlatformStaff(user)) return Number(c.req.query("organization_id") || 0);
  return primaryOrganization(user)?.organization_id;
}

function actor(c: any) {
  return c.get("user")?.id || null;
}

// Platform staff acting inside an organization console. Support never reaches
// the write paths that consult this - requireOrgManager refuses its non-GET
// requests before the handler runs.
function isPlatformAdmin(c: any) {
  return isPlatformStaff(c.get("user"));
}

function membership(c: any) {
  return c.get("membership");
}

// The member's current place in this organization, or null if they have none.
async function currentMembership(organizationId: number, email: string) {
  const user = await db.getUserByEmail(email);
  if (!user) return null;
  const row = (await db.getMembershipsForUser(user.id)).find(
    (entry: any) => Number(entry.organization_id) === Number(organizationId),
  );
  return row ? { ...row, user_id: user.id } : null;
}

// A unit id sent by the browser must name a unit of this organization, or
// a record could be tied to another tenant's unit.
async function unitOutsideOrganization(organizationId: number, unitId: unknown) {
  if (unitId === null || unitId === undefined || unitId === "") return false;
  return !(await db.getOrganizationUnit(organizationId, Number(unitId)));
}
const UNIT_NOT_FOUND = { error: "That unit could not be found in this organization." };

function unitScoped(c: any) {
  const current = membership(c);
  return !isPlatformAdmin(c) && current?.scope_level === "unit" && current?.unit_id ? Number(current.unit_id) : null;
}

router.get("/", async (c) => {
  const organizationId = organizationIdFor(c);
  if (!organizationId) return c.json({ error: "Select an organization before opening the admin console." }, 400);
  const scopedUnitId = unitScoped(c);
  const [organization, allUsers, allUnits, devices, audit] = await Promise.all([
    db.getOrganization(organizationId),
    db.listOrganizationUsers(organizationId),
    db.listOrganizationUnits(organizationId),
    db.listDevices({ organizationId, unitId: scopedUnitId }),
    db.listAuditLogs(organizationId, 100),
  ]);
  if (!organization) return c.json({ error: "The selected organization could not be found." }, 404);
  const users = scopedUnitId ? allUsers.filter((user) => Number(user.unit_id) === scopedUnitId) : allUsers;
  const units = scopedUnitId ? allUnits.filter((unit) => Number(unit.id) === scopedUnitId || Number(unit.parent_unit_id) === scopedUnitId) : allUnits;
  return c.json({ organization, users, units, devices, audit });
});

router.get("/users", async (c) => {
  const organizationId = organizationIdFor(c);
  const users = await db.listOrganizationUsers(organizationId);
  const scopedUnitId = unitScoped(c);
  return c.json({ users: scopedUnitId ? users.filter((user) => Number(user.unit_id) === scopedUnitId) : users });
});

router.post("/users", async (c) => {
  const organizationId = organizationIdFor(c);
  const body = await c.req.json().catch(() => ({}));
  if (!body.email) return c.json({ error: "Enter the user's email address." }, 400);
  if (!canManageUnit(membership(c), body.unit_id ? Number(body.unit_id) : null) && !isPlatformAdmin(c)) {
    return c.json({ error: "You can only add users to units you are allowed to manage." }, 403);
  }
  if (await unitOutsideOrganization(organizationId, body.unit_id)) return c.json(UNIT_NOT_FOUND, 400);
  try {
    const role = normalizeOrgRole(body.role, "viewer");
    const unitId = body.unit_id ? Number(body.unit_id) : null;
    // A manager of one unit can only place people in that unit.
    const scopeLevel = !isPlatformAdmin(c) && managesOnlyOneUnit(membership(c))
      ? "unit"
      : body.scope_level || (unitId ? "unit" : "organization");
    if (!isPlatformAdmin(c)) {
      const existing = await currentMembership(organizationId, String(body.email));
      const refusal = orgMemberChangeError({
        actor: membership(c),
        actorUserId: actor(c),
        targetUserId: existing?.user_id ?? null,
        target: existing,
        next: { role, unit_id: unitId },
      });
      if (refusal) return c.json({ error: refusal }, 403);
    }
    const user = await db.upsertOrganizationUser({
      organization_id: organizationId,
      email: body.email,
      name: body.name,
      password: body.password,
      role,
      unit_id: unitId,
      scope_level: scopeLevel,
      allowCrossOrganization: isPlatformAdmin(c),
    });
    await db.createAuditLog({
      organization_id: organizationId,
      actor_user_id: actor(c),
      action: "user.upsert",
      target_type: "user",
      target_id: user.id,
      metadata: { email: body.email, role, unit_id: body.unit_id || null, password_reset: user.password_reset },
    });
    return c.json({ user }, 201);
  } catch (error) {
    const next = clientError(error);
    return c.json(next.body, next.status);
  }
});

// Change a member's role or unit without removing them, so their account,
// password and signed-in devices stay as they are.
router.put("/users/:user_id", async (c) => {
  const organizationId = organizationIdFor(c);
  const userId = Number(c.req.param("user_id"));
  if (!Number.isInteger(userId)) return c.json({ error: "Invalid person." }, 400);
  const body = await c.req.json().catch(() => ({}));
  const existing = (await db.getMembershipsForUser(userId)).find(
    (row: any) => Number(row.organization_id) === Number(organizationId),
  );
  if (!existing) return c.json({ error: "That user is not a member of this organization." }, 404);

  let role: string;
  try {
    role = normalizeOrgRole(body.role, existing.role);
  } catch (error) {
    return c.json(jsonError(error), 400);
  }
  const unitId = body.unit_id === undefined ? existing.unit_id ?? null : body.unit_id ? Number(body.unit_id) : null;
  if (await unitOutsideOrganization(organizationId, unitId)) return c.json(UNIT_NOT_FOUND, 400);
  const wanted = body.scope_level ?? existing.scope_level;
  const scopeLevel = !unitId
    ? "organization"
    : !isPlatformAdmin(c) && managesOnlyOneUnit(membership(c))
      ? "unit"
      : wanted === "organization" ? "organization" : "unit";

  if (!isPlatformAdmin(c)) {
    const refusal = orgMemberChangeError({
      actor: membership(c),
      actorUserId: actor(c),
      targetUserId: userId,
      target: existing,
      next: { role, unit_id: unitId },
    });
    if (refusal) return c.json({ error: refusal }, 403);
  }

  const updated = await db.updateOrganizationMembership(organizationId, userId, {
    role,
    unit_id: unitId,
    scope_level: scopeLevel,
  });
  if (!updated) return c.json({ error: "That user is not a member of this organization." }, 404);
  await db.createAuditLog({
    organization_id: organizationId,
    actor_user_id: actor(c),
    action: "user.role_change",
    target_type: "user",
    target_id: userId,
    metadata: {
      from: { role: existing.role, unit_id: existing.unit_id ?? null, scope_level: existing.scope_level },
      to: { role, unit_id: unitId, scope_level: scopeLevel },
    },
  });
  return c.json({ ok: true, role, unit_id: unitId, scope_level: scopeLevel });
});

router.delete("/users/:user_id", async (c) => {
  const organizationId = organizationIdFor(c);
  const userId = Number(c.req.param("user_id"));
  if (!isPlatformAdmin(c)) {
    const existing = (await db.getMembershipsForUser(userId)).find(
      (row: any) => Number(row.organization_id) === Number(organizationId),
    );
    if (!existing) return c.json({ error: "That user is not a member of this organization." }, 404);
    const refusal = orgMemberChangeError({ actor: membership(c), actorUserId: actor(c), targetUserId: userId, target: existing });
    if (refusal) return c.json({ error: refusal }, 403);
  }
  const removed = await db.removeOrganizationUser(organizationId, userId);
  if (!removed) return c.json({ error: "That user is not a member of this organization." }, 404);
  await db.createAuditLog({
    organization_id: organizationId,
    actor_user_id: actor(c),
    action: "user.remove",
    target_type: "user",
    target_id: userId,
  });
  return c.json({ ok: true });
});

// Channels are arranged by the organization itself. Every handler re-checks
// that the channel belongs to the caller's organization, so a tenant can never
// touch another tenant's channel even by guessing an id.
// Resolve (and cache) the organization's vendor company id. Without it we
// cannot create anything on the radio network for that tenant.
async function companyIdFor(organizationId: number) {
  const cached = await db.getOrganizationCompanyId(organizationId);
  if (cached) return cached;
  const groupId = await db.anyClaimedGroupId(organizationId);
  if (!groupId) return null;
  const resolved = await provisionOnNetwork("provision.company.forGroup", { groupId });
  const companyId = Number(resolved?.companyId || 0);
  if (!companyId) return null;
  // Refuse to provision into a vendor company another tenant already owns:
  // seats are shared per company, so that tenant's dispatchers would see
  // everything created here.
  const shared = await db.organizationsSharingCompanyId(companyId, organizationId);
  if (shared.length) {
    throw new Error(
      `This organization shares a radio-network company with ${shared[0].name}. `
      + "A platform admin must give it its own company before channels can be created.",
    );
  }
  await db.setOrganizationCompanyId(organizationId, companyId);
  return companyId;
}

// Membership only means anything once it exists on the radio network: without
// this the radio would appear on the channel in MOMAS and hear nothing.
async function mirrorMembership(c: any, channelId: number, deviceId: string, member: boolean) {
  const channel = await db.getChannel(channelId);
  if (!channel?.pocstars_group_id) return;
  const radioUid = Number(deviceId);
  if (!Number.isSafeInteger(radioUid) || radioUid <= 0) return;
  const companyId = await companyIdFor(Number(channel.organization_id));
  if (!companyId) return;
  await provisionOnNetwork("provision.radio.channel", {
    companyId,
    groupId: Number(channel.pocstars_group_id),
    radioUid,
    member,
  });
}

async function ownedChannel(c: any, channelId: number) {
  const organizationId = organizationIdFor(c);
  const channel = await db.getChannel(channelId);
  if (!channel || Number(channel.organization_id) !== Number(organizationId)) return null;
  return channel;
}

router.get("/channels", async (c) => {
  const organizationId = organizationIdFor(c);
  if (!organizationId) return c.json({ channels: [] });
  const channels = await db.listChannels(organizationId);
  const scopedUnitId = unitScoped(c);
  return c.json({
    channels: scopedUnitId
      ? channels.filter((channel: any) => !channel.unit_id || Number(channel.unit_id) === scopedUnitId)
      : channels,
  });
});

router.post("/channels", async (c) => {
  const organizationId = organizationIdFor(c);
  const body = await c.req.json().catch(() => ({}));
  if (!body.name?.trim()) return c.json({ error: "Enter a channel name." }, 400);
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can create channels." }, 403);
  }
  try {
    const channel = await db.createChannel({
      organization_id: organizationId,
      name: String(body.name).trim(),
      unit_id: body.unit_id ? Number(body.unit_id) : null,
    });
    // Create the matching talk group on the radio network. The channel stays
    // 'pending' if this fails, so it is visibly not live rather than silently
    // broken, and the operator can retry.
    const companyId = await companyIdFor(organizationId);
    if (!companyId) {
      // Nothing to create the group against. Say so rather than leaving a
      // channel that is silently pending with no explanation.
      return c.json({
        channel,
        warning: "This organization has no company on the radio network yet, so the channel is not live. A platform admin must set it up.",
      }, 201);
    }
    {
      try {
        const created = await provisionOnNetwork("provision.channel.create", {
          companyId,
          name: channel.name,
          // tk4849 stays out of new channels while its watcher is off.
          includePresenceSeat: await db.presenceWatcherEnabled(organizationId),
        });
        const groupId = Number(created?.groupId || 0);
        if (groupId) Object.assign(channel, await db.markChannelProvisioned(channel.id, groupId));
      } catch (error) {
        return c.json({
          channel,
          warning: error instanceof Error ? error.message : "The channel is not live on the radio network yet.",
        }, 201);
      }
    }
    await db.createAuditLog({
      organization_id: organizationId,
      actor_user_id: actor(c),
      action: "channel.create",
      target_type: "channel",
      target_id: channel.id,
      metadata: { name: channel.name },
    });
    return c.json({ channel }, 201);
  } catch (error) {
    const next = clientError(error);
    return c.json(next.body, next.status);
  }
});

router.put("/channels/:channel_id", async (c) => {
  const channelId = Number(c.req.param("channel_id"));
  const body = await c.req.json().catch(() => ({}));
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can change channels." }, 403);
  }
  if (!(await ownedChannel(c, channelId))) {
    return c.json({ error: "That channel could not be found." }, 404);
  }
  const existing = await db.getChannel(channelId);
  // A channel's identity is its vendor group id, not its name - renaming only
  // changes the label, and the group survives it. But the radio network owns
  // that label: the inventory sync copies the vendor's name back onto the
  // channel every cycle. So a rename that fails there has to fail here too.
  // Swallowing it wrote a local name that reverted itself minutes later, with
  // nothing shown to the person who typed it.
  let renamed: string | null = null;
  if (body.name?.trim() && body.name.trim() !== existing?.name) {
    if (existing?.pocstars_group_id) {
      const companyId = await companyIdFor(organizationIdFor(c));
      if (companyId) {
        try {
          await provisionOnNetwork("provision.channel.rename", {
            companyId, groupId: Number(existing.pocstars_group_id), name: body.name.trim(),
          });
        } catch (error) {
          return c.json({
            error: error instanceof Error
              ? `The channel could not be renamed on the radio network: ${error.message}`
              : "The channel could not be renamed on the radio network.",
          }, 502);
        }
      }
    }
    renamed = body.name.trim();
  }
  const channel = await db.updateChannel(channelId, {
    name: renamed,
    unit_id: body.unit_id === undefined ? undefined : (body.unit_id ? Number(body.unit_id) : null),
    active: body.active === undefined ? null : Boolean(body.active),
  });
  await db.createAuditLog({
    organization_id: organizationIdFor(c),
    actor_user_id: actor(c),
    action: "channel.update",
    target_type: "channel",
    target_id: channelId,
    metadata: { name: channel?.name },
  });
  return c.json({ channel });
});

router.delete("/channels/:channel_id", async (c) => {
  const channelId = Number(c.req.param("channel_id"));
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can delete channels." }, 403);
  }
  const channel = await ownedChannel(c, channelId);
  if (!channel) return c.json({ error: "That channel could not be found." }, 404);
  // A channel that exists on the radio network is still carrying real group
  // audio; retire it in MOMAS rather than silently dropping the vendor group.
  if (channel.pocstars_group_id) {
    await db.updateChannel(channelId, { active: false });
    return c.json({ ok: true, retired: true });
  }
  await db.deleteChannel(channelId);
  await db.createAuditLog({
    organization_id: organizationIdFor(c),
    actor_user_id: actor(c),
    action: "channel.delete",
    target_type: "channel",
    target_id: channelId,
    metadata: { name: channel.name },
  });
  return c.json({ ok: true });
});

router.get("/channels/:channel_id/devices", async (c) => {
  const channelId = Number(c.req.param("channel_id"));
  if (!(await ownedChannel(c, channelId))) {
    return c.json({ error: "That channel could not be found." }, 404);
  }
  return c.json({ devices: await db.listChannelDevices(channelId) });
});

router.post("/channels/:channel_id/devices/:device_id", async (c) => {
  const channelId = Number(c.req.param("channel_id"));
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can change channel members." }, 403);
  }
  if (!(await ownedChannel(c, channelId))) {
    return c.json({ error: "That channel could not be found." }, 404);
  }
  try {
    const deviceId = c.req.param("device_id");
    await db.setChannelDevice(channelId, deviceId, true);
    await mirrorMembership(c, channelId, deviceId, true);
    return c.json({ ok: true });
  } catch (error) {
    return c.json(jsonError(error), 400);
  }
});

router.delete("/channels/:channel_id/devices/:device_id", async (c) => {
  const channelId = Number(c.req.param("channel_id"));
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can change channel members." }, 403);
  }
  if (!(await ownedChannel(c, channelId))) {
    return c.json({ error: "That channel could not be found." }, 404);
  }
  try {
    const deviceId = c.req.param("device_id");
    await db.setChannelDevice(channelId, deviceId, false);
    await mirrorMembership(c, channelId, deviceId, false);
    return c.json({ ok: true });
  } catch (error) {
    return c.json(jsonError(error), 400);
  }
});

router.get("/units", async (c) => {
  const organizationId = organizationIdFor(c);
  const units = await db.listOrganizationUnits(organizationId);
  const scopedUnitId = unitScoped(c);
  return c.json({ units: scopedUnitId ? units.filter((unit) => Number(unit.id) === scopedUnitId || Number(unit.parent_unit_id) === scopedUnitId) : units });
});

router.post("/units", async (c) => {
  const organizationId = organizationIdFor(c);
  const body = await c.req.json().catch(() => ({}));
  if (!body.name) return c.json({ error: "Enter a unit name." }, 400);
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only organization admins can create new units." }, 403);
  }
  if (await unitOutsideOrganization(organizationId, body.parent_unit_id)) return c.json(UNIT_NOT_FOUND, 400);
  try {
    const unit = await db.createOrganizationUnit({
      organization_id: organizationId,
      parent_unit_id: body.parent_unit_id || null,
      name: body.name,
      type: body.type || null,
      state: body.state,
      lga: body.lga,
      location: body.location,
    });
    await db.createAuditLog({
      organization_id: organizationId,
      actor_user_id: actor(c),
      action: "unit.create",
      target_type: "unit",
      target_id: unit.id,
      metadata: { name: unit.name, type: unit.type || null, state: unit.state },
    });
    return c.json({ unit }, 201);
  } catch (error) {
    const next = clientError(error);
    return c.json(next.body, next.status);
  }
});

router.put("/units/:unit_id", async (c) => {
  const organizationId = organizationIdFor(c);
  const unitId = Number(c.req.param("unit_id"));
  if (!canManageUnit(membership(c), unitId) && !isPlatformAdmin(c)) return c.json({ error: "You can only update units you are allowed to manage." }, 403);
  const body = await c.req.json().catch(() => ({}));
  if (await unitOutsideOrganization(organizationId, body.parent_unit_id)) return c.json(UNIT_NOT_FOUND, 400);
  try {
    // Whitelist the fields a tenant owns. Radio-network identifiers are never
    // accepted from an organization: a unit carrying a vendor group id is
    // promoted to a channel at startup, so accepting one here would let a
    // tenant claim audio on a group it was never allocated.
    const unit = await db.updateOrganizationUnit(organizationId, unitId, {
      parent_unit_id: body.parent_unit_id ?? null,
      name: body.name,
      type: body.type,
      state: body.state,
      lga: body.lga,
      location: body.location,
    });
    if (!unit) return c.json({ error: "That unit could not be found in this organization." }, 404);
    await db.createAuditLog({
      organization_id: organizationId,
      actor_user_id: actor(c),
      action: "unit.update",
      target_type: "unit",
      target_id: unitId,
      metadata: body,
    });
    return c.json({ unit });
  } catch (error) {
    const next = clientError(error);
    return c.json(next.body, next.status);
  }
});

router.delete("/units/:unit_id", async (c) => {
  const organizationId = organizationIdFor(c);
  const unitId = Number(c.req.param("unit_id"));
  if (!canManageUnit(membership(c), unitId) && !isPlatformAdmin(c)) return c.json({ error: "You can only remove units you are allowed to manage." }, 403);
  const removed = await db.deleteOrganizationUnit(organizationId, unitId);
  if (!removed) return c.json({ error: "That unit could not be found in this organization." }, 404);
  await db.createAuditLog({
    organization_id: organizationId,
    actor_user_id: actor(c),
    action: "unit.delete",
    target_type: "unit",
    target_id: unitId,
  });
  return c.json({ ok: true });
});

router.post("/devices/:device_id/unit", async (c) => {
  const organizationId = organizationIdFor(c);
  const body = await c.req.json().catch(() => ({}));
  const unitId = body.unit_id ? Number(body.unit_id) : null;
  if (!canManageUnit(membership(c), unitId) && !isPlatformAdmin(c)) return c.json({ error: "You can only assign devices to units you are allowed to manage." }, 403);
  if (await unitOutsideOrganization(organizationId, unitId)) return c.json(UNIT_NOT_FOUND, 400);
  const device = await db.assignDeviceToUnit(c.req.param("device_id"), organizationId, unitId);
  if (!device) return c.json({ error: "That device is not assigned to this organization." }, 404);
  await db.createAuditLog({
    organization_id: organizationId,
    actor_user_id: actor(c),
    action: "device.assign_unit",
    target_type: "device",
    target_id: c.req.param("device_id"),
    metadata: { unit_id: unitId },
  });
  return c.json({ device });
});

// ── Sign-in security ────────────────────────────────────────────────────────
// The organization's own rules for phones and new devices (they can only be
// stricter than the platform's), devices waiting for approval, and each
// member's signed-in devices, so a lost phone can be signed out from here.

router.get("/security", async (c) => {
  const organizationId = organizationIdFor(c);
  if (!organizationId) return c.json({ error: "Select an organization first." }, 400);
  const [own, platform, pending] = await Promise.all([
    getOrgPolicy(organizationId),
    getPlatformPolicy(),
    listPendingDevices({ organizationId }),
  ]);
  // A unit admin approves devices for their own unit's people only.
  const scopedUnitId = unitScoped(c);
  const visiblePending = scopedUnitId ? pending.filter((device: any) => Number(device.unit_id) === scopedUnitId) : pending;
  return c.json({
    policy: own,
    platform: mergePolicies(platform),
    effective: mergePolicies(platform, own),
    pending: visiblePending,
    can_edit: isPlatformAdmin(c) || canManageOrganization(membership(c)),
  });
});

router.put("/security", async (c) => {
  const organizationId = organizationIdFor(c);
  if (!organizationId) return c.json({ error: "Select an organization first." }, 400);
  if (!isPlatformAdmin(c) && !canManageOrganization(membership(c))) {
    return c.json({ error: "Only the organization's owner or admins can change these rules." }, 403);
  }
  try {
    const policy = await setOrgPolicy(organizationId, await c.req.json().catch(() => ({})));
    await db.createAuditLog({
      organization_id: organizationId,
      actor_user_id: actor(c),
      action: "security.rules.update",
      target_type: "organization",
      target_id: organizationId,
      metadata: policy,
    });
    return c.json({ policy, effective: mergePolicies(await getPlatformPolicy(), policy) });
  } catch (error) {
    return c.json(jsonError(error), 400);
  }
});

/**
 * The member, when the caller may look after their sign-ins: same rules as
 * changing their role (only people below you, in your unit), and nobody
 * manages their own devices from here - that is on their own Security page.
 */
async function managedMember(c: any) {
  const organizationId = organizationIdFor(c);
  const userId = Number(c.req.param("user_id"));
  if (!Number.isInteger(userId)) return { error: c.json({ error: "Invalid person." }, 400) };
  const existing = (await db.getMembershipsForUser(userId)).find(
    (row: any) => Number(row.organization_id) === Number(organizationId),
  );
  if (!existing) return { error: c.json({ error: "That person is not a member of this organization." }, 404) };
  if (!isPlatformAdmin(c)) {
    const refusal = orgMemberChangeError({ actor: membership(c), actorUserId: actor(c), targetUserId: userId, target: existing });
    if (refusal) return { error: c.json({ error: refusal.replace("change or remove your own access", "manage your own devices here") }, 403) };
  }
  return { organizationId, userId, membership: existing };
}

async function securityAudit(c: any, organizationId: number, userId: number, action: string, metadata: Record<string, unknown> = {}) {
  await db.createAuditLog({
    organization_id: organizationId,
    actor_user_id: actor(c),
    action: `security.${action}`,
    target_type: "user",
    target_id: userId,
    metadata,
  });
}

router.get("/users/:user_id/security", async (c) => {
  const member = await managedMember(c);
  if (member.error) return member.error;
  const [sessions, devices, user] = await Promise.all([
    listSessions(member.userId),
    listDevices(member.userId),
    db.getUserById(member.userId),
  ]);
  return c.json({ sessions, devices, phone_allowed: user?.phone_allowed !== false });
});

router.post("/users/:user_id/sessions/:session_id/end", async (c) => {
  const member = await managedMember(c);
  if (member.error) return member.error;
  const ended = await endSession(member.userId, c.req.param("session_id"), "signed out by an admin", actor(c));
  if (!ended) return c.json({ error: "That sign-in has already ended." }, 404);
  await securityAudit(c, member.organizationId!, member.userId, "session.end");
  return c.json({ ok: true });
});

router.post("/users/:user_id/sign-out-everywhere", async (c) => {
  const member = await managedMember(c);
  if (member.error) return member.error;
  const ended = await endOtherSessions(member.userId, null, "signed out by an admin", actor(c));
  await securityAudit(c, member.organizationId!, member.userId, "session.end_all", { ended });
  return c.json({ ok: true, ended });
});

router.post("/users/:user_id/devices/:device_id/:decision", async (c) => {
  const member = await managedMember(c);
  if (member.error) return member.error;
  const decision = c.req.param("decision");
  const deviceId = Number(c.req.param("device_id"));
  if (!["approve", "block", "lost"].includes(decision) || !Number.isInteger(deviceId)) {
    return c.json({ error: "Unknown action." }, 400);
  }
  const device = await setDeviceStatus(member.userId, deviceId, decision === "approve" ? "approved" : "blocked", actor(c));
  if (!device) return c.json({ error: "That device was not found." }, 404);
  if (decision === "lost") {
    const user = await db.getUserById(member.userId);
    const last = (await db.pool.query(
      "SELECT lat, lon FROM user_sessions WHERE device_id = $1 AND lat IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      [deviceId],
    )).rows[0];
    await raisePersonAlarm({
      type: "device_lost",
      user,
      memberships: [member.membership],
      lat: last?.lat,
      lon: last?.lon,
      detail: { device: device.label, reported_by: (c as any).get("user")?.email },
    }).catch((error) => console.error("[Security] lost-device alarm failed:", error));
  }
  await securityAudit(c, member.organizationId!, member.userId, `device.${decision}`, { device: device.label });
  return c.json({ device });
});

router.put("/users/:user_id/phone", async (c) => {
  const member = await managedMember(c);
  if (member.error) return member.error;
  const body = await c.req.json().catch(() => ({}));
  const allowed = Boolean(body.allowed);
  await setPhoneAllowed(member.userId, allowed);
  // Taking a phone away also ends the phone sign-ins already open.
  if (!allowed) {
    const phones = (await listSessions(member.userId)).filter((session: any) => session.is_phone);
    for (const session of phones) await endSession(member.userId, session.id, "phone sign-in turned off", actor(c));
  }
  await securityAudit(c, member.organizationId!, member.userId, allowed ? "phone.allow" : "phone.block");
  return c.json({ ok: true, allowed });
});

router.get("/audit", async (c) => {
  const organizationId = organizationIdFor(c);
  return c.json({ audit: await db.listAuditLogs(organizationId, Number(c.req.query("limit") || 100)) });
});

export default router;
