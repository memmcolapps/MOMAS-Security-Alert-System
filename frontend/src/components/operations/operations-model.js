// What the operations page knows that is not React: the period modes, the map
// layers, and the checks it makes on alarms and on the ?track= link.
import { nextColour } from "../../lib/track-grid";

export const modes = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["7d", "7d"],
  ["30d", "30d"],
  ["90d", "90d"],
  ["ytd", "YTD"],
  ["all", "All Time"],
];

export const TRAIL_MINUTES = 30;

export const LAYER_LABELS = {
  live: "Live Alerts",
  heat: "Heatmap",
  devices: "Devices",
  drones: "Drones",
  fences: "Geofences",
  coverage: "Coverage",
  places: "Places",
};

export const COVERAGE_HOURS = ["1", "4", "12", "24"];

export const NO_TRAILS = {};

// A radio's own SOS, as against a geofence alarm about some other asset.
export function isRadioAlarm(alert) {
  const geofence = alert.source === "geofence" || alert.alert_type === "geofence_breach";
  return Boolean(alert.device_id) && (!geofence || alert.asset_type === "radio");
}

// A radio's own SOS button, which puts the radio itself in alarm.
export function isRadioSos(alert) {
  return Boolean(alert.device_id) && alert.source !== "geofence" && alert.alert_type !== "geofence_breach";
}

// The tracked radios live in the URL (?track=12,34), so a refresh or a shared
// link brings back the same screen.
export function trackedFromSearch(value) {
  const ids = [...new Set(String(value || "").split(",").map((id) => id.trim()).filter(Boolean))];
  const colours = [];
  return ids.map((deviceId) => {
    const colour = nextColour(colours);
    colours.push(colour);
    return { deviceId, colour, paused: false, recentreKey: 0 };
  });
}
