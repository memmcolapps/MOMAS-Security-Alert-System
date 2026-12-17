// Words and colours for places and shares, shared by the map and the cards.
import { formatDuration, plural } from "../../lib/format";

// Place colours. Red is the app's accent and the default; the rest let a team
// tell kinds of place apart (a gate, a hazard, a meeting point).
export const PLACE_COLOURS = {
  red: "#ff4444",
  amber: "#ffb300",
  green: "#00cc66",
  sky: "#38bdf8",
  violet: "#a78bfa",
};

export const placeColour = (name) => PLACE_COLOURS[name] || PLACE_COLOURS.red;

// Teammates' live dots: one colour, apart from every place colour.
export const PERSON_COLOUR = "#3b82f6";

export function audienceLabel(share, { platform = false } = {}) {
  if (share.audience === "org") return platform ? "all platform staff" : "your organization";
  if (share.audience === "team") return "your team";
  const count = Number(share.recipient_count);
  return Number.isFinite(count) && count > 0 ? plural(count, "person", "people") : "the people you picked";
}

/** "42 min left", "11 h 5 min left". */
export function timeLeft(expiresAt, now = Date.now()) {
  const seconds = (new Date(expiresAt).getTime() - now) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return "ending";
  return `${formatDuration(seconds < 60 ? 60 : seconds)} left`;
}

export const VISIBILITY_LABELS = {
  private: "Just me",
  team: "My team",
  org: "Whole org",
};

export function visibilityLabel(visibility, { platform = false } = {}) {
  if (visibility === "org" && platform) return "All staff";
  return VISIBILITY_LABELS[visibility] || visibility;
}

// "Turn into a zone" hands the shape to the geofence editor through here.
export const ZONE_DRAFT_KEY = "momas_zone_draft";
