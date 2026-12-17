// Marking places on the map and sharing them, or your own location, with
// teammates. Live updates reach the other consoles over the alerts stream
// (routes/alerts.ts), so a phone holds one connection, not two.
import type { Context } from "hono";
import { Hono } from "hono";
import { isDuressRequest, requireAuth } from "../auth";
import * as db from "../db";
import { bus } from "../events";
import { reverseGeocode } from "../geocoder";
import {
  InputError,
  canEditPlace,
  canSeePlace,
  circleOf,
  placeInput,
  positionInput,
  shareInput,
  visibilityFor,
  COLOURS,
  type Circle,
} from "../team/rules";

const router = new Hono();
router.use("*", requireAuth);

/** Sends one event to these people's open consoles. */
export function tellUsers(userIds: number[], event: string, data: unknown) {
  if (userIds.length) bus.emit("team:event", { userIds, event, data });
}

function who(c: Context): { userId: number; circle: Circle | null } {
  const user: any = c.get("user");
  // A panic sign-in shows an empty organization. It must not show the real
  // person's shared places, or the live position of anyone sharing with them.
  if (isDuressRequest(c)) return { userId: Number(user?.id), circle: null };
  return { userId: Number(user?.id), circle: circleOf(user) };
}

function refuse(c: Context, error: unknown) {
  if (error instanceof InputError) return c.json({ error: error.message }, 400);
  throw error;
}

const noCircle = (c: Context) => c.json({ error: "You need to belong to an organization to use this." }, 403);

router.get("/people", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return c.json({ people: [], team: null, platform: false });
  const people = await db.listTeammates(circle, userId);
  return c.json({
    people: people.map((person) => ({
      id: person.id,
      name: person.name || person.email,
      unit_id: person.unit_id,
      unit_name: person.unit_name,
      same_team: circle.unitId != null && Number(person.unit_id) === circle.unitId,
    })),
    team: circle.unitId,
    platform: circle.platform,
  });
});

/** The nearest town or village, for the card under a dropped pin. */
router.get("/where", (c) => {
  const lat = Number(c.req.query("lat"));
  const lon = Number(c.req.query("lon"));
  const place = reverseGeocode(lat, lon);
  c.header("Cache-Control", "private, max-age=86400");
  return c.json({ place });
});

router.get("/places", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return c.json({ places: [] });
  return c.json({ places: await db.listPlaces(circle, userId) });
});

router.post("/places", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return noCircle(c);
  try {
    const input = placeInput(circle, await c.req.json().catch(() => ({})));
    return c.json({ place: await db.createPlace(circle, userId, input) }, 201);
  } catch (error) {
    return refuse(c, error);
  }
});

async function editablePlace(c: Context) {
  const { userId, circle } = who(c);
  const id = Number(c.req.param("id"));
  const place = Number.isInteger(id) ? await db.getPlace(id) : null;
  if (!place || !canSeePlace(circle, userId, place)) return { response: c.json({ error: "That place no longer exists." }, 404) };
  if (!canEditPlace(circle, userId, place)) {
    return { response: c.json({ error: "Only the person who marked this place, or an admin, can change it." }, 403) };
  }
  return { place, circle: circle as Circle };
}

router.put("/places/:id", async (c) => {
  const found = await editablePlace(c);
  if (found.response) return found.response;
  try {
    const body = await c.req.json().catch(() => ({}));
    const name = String(body?.name ?? found.place.name).trim().slice(0, 80);
    if (!name) throw new InputError("Give the place a name.");
    const note = body?.note === undefined ? found.place.note : String(body.note || "").trim().slice(0, 500) || null;
    const colour = (COLOURS as readonly string[]).includes(body?.colour) ? body.colour : found.place.colour;
    // An admin's circle may have no team; keep a team place's own team.
    const visibility = body?.visibility === undefined || body.visibility === found.place.visibility
      ? found.place.visibility
      : visibilityFor(found.circle, body.visibility);
    return c.json({ place: await db.updatePlace(found.place.id, { name, note, colour, visibility }) });
  } catch (error) {
    return refuse(c, error);
  }
});

router.delete("/places/:id", async (c) => {
  const found = await editablePlace(c);
  if (found.response) return found.response;
  await db.deletePlace(found.place.id);
  return c.json({ ok: true });
});

router.get("/shares", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return c.json({ shares: [] });
  return c.json({ shares: await db.listActiveShares(userId) });
});

router.post("/shares", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return noCircle(c);
  try {
    const input = shareInput(circle, await c.req.json().catch(() => ({})));
    if (input.place_id) {
      const place = await db.getPlace(input.place_id);
      if (!place || !canSeePlace(circle, userId, place)) input.place_id = null;
    }
    const sent = await db.createShare(circle, userId, input);
    if (!sent) {
      return c.json({
        error: input.audience === "people" ? "None of the people you picked can receive this." : "There is nobody else in that group yet.",
      }, 400);
    }
    for (const ended of sent.ended) tellUsers([userId, ...ended.recipientIds], "share_ended", { id: ended.id });
    tellUsers(sent.recipientIds, "share_new", { ...sent.share, mine: false, recipient_count: null });
    tellUsers([userId], "share_new", { ...sent.share, mine: true });
    return c.json({ share: { ...sent.share, mine: true } }, 201);
  } catch (error) {
    return refuse(c, error);
  }
});

// Phones send a fix every few seconds while moving. Anything faster than this
// from one share is dropped quietly rather than written and broadcast.
const MIN_MOVE_GAP_MS = 2000;
// Keyed by sender and share, so nobody else's request can use up the gap.
const lastMove = new Map<string, number>();

router.post("/shares/:id/position", async (c) => {
  const { userId, circle } = who(c);
  if (!circle) return noCircle(c);
  const id = Number(c.req.param("id"));
  const key = `${userId}:${id}`;
  const now = Date.now();
  if (now - (lastMove.get(key) || 0) < MIN_MOVE_GAP_MS) return c.json({ ok: true, skipped: true });
  try {
    const position = positionInput(await c.req.json().catch(() => ({})));
    const moved = await db.moveLiveShare(id, userId, position);
    if (!moved) {
      lastMove.delete(key);
      return c.json({ error: "share_ended", message: "This location share has ended." }, 410);
    }
    lastMove.set(key, now);
    const { recipient_ids: recipientIds, ...where } = moved;
    tellUsers([userId, ...recipientIds.map(Number)], "share_moved", where);
    return c.json({ ok: true, expires_at: moved.expires_at });
  } catch (error) {
    return refuse(c, error);
  }
});

router.post("/shares/:id/stop", async (c) => {
  const { userId } = who(c);
  const id = Number(c.req.param("id"));
  const ended = await db.endShare(id, userId);
  lastMove.delete(`${userId}:${id}`);
  if (ended) tellUsers([userId, ...ended.recipient_ids.map(Number)], "share_ended", { id });
  return c.json({ ok: true });
});

router.post("/shares/:id/dismiss", async (c) => {
  const { userId } = who(c);
  const id = Number(c.req.param("id"));
  if (await db.dismissShare(id, userId)) tellUsers([userId], "share_ended", { id });
  return c.json({ ok: true });
});

export default router;
