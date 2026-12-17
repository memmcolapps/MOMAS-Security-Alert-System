// Who a person can share with and see, and checks on what the browser sends.
// Pure functions, so the rules can be tested without a database.
import { canManageOrganization, isPlatformOperator, isPlatformStaff, primaryOrganization } from "../auth";

/**
 * The people someone works with. An organization member's circle is their
 * organization, and their unit within it is their team. Platform staff belong
 * to no organization: their circle is the other platform staff, with no team.
 * Sharing never crosses a circle, so one company never sees another's people.
 */
export type Circle = {
  organizationId: number | null;
  unitId: number | null;
  platform: boolean;
  /** Sees and edits every non-private place in the circle. */
  manager: boolean;
};

export function circleOf(user: any): Circle | null {
  if (!user) return null;
  if (isPlatformStaff(user)) {
    return { organizationId: null, unitId: null, platform: true, manager: isPlatformOperator(user) };
  }
  const membership = primaryOrganization(user);
  if (!membership?.organization_id) return null;
  return {
    organizationId: Number(membership.organization_id),
    unitId: membership.unit_id ? Number(membership.unit_id) : null,
    platform: false,
    manager: canManageOrganization(membership),
  };
}

type PlaceAccess = { created_by: number | null; organization_id: number | null; unit_id: number | null; visibility: string };

/** Same rule as the SQL in db/team.ts listPlaces, for single-place checks. */
export function canSeePlace(circle: Circle | null, userId: number, place: PlaceAccess) {
  if (!circle || !place) return false;
  const sameOrg = (place.organization_id == null ? null : Number(place.organization_id)) === circle.organizationId;
  if (Number(place.created_by) === Number(userId) && sameOrg) return true;
  if (place.visibility === "private") return false;
  if (circle.platform) return true;
  if (!sameOrg) return false;
  if (place.visibility === "org") return true;
  return circle.manager || (circle.unitId != null && Number(place.unit_id) === circle.unitId);
}

/** The person who made it, or a manager of its circle for a place others can see. */
export function canEditPlace(circle: Circle | null, userId: number, place: PlaceAccess) {
  if (!canSeePlace(circle, userId, place)) return false;
  if (Number(place.created_by) === Number(userId)) return true;
  return Boolean(circle?.manager && place.visibility !== "private");
}

export class InputError extends Error {}

export const COLOURS = ["red", "amber", "green", "sky", "violet"] as const;
const VISIBILITIES = ["private", "team", "org"] as const;
const AUDIENCES = ["people", "team", "org"] as const;
const MAX_RING_POINTS = 500;

