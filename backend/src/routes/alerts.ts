import { Hono } from "hono";
import { isDuressRequest, isPlatformStaff, orgScope, primaryOrganization, requireAuth, requireOperator } from "../auth";
import { env } from "../config";
import * as db from "../db";
import { bus } from "../events";
import { allowsDeviceType } from "../modules";
import * as store from "../geofencing/store";
import { openEventStream } from "../http";

type Client = {
  write: (chunk: string) => Promise<void>;
  close: () => Promise<void>;
  organizationId: number | null;
  unitId: number | null;
  modules?: string[];
  admin: boolean;
  // Whose console this is, for team shares sent to one person. Null for a
  // panic sign-in, which must never see a real teammate's location.
  userId: number | null;
};

const router = new Hono();
const clients = new Set<Client>();

const COUNT_KEYS = ["all", "open", "new", "in_progress", "resolved", "sync_failed"] as const;

function normalizeSos(alert: any) {
  return {
    ...alert,
    source: "pocstars",
    alert_key: `pocstars:${alert.sos_msg_id}`,
    alert_type: "sos",
    level: "red",
    asset_type: "radio",
    asset_id: String(alert.device_id),
    asset_name: alert.dev_name || alert.device_name || null,
  };
}

function normalizeGeofence(alert: any) {
  return {
    ...alert,
    source: "geofence",
    alert_key: `geofence:${alert.id}`,
    // Zone alarms, and alarms about a person: a panic sign-in, a lost phone,
    // a sign-in from an unusual place.
    alert_type: alert.alert_type || "geofence_breach",
    device_id: String(alert.asset_id),
    device_name: alert.asset_name,
    dev_name: alert.asset_name,
    sync_status: "synced",
  };
}

function broadcast(event: string, alert: any, source: "pocstars" | "geofence") {
  const normalized = source === "pocstars" ? normalizeSos(alert) : normalizeGeofence(alert);
  const message = `event: ${event}\ndata: ${JSON.stringify(normalized)}\n\n`;
  // An alarm on a radio follows that device's Radio/Vehicle module. The device
  // is looked up only when some console has one of the two switched off.
  const onRadio = normalized.asset_type === "radio" && normalized.device_id !== undefined;
  const restricted = onRadio && [...clients].some((client) =>
    !client.admin && allowsDeviceType(client.modules, "vehicle") !== allowsDeviceType(client.modules, "handheld"));
  const deviceType = restricted ? db.deviceTypeOf(normalized.device_id).catch(() => null) : Promise.resolve(null);
  void deviceType.then((type) => {
    for (const client of clients) {
      const allowed =
        client.admin ||
        (Number(normalized.organization_id) === Number(client.organizationId) &&
          (!client.unitId || Number(normalized.unit_id) === Number(client.unitId)) &&
          (!onRadio || allowsDeviceType(client.modules, type)));
      if (!allowed) continue;
      void client.write(message).catch(() => clients.delete(client));
    }
  });
}

/** Open consoles that would be sent this alarm right now. */
export function alertListenerCount(alert: any) {
  let listening = 0;
  for (const client of clients) {
    if (
      client.admin ||
      (Number(alert.organization_id) === Number(client.organizationId) &&
        (!client.unitId || Number(alert.unit_id) === Number(client.unitId)))
    ) {
      listening += 1;
    }
  }
  return listening;
}

bus.on("operational-alert:new", (alert) => broadcast("alert_new", alert, "geofence"));
bus.on("operational-alert:updated", (alert) => broadcast("alert_updated", alert, "geofence"));
bus.on("pocstars-alert:new", (alert) => broadcast("alert_new", alert, "pocstars"));
bus.on("pocstars-alert:updated", (alert) => broadcast("alert_updated", alert, "pocstars"));

// Places and locations shared with teammates (routes/team.ts) go to the named
// people only, over the feed every console already holds open.
bus.on("team:event", ({ userIds, event, data }: { userIds: number[]; event: string; data: unknown }) => {
  const to = new Set(userIds.map(Number));
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    if (client.userId != null && to.has(client.userId)) void client.write(message).catch(() => clients.delete(client));
  }
});

router.use("*", requireAuth);

router.get("/events", (c) => {
  const user: any = (c as any).get("user");
  const membership = primaryOrganization(user);
  const stream = openEventStream({
    signal: c.req.raw.signal,
    sessionId: user?.session_id,
    onClose: () => clients.delete(client),
  });
  const client: Client = {
    write: stream.write,
    close: stream.close,
    organizationId: membership?.organization_id || null,
    unitId: membership?.scope_level === "unit" ? membership.unit_id : null,
    modules: membership?.modules,
    admin: isPlatformStaff(user),
    userId: isDuressRequest(c) ? null : Number(user?.id) || null,
  };
  clients.add(client);
  return stream.response;
});

