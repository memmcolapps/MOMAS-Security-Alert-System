// What the alarms screen knows about an alarm: its labels, kinds, filters and
// the plain helpers that read an alarm record. No React here.
import { MapPin, RadioTower, UserRound } from "lucide-react";
import { isPersonAlarm } from "../../lib/alarm-levels";
import { formatDuration } from "../../lib/format";

export const FILTERS = [
  ["open", "Open"],
  ["new", "New"],
  ["in_progress", "In progress"],
  ["sync_failed", "Needs attention"],
  ["resolved", "Resolved"],
  ["all", "All"],
];

export const SORTS = [
  ["newest", "Newest first"],
  ["longest", "Longest open"],
  ["oldest", "Oldest first"],
];

// The radio network is an integration detail. Everything here is phrased as
// what happened to the alarm, never as what happened to the vendor's server.
export const EVENT_LABELS = {
  received: "Panic button pressed on radio",
  breach: "Crossed the zone boundary",
  returned: "Back on the safe side of the zone",
  response_requested: "Response requested",
  response_started: "Response started",
  response_started_upstream: "Response started on radio network",
  resolution_requested: "Resolution requested",
  resolved: "Alarm resolved",
  resolved_upstream: "Resolved on radio network",
  reopen_requested: "Reopen requested",
  reopened: "Alarm reopened",
  sync_failed: "Radio was not updated",
};

const LIFECYCLE = {
  0: { label: "New", className: "border-ops-red-400/50 bg-ops-red/10 text-ops-red-300" },
  1: { label: "In progress", className: "border-ops-amber/40 bg-ops-amber/10 text-ops-amber-300" },
  2: { label: "Resolved", className: "border-ops-green-400/40 bg-ops-green-400/10 text-ops-green-300" },
};

const ALARM_KINDS = {
  person: { label: "Sign-in", icon: UserRound, className: "text-ops-red-300" },
  geofence: { label: "Geofence", icon: MapPin, className: "text-sky-300" },
  radio: { label: "Radio SOS", icon: RadioTower, className: "text-ops-red-300" },
};

/**
 * Lifecycle only. Whether the handset has caught up is a separate axis — mixing
 * the two used to hide "In progress" behind a transport error.
 */
export function lifecycle(alert) {
  return LIFECYCLE[Number(alert?.status)] || LIFECYCLE[0];
}

export function alarmKind(alert) {
  if (isPersonAlarm(alert)) return ALARM_KINDS.person;
  return alert?.source === "geofence" ? ALARM_KINDS.geofence : ALARM_KINDS.radio;
}

/** A platform reference the operator can quote, with no vendor identifier in it. */
export function alarmReference(alert) {
  if (!alert) return "—";
  const prefix = isPersonAlarm(alert) ? "PER" : alert.source === "geofence" ? "GEO" : "RAD";
  return `${prefix}-${String(alert.id ?? "").padStart(5, "0")}`;
}

const SYNC_CONSEQUENCES = {
  0: "The handset still shows this alarm as unanswered.",
  1: "The handset still shows this alarm as active.",
  2: "The handset still shows this alarm as closed.",
};

// Outcomes operators record again and again, one click each. They fill the
// note rather than replace it: it stays editable, and several can be combined.
export const RESPONSE_NOTES = ["Patrol dispatched", "Control room calling the user", "Police informed"];
export const RESOLUTION_NOTES = [
  "False alarm — pressed by mistake",
  "Called the user — confirmed safe",
  "Unit attended — situation resolved",
  "Handed over to police",
  "Test alarm",
];
export const REOPEN_NOTES = ["Closed in error", "Situation continued", "New information received"];

/**
 * Geofence alarms are raised and closed inside this platform, so only radio
 * alarms can fall out of step with the handset.
 */
export function radioSync(alert) {
  if (!alert || alert.source === "geofence") return null;
  if (alert.sync_status === "syncing") {
    return { state: "syncing", label: "Updating radio", message: "Sending this update to the handset…" };
  }
  if (alert.sync_status === "failed") {
    return {
      state: "failed",
      label: "Radio not updated",
      message: alert.last_sync_error || "The radio network did not accept the last update.",
      // The alarm never advanced — only the push did — so the handset is still
      // showing whatever it showed before the operator acted.
      consequence: SYNC_CONSEQUENCES[Number(alert.status)] || SYNC_CONSEQUENCES[0],
    };
  }
  return null;
}

export function dateOnly(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const two = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function recordingDuration(milliseconds) {
  const seconds = Math.max(0, Math.round(Number(milliseconds || 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// How long an alarm has been open, or was open for.
export function elapsed(value, until = null, now = Date.now()) {
  if (!value) return "—";
  return formatDuration((new Date(until || now).getTime() - new Date(value).getTime()) / 1000);
}

/** An alarm nobody has closed gets louder the longer it sits. */
export function ageTone(alert, now) {
  if (Number(alert.status) === 2) return "text-neutral-500";
  const minutes = (now - new Date(alert.triggered_at).getTime()) / 60000;
  if (minutes >= 60) return "text-ops-red-300";
  if (minutes >= 20) return "text-ops-amber-300";
  return "text-neutral-300";
}

export function matchesFilter(alert, filter) {
  if (filter === "all") return true;
  if (filter === "open") return Number(alert.status) < 2;
  if (filter === "new") return Number(alert.status) === 0;
  if (filter === "in_progress") return Number(alert.status) === 1;
  if (filter === "resolved") return Number(alert.status) === 2;
  if (filter === "sync_failed") return alert.sync_status === "failed";
  return true;
}

export function sortAlarms(alerts, sort, now) {
  const byTriggered = (alert) => new Date(alert.triggered_at).getTime();
  const openFor = (alert) => (alert.resolved_at ? new Date(alert.resolved_at).getTime() : now) - byTriggered(alert);
  const sorted = [...alerts];
  if (sort === "oldest") return sorted.sort((a, b) => byTriggered(a) - byTriggered(b));
  if (sort === "longest") return sorted.sort((a, b) => openFor(b) - openFor(a));
  return sorted.sort((a, b) => byTriggered(b) - byTriggered(a));
}

export function displayName(alert) {
  return alert.asset_name || alert.dev_name || alert.device_name || `Device ${alert.device_id || alert.asset_id}`;
}

export function coordinates(alert) {
  const lat = Number(alert?.location_lat);
  const lon = Number(alert?.location_lon);
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}
