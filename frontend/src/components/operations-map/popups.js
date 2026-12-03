// The HTML in the operations map's popups. The page also uses these for the
// popup that opens when it flies the map to something.
import { LEVEL_STYLES, geofenceDistance, geofenceTitle, isPersonAlarm, levelOf } from "../../lib/alarm-levels";
import { escapeHtml, safeUrl, severityColors, severityLabels } from "../../lib/domain";
import { formatDateTime } from "../../lib/format";
import { distanceMetres } from "../../lib/geo";
import { COLORS } from "../../lib/theme";

const RED = COLORS.red.DEFAULT;
const GREEN = COLORS.green.DEFAULT;

export function incidentPopup(incident) {
  const color = severityColors[incident.severity] || severityColors.BLUE;
  const killed = incident.fatalities ?? incident.killed ?? 0;
  const abducted = incident.victims ?? incident.abducted ?? 0;
  const sourceUrl = safeUrl(incident.source_url);
  const source = sourceUrl
    ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noreferrer" style="color:${color}">Open source</a>`
    : escapeHtml(incident.source || "Source unavailable");

  return `
    <div>
      <div style="font-size:13px;font-weight:700;color:${color};margin-bottom:5px">${escapeHtml(incident.title || incident.type || "Incident")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Where:</strong> ${escapeHtml([incident.location, incident.state].filter(Boolean).join(", ") || "Nigeria")}</div>
      <div style="font-size:11px;color:#ccc"><strong>When:</strong> ${escapeHtml(incident.date || incident.created_at || "")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Severity:</strong> ${escapeHtml(severityLabels[incident.severity] || incident.severity || "BLUE")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Impact:</strong> ${escapeHtml(killed)} killed · ${escapeHtml(abducted)} abducted/victims</div>
      <div style="margin-top:7px;padding-top:7px;border-top:1px solid rgba(255,255,255,.08);font-size:11px;color:#888">${escapeHtml(incident.description || "")}</div>
      <div style="margin-top:7px;font-size:10px">${source}</div>
    </div>
  `;
}

export function devicePopup(device, registry) {
  const row = registry.get(String(device.Uid)) || {};
  const name = row.name || `Device ${device.Uid}`;
  return `
    <div>
      <div style="font-size:13px;font-weight:700;color:${GREEN};margin-bottom:5px">${escapeHtml(name)}</div>
      <div style="font-size:11px;color:#ccc"><strong>UID:</strong> ${escapeHtml(device.Uid)}</div>
      <div style="font-size:11px;color:#ccc"><strong>Company:</strong> ${escapeHtml(row.company || "—")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Operator:</strong> ${escapeHtml(row.operator || "—")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Status:</strong> ${device.processStatus === 1 ? "SOS alarm" : "Reporting"}</div>
      <div style="font-size:11px;color:#888"><strong>Updated:</strong> ${formatDateTime(device.GpsTime, { seconds: true })}</div>
    </div>
  `;
}