function text(value: unknown, max: number) {
  const trimmed = String(value ?? "").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function coordinate(value: unknown, limit: number, what: string) {
  const number = Number(value);
  if (value === null || value === "" || !Number.isFinite(number) || Math.abs(number) > limit) {
    throw new InputError(`That ${what} is not a valid coordinate.`);
  }
  return number;
}

export function point(body: any) {
  return { lat: coordinate(body?.lat, 90, "latitude"), lon: coordinate(body?.lon, 180, "longitude") };
}

/** An area's outline as [[lon, lat], ...], open (first point not repeated). */
export function ring(value: unknown) {
  if (!Array.isArray(value)) throw new InputError("An area needs an outline.");
  const points = value.map((pair) => {
    if (!Array.isArray(pair) || pair.length < 2) throw new InputError("An area's outline is not valid.");
    return [coordinate(pair[0], 180, "longitude"), coordinate(pair[1], 90, "latitude")];
  });
  const last = points[points.length - 1];
  if (points.length > 1 && last[0] === points[0][0] && last[1] === points[0][1]) points.pop();
  if (points.length < 3) throw new InputError("An area needs at least 3 corners.");
  if (points.length > MAX_RING_POINTS) throw new InputError(`An area can have at most ${MAX_RING_POINTS} corners.`);
  return points;
}

/** Square metres inside a ring of [lon, lat], flat-earth around its centre: exact enough for a plot of land. */
export function ringArea(points: number[][]) {
  const metresPerDegree = 111_320;
  const [lon0, lat0] = points[0];
  const xScale = Math.cos((lat0 * Math.PI) / 180) * metresPerDegree;
  // Measured from the first corner, so the numbers stay small and exact.
  const xy = points.map(([lon, lat]) => [(lon - lon0) * xScale, (lat - lat0) * metresPerDegree]);
  let twice = 0;
  for (let i = 0; i < xy.length; i += 1) {
    const [x1, y1] = xy[i];
    const [x2, y2] = xy[(i + 1) % xy.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/** The middle of a ring, used as an area's own point (link, directions, copy). */
export function ringCentre(points: number[][]) {
  const lon = points.reduce((sum, p) => sum + p[0], 0) / points.length;
  const lat = points.reduce((sum, p) => sum + p[1], 0) / points.length;
  return { lat, lon };
}

export function visibilityFor(circle: Circle, wanted: unknown) {
  const visibility = String(wanted || "org");
  if (!(VISIBILITIES as readonly string[]).includes(visibility)) throw new InputError("Choose who can see this place.");
  if (visibility === "team" && circle.unitId == null) {
    throw new InputError("You are not in a team, so choose Just me or Whole organization.");
  }
  return visibility as (typeof VISIBILITIES)[number];
}

/** A place from the browser, checked. A point keeps its lat/lon; an area gets its centre and size worked out here. */
export function placeInput(circle: Circle, body: any) {
  const name = text(body?.name, 80);
  if (!name) throw new InputError("Give the place a name.");
  const kind = body?.kind === "area" ? "area" : "point";
  const colour = (COLOURS as readonly string[]).includes(body?.colour) ? body.colour : "red";
  const base = { name, note: text(body?.note, 500), colour, visibility: visibilityFor(circle, body?.visibility) };
  if (kind === "point") return { ...base, kind, ...point(body), geometry: null, area_m2: null };
  const outline = ring(body?.geometry);
  return { ...base, kind, ...ringCentre(outline), geometry: outline, area_m2: ringArea(outline) };
}

// Live shares run for a set time, and "until I stop" still ends with the
// working day: nobody keeps broadcasting because they forgot a phone was on.
export const LIVE_DURATIONS_MIN = [15, 60] as const;
export const LIVE_UNTIL_STOPPED_MIN = 12 * 60;

export function liveDurationMinutes(value: unknown) {
  if (value === null || value === undefined || value === "" || value === "until_stopped") return LIVE_UNTIL_STOPPED_MIN;
  const minutes = Number(value);
  if (!(LIVE_DURATIONS_MIN as readonly number[]).includes(minutes)) throw new InputError("Choose how long to share for.");
  return minutes;
}

export function audienceFor(circle: Circle, body: any) {
  const audience = String(body?.audience || "");
  if (!(AUDIENCES as readonly string[]).includes(audience)) throw new InputError("Choose who to share with.");
  if (audience === "team" && circle.unitId == null) throw new InputError("You are not in a team. Pick people or your whole organization.");
  const people = audience === "people"
    ? [...new Set((Array.isArray(body?.recipient_ids) ? body.recipient_ids : []).map(Number).filter((id: number) => Number.isInteger(id) && id > 0))]
    : [];
  if (audience === "people" && !people.length) throw new InputError("Pick at least one teammate.");
  if (people.length > 500) throw new InputError("Too many people picked. Share with your whole organization instead.");
  return { audience: audience as (typeof AUDIENCES)[number], people: people as number[] };
}

/** What a share carries, checked. */
export function shareInput(circle: Circle, body: any) {
  const kind = body?.kind === "live" ? "live" : "spot";
  const { audience, people } = audienceFor(circle, body);
  const accuracy = Number(body?.accuracy_m);
  const heading = Number(body?.heading);
  const geometry = kind === "spot" && body?.geometry ? ring(body.geometry) : null;
  const where = geometry ? ringCentre(geometry) : point(body);
  return {
    kind,
    audience,
    people,
    label: text(body?.label, 80),
    note: text(body?.note, 500),
    place_id: Number.isInteger(Number(body?.place_id)) && Number(body.place_id) > 0 ? Number(body.place_id) : null,
    ...where,
    accuracy_m: Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(accuracy, 100_000) : null,
    heading: Number.isFinite(heading) ? ((heading % 360) + 360) % 360 : null,
    geometry,
    duration_min: kind === "live" ? liveDurationMinutes(body?.duration_min) : null,
  };
}

/** A live position update, checked. */
export function positionInput(body: any) {
  const accuracy = Number(body?.accuracy_m);
  const heading = Number(body?.heading);
  return {
    ...point(body),
    accuracy_m: Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(accuracy, 100_000) : null,
    heading: Number.isFinite(heading) ? ((heading % 360) + 360) % 360 : null,
  };
}
