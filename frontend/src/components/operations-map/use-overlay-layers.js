import L from "leaflet";
import { useEffect } from "react";
import { escapeHtml, severityColors } from "../../lib/domain";
import { formatTime } from "../../lib/format";
import { COLORS } from "../../lib/theme";
import { DRONE_SVG } from "./markers";
import { dronePopup, incidentPopup, sosPopup } from "./popups";

const RED = COLORS.red.DEFAULT;

/**
 * Everything else on the operations map: incidents and the heat map, patrol
 * coverage, SOS alarms, drones, the follow line, which layers are switched on,
 * and flying to whatever the page asks to focus.
 */
export function useOverlayLayers({
  mapRef,
  layersRef,
  radiosRef,
  incidents,
  onIncidentFocus,
  coverage,
  sosAlerts,
  sosRadioIds,
  sosTrails,
  locations,
  drones,
  activeLayers,
  followLine,
  focusTarget,
}) {
  useEffect(() => {
    const map = mapRef.current;
    const { incidentLayer, heatLayer } = layersRef.current;
    if (!map || !incidentLayer || !heatLayer) return;

    incidentLayer.clearLayers();
    const heatPoints = [];

    for (const incident of incidents) {
      const lat = Number(incident.lat);
      const lon = Number(incident.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const color = severityColors[incident.severity] || severityColors.BLUE;
      const icon = L.divIcon({
        className: "",
        html: `<div class="live-marker sev-${escapeHtml(incident.severity || "BLUE")}"></div>`,
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
      const marker = L.marker([lat, lon], { icon }).bindPopup(incidentPopup(incident));
      marker.on("click", () => onIncidentFocus?.(incident));
      incidentLayer.addLayer(marker);
      heatPoints.push([lat, lon, incident.severity === "RED" ? 1 : incident.severity === "ORANGE" ? 0.7 : 0.4]);
    }

    heatLayer.setLatLngs(heatPoints);
  }, [incidents, onIncidentFocus, layersRef, mapRef]);

  // Patrol coverage: every square a radio passed through in the window, bright
  // where the visit was recent and fading with time. The gaps are the point -
  // they are the places nobody has been.
  useEffect(() => {
    const { coverageLayer, coverageRenderer } = layersRef.current;
    if (!coverageLayer) return;
    coverageLayer.clearLayers();
    if (!coverage?.cells?.length) return;
    const now = Date.now();
    const span = coverage.hours * 3600_000;
    for (const cell of coverage.cells) {
      const recency = 1 - Math.min(1, (now - cell.lastAt) / span);
      L.rectangle(
        [
          [cell.lat, cell.lon],
          [cell.lat + coverage.cellDeg, cell.lon + coverage.cellDeg],
        ],
        {
          renderer: coverageRenderer,
          stroke: false,
          fillColor: recency > 0.75 ? "#22c55e" : recency > 0.4 ? "#84cc16" : "#eab308",
          fillOpacity: 0.12 + 0.4 * recency,
        },
      )
        .bindTooltip(`Last visit ${formatTime(cell.lastAt)} · ${cell.radios} radio${cell.radios === 1 ? "" : "s"}`, { sticky: true })
        .addTo(coverageLayer);
    }
  }, [coverage, layersRef]);

  useEffect(() => {
    const map = mapRef.current;
    const { sosLayer } = layersRef.current;
    if (!map || !sosLayer) return;
    sosLayer.clearLayers();

    for (const alert of sosAlerts) {
      if (Number(alert.status) >= 2) continue;
      // A radio on the map already carries the alarm on its own pin, which
      // follows it. What is added here is where the button was pressed and
      // the route it has taken since, so a responder can follow it up.
      const radioId = String(alert.device_id);
      if (sosRadioIds.has(radioId) && radiosRef.current.has(radioId)) {
        const route = (sosTrails[radioId] || []).map((point) => [Number(point.lat), Number(point.lon)]);
        const originLat = Number(alert.origin_lat);
        const originLon = Number(alert.origin_lon);
        const origin = Number.isFinite(originLat) && Number.isFinite(originLon) ? [originLat, originLon] : null;
        const line = origin ? [origin, ...route] : route;
        if (line.length > 1) {
          L.polyline(line, { color: RED, weight: 4, opacity: 0.8, lineCap: "round", interactive: false }).addTo(sosLayer);
        }
        if (origin) {
          L.circleMarker(origin, { radius: 7, color: RED, weight: 2.5, fillColor: RED, fillOpacity: 0.2 })
            .bindTooltip(`SOS pressed here · ${escapeHtml(formatTime(alert.triggered_at))}`, {
              direction: "top",
              offset: [0, -6],
            })
            .bindPopup(sosPopup(alert))
            .addTo(sosLayer);
        }
        continue;
      }
      const lat = Number(alert.map_lat ?? alert.location_lat);
      const lon = Number(alert.map_lon ?? alert.location_lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const label = alert.asset_name || alert.dev_name || alert.device_name || `Device ${alert.device_id}`;
      const icon = L.divIcon({
        className: "",
        html: `<div class="device-pin sos"><i class="fas fa-triangle-exclamation"></i></div><div class="device-label sos">${escapeHtml(label)}</div>`,
        iconSize: [30, 46],
        iconAnchor: [15, 15],
      });
      L.marker([lat, lon], { icon, zIndexOffset: 1000 }).bindPopup(sosPopup(alert)).addTo(sosLayer);
    }
  }, [sosAlerts, sosRadioIds, sosTrails, locations, layersRef, mapRef, radiosRef]);

  useEffect(() => {
    const map = mapRef.current;
    const { droneLayer } = layersRef.current;
    if (!map || !droneLayer) return;
    droneLayer.clearLayers();
    const clustered = [];

    for (const drone of drones) {
      const lat = Number(drone.lat);
      const lon = Number(drone.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const offline = !drone.online;
      const heading = Number(drone.heading_deg);
      const rotation = Number.isFinite(heading) ? heading : 0;
      const label = drone.name || `Drone ${drone.sysid}`;
      const icon = L.divIcon({
        className: "",
        html: `<div class="drone-pin ${offline ? "offline" : ""}"><span class="drone-glyph" style="transform:rotate(${rotation}deg)">${DRONE_SVG}</span></div><div class="device-label drone ${offline ? "offline" : ""}">${escapeHtml(label)}</div>`,
        iconSize: [28, 44],
        iconAnchor: [14, 14],
      });
      // assetOffline lets a cluster of entirely offline drones dim itself.
      clustered.push(
        L.marker([lat, lon], { icon, zIndexOffset: 500, assetOffline: offline })
          .bindPopup(dronePopup(drone)),
      );
    }
    droneLayer.addLayers(clustered);
  }, [drones, layersRef, mapRef]);

  useEffect(() => {
    const map = mapRef.current;
    const { incidentLayer, heatLayer, deviceLayer, sosLayer, droneLayer, geofenceLayer } = layersRef.current;
    if (!map || !incidentLayer || !heatLayer || !deviceLayer || !sosLayer || !droneLayer || !geofenceLayer) return;
    const syncLayer = (layer, enabled) => {
      if (enabled && !map.hasLayer(layer)) map.addLayer(layer);
      if (!enabled && map.hasLayer(layer)) map.removeLayer(layer);
    };
    syncLayer(incidentLayer, activeLayers.live);
    syncLayer(heatLayer, activeLayers.heat);
    syncLayer(deviceLayer, activeLayers.devices);
    syncLayer(droneLayer, activeLayers.drones);
    syncLayer(geofenceLayer, activeLayers.fences);
    syncLayer(sosLayer, true);
  }, [activeLayers, layersRef, mapRef]);

  // The responding vehicle and where it is going. A straight line on purpose -
  // there is no routing engine behind this, and drawing a road route we cannot
  // actually compute would be a confident lie about the last few kilometres.
  useEffect(() => {
    const { followLayer } = layersRef.current;
    if (!followLayer) return;
    followLayer.clearLayers();
    if (!followLine?.from || !followLine?.to) return;
    const from = [followLine.from.lat, followLine.from.lon];
    const to = [followLine.to.lat, followLine.to.lon];
    L.polyline([from, to], {
      color: RED,
      weight: 2.5,
      opacity: 0.9,
      dashArray: "9 7",
    }).addTo(followLayer);
    L.circleMarker(from, {
      radius: 6,
      color: RED,
      weight: 2,
      fillColor: RED,
      fillOpacity: 0.55,
    })
      .bindTooltip("You", { direction: "top", offset: [0, -8] })
      .addTo(followLayer);
  }, [followLine, layersRef]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !focusTarget) return;
    const lat = Number(focusTarget.lat);
    const lon = Number(focusTarget.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    map.flyTo([lat, lon], focusTarget.zoom ?? 13, { duration: 1.4 });
    if (focusTarget.popupHtml) {
      L.popup({ closeButton: false, className: "tour-popup" })
        .setLatLng([lat, lon])
        .setContent(focusTarget.popupHtml)
        .openOn(map);
    }
  }, [focusTarget, mapRef]);
}