export function sosPopup(alert) {
  const isGeofence = alert.source === "geofence" || alert.alert_type === "geofence_breach";
  // A person in distress may keep moving, so an alarm from a radio offers to
  // track it rather than leave the operator watching where it was raised.
  const radioId = !isGeofence || alert.asset_type === "radio" ? alert.device_id : null;
  return `
    <div>
      <div style="font-size:13px;font-weight:700;color:${isGeofence ? LEVEL_STYLES[levelOf(alert)].dot : RED};margin-bottom:5px">${isGeofence ? geofenceTitle(alert) : "SOS Alarm"}</div>
      ${isPersonAlarm(alert)
        ? `<div style="font-size:11px;color:#ccc"><strong>Person:</strong> ${escapeHtml(alert.asset_name || "—")}</div>
           <div style="font-size:11px;color:#ccc"><strong>Device:</strong> ${escapeHtml(alert.metadata?.device || "—")}</div>`
        : `<div style="font-size:11px;color:#ccc"><strong>Device:</strong> ${escapeHtml(alert.asset_name || alert.dev_name || alert.device_name || `Device ${alert.device_id}`)}</div>
      <div style="font-size:11px;color:#ccc"><strong>UID:</strong> ${escapeHtml(alert.device_id || "—")}</div>
      ${isGeofence ? `<div style="font-size:11px;color:#ccc"><strong>Zone:</strong> ${escapeHtml(alert.geofence_name || "—")}</div>` : ""}`}
      <div style="font-size:11px;color:#ccc"><strong>When:</strong> ${escapeHtml(formatDateTime(alert.triggered_at, { seconds: true }))}</div>
      <div style="font-size:11px;color:#ccc"><strong>Location:</strong> ${
        Number.isFinite(Number(alert.map_lat)) && Number.isFinite(Number(alert.map_lon))
          ? `${Number(alert.map_lat).toFixed(5)}, ${Number(alert.map_lon).toFixed(5)}`
          : "Unknown"
      }</div>
      <div style="font-size:10px;color:#888">${isGeofence ? geofenceDistance(alert) : alert.map_location_source === "device" ? "Radio's live position" : "Where the SOS was raised"}</div>
      ${
        !isGeofence && alert.map_location_source === "device" && Number.isFinite(Number(alert.origin_lat))
          ? `<div style="font-size:10px;color:#888">Pressed at ${Number(alert.origin_lat).toFixed(5)}, ${Number(alert.origin_lon).toFixed(5)} · ${Math.round(distanceMetres({ lat: Number(alert.origin_lat), lon: Number(alert.origin_lon) }, { lat: Number(alert.map_lat), lon: Number(alert.map_lon) }))} m away now</div>`
          : ""
      }
      ${radioId ? `<button type="button" class="popup-track-btn" data-track-radio="${escapeHtml(radioId)}">Track this radio</button>` : ""}
    </div>
  `;
}

export function dronePopup(drone) {
  const online = drone.online;
  const color = online ? "#33bbff" : "#888";
  const num = (value, unit, digits = 0) =>
    Number.isFinite(Number(value)) ? `${Number(value).toFixed(digits)}${unit}` : "—";
  const status = online ? (drone.armed ? "Armed / flying" : "Connected") : "Offline";
  return `
    <div>
      <div style="font-size:13px;font-weight:700;color:${color};margin-bottom:5px">${escapeHtml(drone.name || `Drone ${drone.sysid}`)}</div>
      <div style="font-size:11px;color:#ccc"><strong>System ID:</strong> ${escapeHtml(String(drone.sysid))}</div>
      <div style="font-size:11px;color:#ccc"><strong>Registration:</strong> ${escapeHtml(drone.registration || "—")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Model:</strong> ${escapeHtml(drone.model || "—")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Status:</strong> ${escapeHtml(status)}</div>
      <div style="font-size:11px;color:#ccc"><strong>Altitude:</strong> ${num(drone.relative_alt_m, " m AGL")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Heading:</strong> ${num(drone.heading_deg, "°")}</div>
      <div style="font-size:11px;color:#ccc"><strong>Ground speed:</strong> ${num(drone.ground_speed_ms, " m/s", 1)}</div>
      <div style="font-size:11px;color:#ccc"><strong>GPS:</strong> ${drone.satellites ?? "—"} sats · fix ${drone.gps_fix ?? "—"}</div>
      <div style="font-size:11px;color:#ccc"><strong>Battery:</strong> ${
        drone.battery_pct != null ? `${drone.battery_pct}%` : "—"
      }${drone.battery_voltage != null ? ` · ${Number(drone.battery_voltage).toFixed(1)} V` : ""}</div>
      <div style="font-size:10px;color:#888;margin-top:5px">Updated ${
        drone.age_sec != null ? `${drone.age_sec}s ago` : "—"
      }${drone.registered ? "" : " · unregistered sysid"}</div>
    </div>
  `;
}
