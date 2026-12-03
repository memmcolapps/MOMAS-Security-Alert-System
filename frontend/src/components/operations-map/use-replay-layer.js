import L from "leaflet";
import { useEffect, useRef } from "react";
import { formatDuration, formatTime } from "../../lib/format";
import { replayPosition } from "../../lib/radio-replay";

/** One radio's replay on the operations map, moved by the replay clock. */
export function useReplayLayer({ mapRef, layersRef, replay, replayTime }) {
  // Replay: the whole route faint, the part already travelled bright, a pin
  // where the radio was at the replay time, and a ring at each stop sized by
  // how long it stayed.
  const replayRef = useRef({ marker: null, progress: null });
  useEffect(() => {
    const map = mapRef.current;
    const { replayLayer } = layersRef.current;
    if (!map || !replayLayer) return;
    replayLayer.clearLayers();
    replayRef.current = { marker: null, progress: null };
    if (!replay?.path.length) return;
    const pieces = [];
    let piece = [];
    for (const point of replay.path) {
      if (point.jump && piece.length) {
        pieces.push(piece);
        piece = [];
      }
      piece.push([point.lat, point.lon]);
    }
    pieces.push(piece);
    L.polyline(pieces, { color: "#a78bfa", weight: 3, opacity: 0.35, dashArray: "4 6", interactive: false }).addTo(replayLayer);
    for (const stop of replay.stops) {
      L.circleMarker([stop.lat, stop.lon], {
        radius: Math.min(16, 6 + stop.durationSec / 300),
        color: "#c4b5fd",
        weight: 1.5,
        fillColor: "#7c3aed",
        fillOpacity: 0.25,
      })
        .bindTooltip(`Stopped ${formatDuration(stop.durationSec)} · ${formatTime(stop.from)}–${formatTime(stop.to)}`, { direction: "top" })
        .addTo(replayLayer);
    }
    replayRef.current.progress = L.polyline([], { color: "#c4b5fd", weight: 4, opacity: 0.95, interactive: false }).addTo(replayLayer);
    replayRef.current.marker = L.marker([replay.path[0].lat, replay.path[0].lon], {
      icon: L.divIcon({ className: "", html: '<div class="replay-pin"><div class="replay-heading"></div></div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
      zIndexOffset: 2000,
      interactive: false,
    }).addTo(replayLayer);
    // Framed clear of the fleet panel on the left, the replay bar on top and
    // the key on the right, so no part of the route starts out hidden.
    map.fitBounds(L.latLngBounds(replay.path.map((point) => [point.lat, point.lon])), {
      paddingTopLeft: [360, 180],
      paddingBottomRight: [250, 60],
      maxZoom: 18,
    });
  }, [replay, layersRef, mapRef]);

  useEffect(() => {
    const { marker, progress } = replayRef.current;
    if (!replay?.path.length || !marker || replayTime == null) return;
    const here = replayPosition(replay, replayTime);
    if (!here) return;
    marker.setLatLng([here.lat, here.lon]);
    const heading = marker.getElement()?.querySelector(".replay-heading");
    if (heading) {
      heading.style.display = here.moving ? "block" : "none";
      if (here.moving) heading.style.transform = `rotate(${Math.round(here.bearing)}deg)`;
    }
    const travelled = replay.path.filter((point) => point.t <= replayTime).map((point) => [point.lat, point.lon]);
    travelled.push([here.lat, here.lon]);
    progress.setLatLngs(travelled);
  }, [replay, replayTime]);
}
