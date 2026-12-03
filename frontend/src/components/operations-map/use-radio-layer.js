import L from "leaflet";
import { useCallback, useEffect } from "react";
import { deviceTypeGlyph, escapeHtml } from "../../lib/domain";
import { formatDuration } from "../../lib/format";
import { distanceMetres } from "../../lib/geo";
import { MOTION, fixAgeSec, fixFromLocation, trailSegments } from "../../lib/radio-motion";
import { followTrack, newestPoint } from "../../lib/radio-playback";
import { COLORS } from "../../lib/theme";
import { SOS_STALE_LABEL_SEC, radioIcon, removePin } from "./markers";

const RED = COLORS.red.DEFAULT;
const GREEN = COLORS.green.DEFAULT;

// What a radio is doing, in the order an operator cares about it. One status
// per radio drives its pin, the counts bar and the fleet list alike.
export const RADIO_STATUSES = ["sos", "moving", "online", "nofix", "offline"];

// Which statuses each counts-bar filter shows. "online" means the network can
// reach the radio, so it takes in the moving and no-fix ones too.
const FILTER_SHOWS = {
  all: null,
  moving: new Set(["moving"]),
  online: new Set(["moving", "online", "nofix"]),
  nofix: new Set(["nofix"]),
  offline: new Set(["offline"]),
  // Radios with no position are not on the map; this filter shows the list.
  nopos: new Set(),
};

// Keeps a tracked radio in the middle part of the screen. Panning only when it
// nears the edge, rather than on every frame, is what keeps the map readable.
const TRACK_INNER_PAD = -0.25;
// Close enough to see which building, and no closer than the imagery goes:
// past zoom 19 the satellite tiles are only upscaled and turn to mush.
const TRACK_ZOOM_MIN = 17;
const TRACK_ZOOM_MAX = 19;
// Pins move on every frame; icons, labels, layers and the trail are rechecked
// this often, which is plenty for things that change on a scale of seconds.
const RADIO_VISUAL_MS = 250;
const TRAIL_REDRAW_MS = 2000;

/**
 * Radios on the operations map: one pin per radio, moved every frame along
 * its streamed track, plus the tracked radio's trail and camera.
 */
