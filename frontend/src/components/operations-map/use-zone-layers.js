import L from "leaflet";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { LEVELS, LEVEL_STYLES, isGeofenceAlarm, levelOf } from "../../lib/alarm-levels";
import { escapeHtml } from "../../lib/domain";
import { addZoneName, zoneColour } from "../../lib/zone-colours";

// Geofences on the main map show more the closer you look. Far out a zone is a
// dot; then its shape; its alarm step lines show when it is hovered or clicked,
// when zoomed in close, or always if the operator asks. A crossed step always
// shows, lit in its alarm colour.
const ZONE_DOT_PX = 18;
const ZONE_STEPS_ZOOM = 14;
const ZONE_PULSE_MS = 4000;

const activeZone = (fence) => fence.rules?.some((rule) => rule.active !== false);

/** A zone's box, grown by its widest step so its lines count as part of it. */
function zoneBounds(fence) {
  const widest = Math.max(0, ...(fence.rules || []).map((rule) => Number(rule.buffer_m) || 0));
  if (fence.shape_type === "circle") {
    const lat = Number(fence.center_lat);
    const lon = Number(fence.center_lon);
    const radius = Number(fence.radius_m);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radius)) return null;
    return { shape: L.latLng(lat, lon).toBounds(radius * 2), full: L.latLng(lat, lon).toBounds((radius + widest) * 2) };
  }
  const ring = fence.geometry?.coordinates?.[0];
  if (!Array.isArray(ring) || ring.length < 3) return null;
  const shape = L.latLngBounds(ring.map(([lon, lat]) => [lat, lon]));
  const grow = widest / 111_320;
  return { shape, full: L.latLngBounds([shape.getSouth() - grow, shape.getWest() - grow], [shape.getNorth() + grow, shape.getEast() + grow]) };
}

/** True when the zone would be only a few pixels across at this zoom. */
function zoneTooSmall(map, bounds, zoom) {
  const a = map.project(bounds.shape.getSouthWest(), zoom);
  const b = map.project(bounds.shape.getNorthEast(), zoom);
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) < ZONE_DOT_PX;
}

/**
 * Zones on the operations map: each zone's shape (or a dot when it is too
 * small to see), and its alarm step lines.
 */