router.get("/", async (c) => {
  try {
    const query = c.req.query();
    const filters = {
      status: query.status || "all",
      search: query.search,
      from: query.from,
      to: query.to,
      limit: query.limit || 500,
    };
    const [sos, geofence, sosCounts, geofenceCounts] = await Promise.all([
      db.listSosAlerts(orgScope(c), filters),
      store.listOperationalAlerts(orgScope(c), filters),
      db.countSosAlerts(orgScope(c), filters),
      store.countOperationalAlerts(orgScope(c), filters),
    ]);
    const alerts = [
      ...sos.map(normalizeSos),
      ...geofence.map(normalizeGeofence),
    ].sort((a, b) => new Date(b.triggered_at).getTime() - new Date(a.triggered_at).getTime());
    // Counted in the database rather than over `alerts`, which is capped by
    // `limit` — a client-side tally silently undercounts once history grows.
    const counts = Object.fromEntries(
      COUNT_KEYS.map((key) => [key, Number(sosCounts?.[key] || 0) + Number(geofenceCounts?.[key] || 0)]),
    );
    return c.json({ alerts, counts, actionsConfigured: Boolean(env.POCSTARS_DISPATCHER_UID) });
  } catch (error: any) {
    return c.json({ error: error?.message || String(error) }, 500);
  }
});

router.get("/:source/:id", async (c) => {
  const source = c.req.param("source");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "Invalid alert id." }, 400);
  try {
    const result =
      source === "geofence"
        ? await store.listOperationalAlertEvents(id, orgScope(c))
        : source === "pocstars"
          ? await db.listSosEvents(id, orgScope(c))
          : null;
    if (!result) return c.json({ error: "Alarm not found." }, 404);
    return c.json({
      alert: source === "geofence" ? normalizeGeofence(result.alert) : normalizeSos(result.alert),
      events: result.events,
    });
  } catch (error: any) {
    return c.json({ error: error?.message || String(error) }, 500);
  }
});

/** One note field per action: who is responding, the outcome, or the reason for reopening. */
function actionNote(body: any) {
  const raw = typeof body?.note === "string" ? body.note : body?.resolution_note;
  return String(raw || "").trim();
}

router.post("/geofence/:id/start-response", requireOperator, async (c) => {
  const user: any = (c as any).get("user");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid_alarm_reference", message: "Invalid alarm reference." }, 400);
  const note = actionNote(await c.req.json().catch(() => ({})));
  const visible = await store.getOperationalAlert(id, orgScope(c));
  if (!visible) return c.json({ error: "alarm_not_found", message: "This alarm is no longer available in your operational scope." }, 404);
  const alert = await store.updateOperationalAlert(id, user.id, "start", note || undefined);
  bus.emit("operational-alert:updated", alert);
  return c.json({ alert: normalizeGeofence(alert) });
});

router.post("/geofence/:id/resolve", requireOperator, async (c) => {
  const user: any = (c as any).get("user");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid_alarm_reference", message: "Invalid alarm reference." }, 400);
  const note = actionNote(await c.req.json().catch(() => ({})));
  if (!note) return c.json({ error: "resolution_note_required", message: "Record what was confirmed before closing the alarm." }, 400);
  const visible = await store.getOperationalAlert(id, orgScope(c));
  if (!visible) return c.json({ error: "alarm_not_found", message: "This alarm is no longer available in your operational scope." }, 404);
  const alert = await store.updateOperationalAlert(id, user.id, "resolve", note);
  bus.emit("operational-alert:updated", alert);
  return c.json({ alert: normalizeGeofence(alert) });
});

router.post("/geofence/:id/reopen", requireOperator, async (c) => {
  const user: any = (c as any).get("user");
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "invalid_alarm_reference", message: "Invalid alarm reference." }, 400);
  const note = actionNote(await c.req.json().catch(() => ({})));
  if (!note) return c.json({ error: "reopen_reason_required", message: "Record why this alarm is being reopened." }, 400);
  const visible = await store.getOperationalAlert(id, orgScope(c));
  if (!visible) return c.json({ error: "alarm_not_found", message: "This alarm is no longer available in your operational scope." }, 404);
  if (Number(visible.status) !== 2) {
    return c.json({ error: "alarm_not_resolved", message: "Only a resolved alarm can be reopened." }, 409);
  }
  try {
    const alert = await store.updateOperationalAlert(id, user.id, "reopen", note);
    bus.emit("operational-alert:updated", alert);
    return c.json({ alert: normalizeGeofence(alert) });
  } catch (error: any) {
    // Only one alarm may be active per fence/asset pair. If the asset breached
    // again after this one closed, the newer alarm owns that slot.
    if (error?.code === "23505") {
      return c.json(
        {
          error: "alarm_superseded",
          message: "A newer alarm is already open for this asset and fence. Work that alarm instead.",
        },
        409,
      );
    }
    return c.json({ error: "alarm_reopen_failed", message: "The alarm could not be reopened." }, 500);
  }
});

export default router;