export function useRadioLayer({
  mapRef,
  layersRef,
  radiosRef,
  trackRef,
  callbacksRef,
  filterRef,
  trailRef,
  frameRef,
  radioTracks,
  devices,
  locations,
  sosRadioIds,
  radioFilter,
  trackedRadioId,
  trackPaused,
}) {
  const keepTrackedInView = useCallback((latlng) => {
    const map = mapRef.current;
    const track = trackRef.current;
    if (!map || !track.id || track.paused) return;
    const now = Date.now();
    if (now - track.lastCheck < 500) return;
    track.lastCheck = now;
    if (!map.getBounds().pad(TRACK_INNER_PAD).contains(latlng)) {
      map.panTo(latlng, { animate: true, duration: 0.8 });
    }
  }, [mapRef, trackRef]);

  // Everything about a radio's pin except where it is: icon, label, tooltip,
  // and which layer it lives in. Cheap to call; it only touches Leaflet when
  // something actually changed.
  const refreshRadio = useCallback((uid, entry, now) => {
    const { deviceClusterLayer, deviceAlertLayer, deviceMovingLayer } = layersRef.current;
    if (!deviceClusterLayer) return;
    const layerFor = { cluster: deviceClusterLayer, alert: deviceAlertLayer, moving: deviceMovingLayer };
    const track = radioTracks?.current?.get(uid);
    const tracked = uid === trackRef.current.id;
    // Age comes from the stream when there is one: it is when the radio's
    // newest batch actually arrived.
    const ageSec = track?.lastArrivalMs ? Math.round((now - track.lastArrivalMs) / 1000) : fixAgeSec(entry.fix, now);
    const stale = !entry.sos && !entry.offline && ageSec != null && ageSec > MOTION.staleSec;
    const status = entry.sos
      ? "sos"
      : entry.offline
        ? "offline"
        : stale
          ? "nofix"
          : entry.motion?.moving
            ? "moving"
            : "online";
    const bearing = entry.motion?.bearing;
    const estimated = Boolean(entry.motion?.estimated);
    const iconKey = [entry.label, entry.glyph, status, status === "moving" ? Math.round(bearing / 5) : "", tracked, estimated, status === "nofix" || (status === "sos" && ageSec >= SOS_STALE_LABEL_SEC) ? formatDuration(ageSec) : ""].join("|");
    if (iconKey !== entry.iconKey) {
      entry.marker.setIcon(radioIcon({ label: entry.label, glyph: entry.glyph, status, bearing, tracked, ageSec, estimated }));
      entry.marker.setZIndexOffset(status === "sos" ? 1000 : tracked ? 900 : status === "moving" ? 500 : status === "offline" ? -500 : 0);
      entry.iconKey = iconKey;
    }
    const tooltip = `${escapeHtml(entry.label)}${status === "offline" ? " · offline" : ""}${status === "nofix" ? ` · no new fix for ${escapeHtml(formatDuration(ageSec))}` : ""}${status === "sos" ? ` · SOS · last fix ${escapeHtml(formatDuration(ageSec))} ago` : ""}`;
    if (tooltip !== entry.tooltip) {
      if (entry.marker.getTooltip()) entry.marker.setTooltipContent(tooltip);
      else entry.marker.bindTooltip(tooltip, { direction: "top", offset: [0, -10], opacity: 0.95 });
      entry.tooltip = tooltip;
    }
    // A stack in one building counts how many of its radios can answer.
    if (entry.marker.options.assetOffline !== (status === "offline")) {
      entry.marker.options.assetOffline = status === "offline";
      if (entry.layer === "cluster") deviceClusterLayer.refreshClusters(entry.marker);
    }
    // An SOS is never filtered away, nor is the radio being tracked. Whichever
    // slice the operator is looking at, those are the pins they came for.
    const shows = FILTER_SHOWS[filterRef.current];
    const hidden = !tracked && status !== "sos" && shows && !shows.has(status);
    // A radio in alarm never clusters - it would disappear into a count at the
    // exact moment someone needs to see where it is. Moving and tracked radios
    // stay out too: a marker sliding inside a cluster group is re-clustered on
    // every frame.
    const want = hidden ? null : status === "sos" ? "alert" : tracked || status === "moving" ? "moving" : "cluster";
    if (entry.layer !== want) {
      if (entry.layer) removePin(layerFor[entry.layer], entry.marker);
      if (want) layerFor[want].addLayer(entry.marker);
      entry.layer = want;
    }
    entry.ageSec = ageSec;
    entry.stale = stale;
    entry.status = status;
  }, [radioTracks, filterRef, layersRef, trackRef]);

  // The trail behind the tracked radio, cut off where the pin is so it never
  // runs ahead of it, and fading with age: the last few minutes are what the
  // operator acts on, the start of the window is context.
  const drawTrail = useCallback((renderT, pin) => {
    const { trailLayer } = layersRef.current;
    if (!trailLayer) return;
    trailLayer.clearLayers();
    if (!trackRef.current.id) return;
    const points = (trailRef.current || []).filter((point) => new Date(point.observed_at).getTime() <= renderT);
    if (pin) points.push({ lat: pin.lat, lon: pin.lng, observed_at: new Date(renderT).toISOString() });
    const segments = trailSegments(points);
    // Tracking a radio in alarm, its trail is the alarm's colour, or it would
    // paint over the red route taken since the SOS.
    const alarmed = Boolean(radiosRef.current.get(String(trackRef.current.id))?.sos);
    const times = segments.flat().map((point) => point.ms);
    if (!times.length) return;
    const oldest = Math.min(...times);
    const span = Math.max(1, renderT - oldest);
    for (const segment of segments) {
      for (let index = 1; index < segment.length; index += 1) {
        const from = segment[index - 1];
        const to = segment[index];
        const recency = 1 - Math.min(1, (renderT - to.ms) / span);
        L.polyline(
          [
            [from.lat, from.lon],
            [to.lat, to.lon],
          ],
          { color: alarmed ? RED : GREEN, weight: 4, opacity: 0.15 + 0.75 * recency, lineCap: "round", interactive: false },
        ).addTo(trailLayer);
      }
    }
  }, [layersRef, radiosRef, trackRef, trailRef]);

  // The animation loop. Every frame, each radio with streamed points is placed
  // where playback says it was; a few times a second, everything else about it
  // is brought up to date.
  useEffect(() => {
    let lastVisual = 0;
    let lastTrail = 0;
    let latestDot = null;
    let lastReport = "";
    let lastStatusAt = 0;
    let lastStatuses = "";
    const frame = () => {
      frameRef.current = window.requestAnimationFrame(frame);
      const map = mapRef.current;
      const { trailLayer } = layersRef.current;
      if (!map || !trailLayer) return;
      const now = Date.now();
      const visual = now - lastVisual >= RADIO_VISUAL_MS;
      if (visual) lastVisual = now;
      const trackedId = trackRef.current.id;
      let trackedState = null;

      for (const [uid, entry] of radiosRef.current) {
        const track = radioTracks?.current?.get(uid);
        let sample = null;
        let renderT = now;
        if (track?.path.length) {
          // A radio in alarm glides on the same playback as every other radio,
          // so its pin follows the road instead of jumping to each new batch.
          // The faint dot still marks its newest point.
          renderT = now - track.delayMs;
          sample = followTrack(track, renderT, now);
        }
        entry.motion = sample;
        const target = sample ? { lat: sample.lat, lon: sample.lon } : entry.fix;
        if (target) {
          const current = entry.marker.getLatLng();
          // Clustered pins are only nudged on the slower tick, and only for a
          // real move: each move inside a cluster group re-clusters it.
          const moved = distanceMetres({ lat: current.lat, lon: current.lng }, target);
          if (entry.layer === "cluster" ? visual && moved > 2 : moved > 0.05) entry.marker.setLatLng([target.lat, target.lon]);
        }
        if (visual) refreshRadio(uid, entry, now);
        if (uid === trackedId) {
          keepTrackedInView(entry.marker.getLatLng());
          trackedState = { entry, track, renderT };
        }
      }

      if (!visual) return;
      // A faint dot on the newest point received, ahead of the pin: playback
      // shows the path, the dot shows the latest truth.
      const newest = trackedState?.track ? newestPoint(trackedState.track) : null;
      if (newest) {
        if (!latestDot) {
          latestDot = L.circleMarker([newest.lat, newest.lon], {
            radius: 5,
            color: "#ffffff",
            weight: 1.5,
            fillColor: GREEN,
            fillOpacity: 0.35,
            opacity: 0.6,
            interactive: false,
          }).addTo(map);
        } else latestDot.setLatLng([newest.lat, newest.lon]);
      } else if (latestDot) {
        latestDot.remove();
        latestDot = null;
      }
      if (trackedState ? now - lastTrail >= TRAIL_REDRAW_MS : lastTrail) {
        lastTrail = trackedState ? now : 0;
        drawTrail(trackedState?.renderT ?? now, trackedState?.entry.marker.getLatLng());
      }

      // The page's counts bar and fleet list, once a second at most and only
      // when something they show has changed.
      const reportStatuses = callbacksRef.current.onRadioStatuses;
      if (reportStatuses && now - lastStatusAt >= 1000) {
        lastStatusAt = now;
        const statuses = {};
        for (const [uid, entry] of radiosRef.current) {
          if (!entry.status) continue;
          const moving = entry.status === "moving";
          statuses[uid] = {
            status: entry.status,
            speedMs: moving ? Math.round((entry.motion?.speedMs ?? 0) * 10) / 10 : 0,
            bearing: moving && entry.motion?.bearing != null ? Math.round(entry.motion.bearing / 5) * 5 : null,
            ageSec: entry.ageSec == null ? null : entry.ageSec < 60 ? Math.round(entry.ageSec / 5) * 5 : Math.round(entry.ageSec / 60) * 60,
          };
        }
        const key = JSON.stringify(statuses);
        if (key !== lastStatuses) {
          lastStatuses = key;
          reportStatuses(statuses);
        }
      }

      const report = callbacksRef.current.onTrackedMotion;
      if (report) {
        const { entry, track } = trackedState || {};
        const next = entry
          ? {
              present: true,
              moving: Boolean(entry.motion?.moving) && !entry.stale,
              estimated: Boolean(entry.motion?.estimated),
              bearing: entry.motion?.bearing == null ? null : Math.round(entry.motion.bearing / 5) * 5,
              speedMs: entry.motion?.speedMs == null ? null : Math.round(entry.motion.speedMs * 10) / 10,
              seenMs: track?.lastArrivalMs ?? entry.fix?.seenMs ?? null,
              behindSec: track?.path.length ? Math.round(track.delayMs / 1000) : 0,
            }
          : { present: false };
        const key = JSON.stringify(next);
        if (key !== lastReport) {
          lastReport = key;
          report(next);
        }
      }
    };
    frameRef.current = window.requestAnimationFrame(frame);
    return () => {
      if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      latestDot?.remove();
    };
  }, [radioTracks, refreshRadio, keepTrackedInView, drawTrail, callbacksRef, frameRef, layersRef, mapRef, radiosRef, trackRef]);

  // Which radios are on the map, and what is known about each from the
  // registry and the polled positions. Movement is the animation loop's job.
  useEffect(() => {
    const map = mapRef.current;
    const { deviceClusterLayer, deviceAlertLayer, deviceMovingLayer } = layersRef.current;
    if (!map || !deviceClusterLayer || !deviceAlertLayer || !deviceMovingLayer) return;
    const layerFor = { cluster: deviceClusterLayer, alert: deviceAlertLayer, moving: deviceMovingLayer };
    const radios = radiosRef.current;
    const registry = new Map(devices.map((device) => [String(device.device_id), device]));
    const now = Date.now();
    const seen = new Set();

    for (const location of locations) {
      const uid = String(location.Uid);
      const fix = fixFromLocation(location);
      if (!fix) continue;
      const sos = location.processStatus === 1 || sosRadioIds.has(uid);
      const row = registry.get(uid);
      // A radio the network is not hearing from goes grey. An SOS stays red
      // whatever the handset's last check-in.
      const offline = !sos && !row?.pocstars_online;
      seen.add(uid);

      let entry = radios.get(uid);
      if (!entry) {
        // Hover identifies the pin; clicking opens the radio console, which can
        // do what a popup built from an HTML string never could - call the
        // handset, talk to it, message it - and leaves the map visible while it
        // is open.
        const marker = L.marker([fix.lat, fix.lon]);
        entry = { marker, layer: null, iconKey: null, tooltip: null, motion: null };
        marker.on("click", () => callbacksRef.current.onRadioSelect?.(entry.row || { device_id: uid }));
        radios.set(uid, entry);
      }
      Object.assign(entry, {
        fix,
        row,
        sos,
        offline,
        label: row?.name || uid,
        glyph: deviceTypeGlyph(row?.device_type),
      });
      refreshRadio(uid, entry, now);
    }

    for (const [uid, entry] of radios) {
      if (seen.has(uid)) continue;
      if (entry.layer) removePin(layerFor[entry.layer], entry.marker);
      radios.delete(uid);
    }
  }, [devices, locations, sosRadioIds, radioFilter, trackedRadioId, refreshRadio, callbacksRef, layersRef, mapRef, radiosRef]);

  // Starting to track, or "Re-centre", brings the radio into view at once.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !trackedRadioId || trackPaused) return;
    const entry = radiosRef.current.get(String(trackedRadioId));
    if (!entry) return;
    // Hold off the edge-panning until the flight lands, or it cuts it short.
    trackRef.current.lastCheck = Date.now() + 1300;
    map.flyTo(entry.marker.getLatLng(), Math.min(Math.max(map.getZoom(), TRACK_ZOOM_MIN), TRACK_ZOOM_MAX), { duration: 1.2 });
  }, [trackedRadioId, trackPaused, mapRef, radiosRef, trackRef]);
}