export function useZoneLayers({
  mapRef,
  layersRef,
  geofences,
  zoneAlarms,
  fenceSteps,
  zoneFocus,
  setZoneFocus,
  zoneHover,
  setZoneHover,
  zoneView,
}) {
  const zoneStepsRef = useRef(null);
  // When each crossed step was first seen, so it pulses once, not on every redraw.
  const zonePulseRef = useRef(new Map());

  // Live zone alarms by zone: the loudest level, and who crossed which rule.
  const alarmByZone = useMemo(() => {
    const byZone = new Map();
    for (const alert of zoneAlarms) {
      if (!isGeofenceAlarm(alert) || alert.geofence_id == null) continue;
      const id = String(alert.geofence_id);
      const entry = byZone.get(id) || { level: null, rules: new Map(), ids: [] };
      entry.ids.push(alert.id ?? alert.alert_key);
      const level = levelOf(alert);
      if (!entry.level || LEVELS.indexOf(level) < LEVELS.indexOf(entry.level)) entry.level = level;
      const ruleId = String(alert.rule_id ?? "");
      const crossers = entry.rules.get(ruleId) || [];
      crossers.push({ id: alert.id ?? alert.alert_key, name: alert.asset_name || alert.dev_name || `Device ${alert.device_id ?? alert.asset_id}` });
      entry.rules.set(ruleId, crossers);
      byZone.set(id, entry);
    }
    return byZone;
  }, [zoneAlarms]);

  // True for a zone alarm seen in the last few seconds: it pulses, then stays lit.
  const freshAlarm = useCallback((key) => {
    const seen = zonePulseRef.current;
    if (!seen.has(key)) {
      if (seen.size > 500) seen.delete(seen.keys().next().value);
      seen.set(key, Date.now());
    }
    return Date.now() - seen.get(key) < ZONE_PULSE_MS;
  }, []);

  // Zone shapes, or dots where a zone is too small to see.
  useEffect(() => {
    const map = mapRef.current;
    const { zoneShapeLayer } = layersRef.current;
    if (!map || !zoneShapeLayer) return;
    zoneShapeLayer.clearLayers();
    const zoom = zoneView.zoom;
    for (const fence of geofences) {
      if (!activeZone(fence)) continue;
      const bounds = zoneBounds(fence);
      if (!bounds) continue;
      const id = String(fence.id);
      const alarm = alarmByZone.get(id);
      // A zone in alarm takes its alarm colour; calm zones keep their own.
      const colour = alarm ? LEVEL_STYLES[alarm.level].dot : zoneColour(fence);
      const pulse = alarm && freshAlarm(`zone:${[...alarm.ids].sort().join(",")}`) ? "zone-alarm-pulse" : "";
      const name = escapeHtml(fence.name || "Geofence");
      // Zone layers don't pass clicks to the map, so a click here never also unfocuses.
      const focus = () => setZoneFocus(id);
      if (zoneTooSmall(map, bounds, zoom)) {
        L.circleMarker(bounds.shape.getCenter(), {
          radius: alarm ? 7 : 5,
          color: "#000",
          weight: 1,
          fillColor: colour,
          fillOpacity: 0.95,
          className: pulse,
          bubblingMouseEvents: false,
        })
          .bindTooltip(name, { direction: "top" })
          .on("click", () => {
            focus();
            map.flyToBounds(bounds.full, { padding: [40, 40], maxZoom: 17, duration: 0.8 });
          })
          .addTo(zoneShapeLayer);
        continue;
      }
      // A no-go zone's edge is dashed.
      const noGo = fence.rules.every((rule) => rule.trigger === "enter");
      const style = {
        color: colour,
        weight: alarm ? 3 : 2,
        fillColor: colour,
        fillOpacity: alarm ? 0.14 : 0.08,
        dashArray: noGo ? "6 5" : null,
        className: pulse,
        bubblingMouseEvents: false,
      };
      const layer =
        fence.shape_type === "circle"
          ? L.circle([Number(fence.center_lat), Number(fence.center_lon)], { ...style, radius: Number(fence.radius_m) })
          : L.polygon(fence.geometry.coordinates[0].map(([lon, lat]) => [lat, lon]), style);
      layer
        .bindTooltip(name, { sticky: true })
        .on("mouseover", () => setZoneHover(id))
        .on("mouseout", () => setZoneHover((current) => (current === id ? null : current)))
        .on("click", focus)
        .addTo(zoneShapeLayer);
      addZoneName(zoneShapeLayer, fence, colour);
    }
  }, [geofences, alarmByZone, zoneView.zoom, freshAlarm, layersRef, mapRef, setZoneFocus, setZoneHover]);

  // Step lines: a crossed step always; the rest on hover or click, close in,
  // or always if the operator chose that.
  useEffect(() => {
    const map = mapRef.current;
    const { zoneStepLayer } = layersRef.current;
    if (!map || !zoneStepLayer) return undefined;
    const zones = geofences.filter(activeZone);
    if (!zones.length) {
      zoneStepLayer.clearLayers();
      return undefined;
    }
    const draw = ({ drawZoneSteps, zoneSteps, stepKey }) => {
      zoneStepLayer.clearLayers();
      const { zoom, bounds: view } = zoneView;
      const close = zoom >= ZONE_STEPS_ZOOM && view;
      for (const fence of zones) {
        const bounds = zoneBounds(fence);
        if (!bounds || zoneTooSmall(map, bounds, zoom)) continue;
        const id = String(fence.id);
        const name = escapeHtml(fence.name || "Geofence");
        const steps = zoneSteps(fence.rules);
        // Which steps someone has crossed, and who.
        const alarm = alarmByZone.get(id);
        const crossed = new Map();
        if (alarm) {
          for (const rule of fence.rules) {
            const crossers = alarm.rules.get(String(rule.id));
            if (!crossers) continue;
            const key = stepKey(rule);
            crossed.set(key, [...(crossed.get(key) || []), ...crossers]);
          }
        }
        const picked = id === zoneFocus || id === zoneHover;
        const showAll = fenceSteps === "always" || picked || (close && view.intersects(bounds.full));
        if (showAll) {
          drawZoneSteps(zoneStepLayer, fence, steps.filter((step) => !crossed.has(stepKey(step))), {
            labels: picked,
            name,
            className: picked ? "zone-step-in" : "",
          });
        }
        for (const step of steps) {
          const key = stepKey(step);
          if (!crossed.has(key)) continue;
          const crossers = crossed.get(key);
          const names = crossers.map((crosser) => crosser.name);
          drawZoneSteps(zoneStepLayer, fence, [step], {
            labels: true,
            name,
            style: { weight: 3, dashArray: null },
            className: freshAlarm(`step:${crossers.map((crosser) => crosser.id).sort().join(",")}`) ? "zone-step-alarm" : "",
            note: () => escapeHtml(names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0]),
          });
        }
      }
    };
    // The shape maths is loaded only when there is a zone to draw, so the map
    // itself opens fast; after that it is kept, so hovering redraws at once.
    if (zoneStepsRef.current) {
      draw(zoneStepsRef.current);
      return undefined;
    }
    let cancelled = false;
    import("../../lib/zone-steps").then((module) => {
      zoneStepsRef.current = module;
      if (!cancelled) draw(module);
    });
    return () => {
      cancelled = true;
    };
  }, [geofences, alarmByZone, zoneView, zoneFocus, zoneHover, fenceSteps, freshAlarm, layersRef, mapRef]);
}
