// Pins and clusters for radios and drones.
import L from "leaflet";
import "leaflet.markercluster";
import { escapeHtml } from "../../lib/domain";
import { formatDuration } from "../../lib/format";

// Plane glyph, drawn nose-up (pointing toward 0°/north) so rotating by
// heading_deg points it in the direction of travel. Inherits color via
// currentColor.
export const DRONE_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
  <path d="M12 2 C12.9 2 13.6 3.1 13.6 5 L13.6 9.4 L21 14 L21 15.8 L13.6 13.4 L13.6 18.6 L16 20.2 L16 21.6 L12 20.6 L8 21.6 L8 20.2 L10.4 18.6 L10.4 13.4 L3 15.8 L3 14 L10.4 9.4 L10.4 5 C10.4 3.1 11.1 2 12 2 Z"/>
</svg>`;

export const RADIO_GLYPH = '<i class="fas fa-walkie-talkie"></i>';

// Radios and drones cluster in their own groups, so a cluster always means "n
// of one kind" and never mixes fleets that are read differently. Two separate
// markerClusterGroups never merge with each other, which is the whole trick.
function assetClusterIcon(kind, glyph) {
  return (cluster) => {
    const count = cluster.getChildCount();
    const size = count < 10 ? 34 : count < 50 ? 40 : 46;
    const children = cluster.getAllChildMarkers();
    const live = children.filter((marker) => !marker.options.assetOffline).length;
    // "14 · 3 on": how many are here, and how many of them can answer.
    const onCount = live && live < count ? `<span class="asset-cluster-live">${live} on</span>` : "";
    return L.divIcon({
      className: "",
      html: `<div class="asset-cluster ${kind}${live ? "" : " offline"}" style="width:${size}px;height:${size}px">
               <span class="asset-cluster-glyph">${glyph}</span>
               <span class="asset-cluster-count">${count}</span>
               ${onCount}
             </div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  };
}

// From this zoom in, a group is a stack of radios in one building rather than
// a region: it only forms where pins would sit on top of each other, and
// clicking it fans the radios out instead of zooming further.
const STACK_ZOOM = 17;

export function assetClusterGroup(kind, glyph) {
  const group = L.markerClusterGroup({
    maxClusterRadius: (zoom) => (zoom >= STACK_ZOOM ? 22 : 44),
    showCoverageOnHover: false,
    spiderfyOnMaxZoom: true,
    zoomToBoundsOnClick: false,
    chunkedLoading: true,
    iconCreateFunction: assetClusterIcon(kind, glyph),
  });
  group.on("clusterclick", (event) => {
    const cluster = event.layer;
    if (group._map && group._map.getZoom() >= STACK_ZOOM) cluster.spiderfy();
    else cluster.zoomToBounds({ padding: [40, 40] });
  });
  return group;
}

// Takes a pin out of whichever layer holds it. While the radio layer is
// switched off, markercluster's removeLayer forgets the pin but leaves its move
// listener attached, so the next setLatLng quietly queues the pin back into the
// cluster group; turning the layer on again then leaves stale entries in the
// cluster grid and every later add throws "reading 'x'".
export function removePin(layer, marker) {
  layer.removeLayer(marker);
  if (layer._childMarkerEventHandlers && !layer._map) marker.off(layer._childMarkerEventHandlers, layer);
}

// An alarmed radio's last fix gets its age on the label once it is this old,
// so a responder can tell a live position from a stale one at a glance.
export const SOS_STALE_LABEL_SEC = 60;

// A radio's pin, drawn from its status. Offline radios shrink to a dot: they
// stay findable, but they are most of the fleet at any hour and should not
// drown out the ones that can answer. Names show only where they earn the
// space - moving, tracked, in alarm - and on hover everywhere else.
// `ring` colours the tracked outline, so several tracked radios on one map can
// be told apart and matched to their tiles.
export function radioIcon({ label, glyph, status, bearing, tracked, ageSec, ring = null, estimated = false }) {
  if (status === "offline" && !tracked) {
    return L.divIcon({ className: "", html: '<div class="device-dot"></div>', iconSize: [10, 10], iconAnchor: [5, 5] });
  }
  const sos = status === "sos";
  const heading =
    status === "moving" && Number.isFinite(bearing)
      ? `<div class="device-heading" style="transform:rotate(${Math.round(bearing)}deg)"></div>`
      : "";
  const labelled = sos || tracked || status === "moving";
  // Carried on from its last speed and heading while it sends nothing.
  const guessed = estimated && status === "moving";
  const age =
    status === "nofix"
      ? ` · ${escapeHtml(formatDuration(ageSec))}`
      : sos && ageSec >= SOS_STALE_LABEL_SEC
        ? ` · fix ${escapeHtml(formatDuration(ageSec))} ago`
        : "";
  return L.divIcon({
    className: "",
    // A vehicle tracker and a handheld should not look identical on a map.
    // An SOS keeps the alarm glyph whatever the device is - what it is
    // matters less than that it is shouting.
    html: `${heading}<div class="device-pin status-${status} ${tracked ? "tracked" : ""} ${guessed ? "estimated" : ""}"${ring ? ` style="outline-color:${ring}"` : ""}>${sos ? '<i class="fas fa-triangle-exclamation"></i>' : glyph}</div>${
      labelled ? `<div class="device-label status-${status}">${escapeHtml(label)}${age}${guessed ? " · estimated" : ""}</div>` : ""
    }`,
    iconSize: [26, 42],
    iconAnchor: [13, 13],
  });
}
