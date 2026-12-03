/**
 * Drone tracking API.
 *
 * Live telemetry arrives over raw MAVLink TCP (see drones/mavlink-listener.ts).
 * This route exposes the in-memory live positions plus a drone registry that
 * maps each MAVLink System ID (sysid) to a real airframe / registration.
 *
 * Kept separate from the POCSTARS (radio) integration on purpose — different
 * transport, different identifiers, different lifecycle.
 */
import { Hono } from "hono";
import {
  canManageOrganization,
  canManageUnit,
  isPlatformOperator,
  isPlatformStaff,
  orgScope,
  primaryOrganization,
  requireAuth,
  requireModule,
} from "../auth";
import * as db from "../db";
import { getDronePositions, getListenerStatus } from "../drones/mavlink-listener";

const router = new Hono();

router.use("*", requireAuth);
router.use("*", requireModule("drone"));

function jsonError(error: unknown) {
  return { error: error instanceof Error ? error.message : String(error) };
}

// Seeing every airframe is a staff-wide read; changing the registry is not.
function isStaff(c: any) {
  return isPlatformStaff(c.get("user"));
}

function canEditRegistry(c: any) {
  return isPlatformOperator(c.get("user"));
}

// The receiver's address and connection details are for platform staff.
// Everyone else only learns whether it is running and how many ground
// stations are connected.
function listenerStatus(c: any) {
  const status = getListenerStatus();
  return isStaff(c) ? status : { enabled: status.enabled, connections: status.connections };
}

// A drone may only be placed in a unit of its own organization.
async function unitError(organizationId: unknown, unitId: unknown) {
  if (!unitId) return null;
  if (!organizationId) return "Choose an organization before choosing a unit.";
  const unit = await db.getOrganizationUnit(Number(organizationId), Number(unitId));
  return unit ? null : "That unit could not be found in this organization.";
}

/**
 * Live drone positions, joined with the registry. Platform staff see every
 * drone the receiver hears, registered or not; everyone else sees only the
 * registered drones in their scope.
 */
router.get("/positions", async (c) => {
  try {
    const registry = await db.listDrones(orgScope(c)).catch(() => []);
    const regMap = new Map(registry.map((d: any) => [Number(d.sysid), d]));
    const live = getDronePositions();

    const visible = isStaff(c) ? live : live.filter((drone) => regMap.has(drone.sysid));
    const drones = visible.map((d) => {
      const reg: any = regMap.get(d.sysid);
      return {
        ...d,
        name: reg?.name || `Drone ${d.sysid}`,
        registration: reg?.registration || null,
        model: reg?.model || null,
        operator: reg?.operator || null,
        organization_id: reg?.organization_id ?? null,
        registered: Boolean(reg),
      };
    });

    return c.json({ drones, registry, listener: listenerStatus(c) });
  } catch (error) {
    return c.json(jsonError(error), 500);
  }
});

/** Receiver health. The full detail (host, port, peers) is staff-only. */
router.get("/status", (c) => c.json(listenerStatus(c)));

/** Drone registry — the sysid → airframe/registration mapping. */
router.get("/registry", async (c) => {
  try {
    const drones = await db.listDrones(orgScope(c));
    return c.json({ drones });
  } catch (error) {
    return c.json(jsonError(error), 500);
  }
});

/** Create or update a registry entry. Admin or org manager only. */
router.post("/registry", async (c) => {
  const user: any = (c as any).get("user");
  const body = await c.req.json().catch(() => ({}));
  const sysid = parseInt(body.sysid, 10);
  if (!Number.isInteger(sysid) || sysid < 1 || sysid > 255) {
    return c.json({ error: "sysid must be an integer between 1 and 255" }, 400);
  }

  const membership = primaryOrganization(user);
  const admin = isPlatformOperator(user);
  if (!admin && !canManageOrganization(membership)) {
    return c.json({ error: "forbidden" }, 403);
  }

  try {
    if (admin) {
      const badUnit = await unitError(body.organization_id, body.unit_id);
      if (badUnit) return c.json({ error: badUnit }, 400);
      const drone = await db.upsertDrone({
        sysid,
        name: body.name,
        registration: body.registration,
        model: body.model,
        operator: body.operator,
        notes: body.notes,
        active: body.active ?? true,
        organization_id: body.organization_id || null,
        unit_id: body.unit_id || null,
      });
      await db.createAuditLog({
        organization_id: body.organization_id || null,
        actor_user_id: user?.id,
        action: "drone.upsert",
        target_type: "drone",
        target_id: String(sysid),
        metadata: {},
      });
      return c.json({ drone });
    }

    // Org manager: may only edit an aircraft already allocated to their own
    // organization. Registering a sysid, or claiming one that is unallocated,
    // is a platform act - otherwise any org admin could bind an unallocated
    // sysid and receive that aircraft's telemetry.
    const existing = await db.getDrone(sysid);
    if (!existing) {
      return c.json({ error: "Only platform admins can register a new drone." }, 403);
    }
    if (Number(existing.organization_id) !== Number(membership.organization_id)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const unitId = body.unit_id || (membership.scope_level === "unit" ? membership.unit_id : null);
    const badUnit = await unitError(membership.organization_id, unitId);
    if (badUnit) return c.json({ error: badUnit }, 400);
    // A manager limited to one unit edits only that unit's drones, and keeps
    // them there.
    if (!canManageUnit(membership, existing.unit_id) || !canManageUnit(membership, unitId)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const drone = await db.upsertDrone({
      sysid,
      name: body.name,
      registration: body.registration,
      model: body.model,
      operator: body.operator,
      notes: body.notes,
      active: body.active ?? true,
      organization_id: membership.organization_id,
      unit_id: unitId,
    });
    await db.createAuditLog({
      organization_id: membership.organization_id,
      actor_user_id: user?.id,
      action: "drone.upsert",
      target_type: "drone",
      target_id: String(sysid),
      metadata: {},
    });
    return c.json({ drone });
  } catch (error) {
    return c.json(jsonError(error), 500);
  }
});

/** Delete a registry entry. Admin only. */
router.delete("/registry/:sysid", async (c) => {
  if (!canEditRegistry(c)) return c.json({ error: "forbidden" }, 403);
  const sysid = parseInt(c.req.param("sysid"), 10);
  if (!Number.isInteger(sysid)) return c.json({ error: "invalid sysid" }, 400);
  try {
    const deleted = await db.deleteDrone(sysid);
    if (!deleted) return c.json({ error: "Drone not found" }, 404);
    return c.json({ ok: true });
  } catch (error) {
    return c.json(jsonError(error), 500);
  }
});

export default router;
