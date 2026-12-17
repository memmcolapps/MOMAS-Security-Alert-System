// Marked places, teammates' shared spots and live dots, and the pin or area
// being marked right now.
import L from "leaflet";
import { useEffect } from "react";
import { escapeHtml } from "../../lib/domain";
import { timeAgo } from "../../lib/format";
import { LIVE_STALE_MS } from "../../lib/team-session";
import { PERSON_COLOUR, PLACE_COLOURS, placeColour } from "../team/team-format";

const latLngsOf = (ring) => ring.map(([lon, lat]) => [lat, lon]);

function pinIcon({ colour, label, glyph = "fa-location-dot", selected = false, extraClass = "" }) {
  return L.divIcon({
    className: "",
    html: `<div class="spot-pin ${selected ? "selected" : ""} ${extraClass}" style="--spot:${colour}"><i class="fas ${glyph}"></i></div>${
      label ? `<div class="spot-label">${escapeHtml(label)}</div>` : ""
    }`,
    iconSize: [28, 36],
    // The tip of the pin sits on the spot.
    iconAnchor: [14, 34],
  });
}

function personIcon({ label, stale, selected, me = false }) {
  return L.divIcon({
    className: "",
    html: `<div class="person-dot ${stale ? "stale" : ""} ${selected ? "selected" : ""} ${me ? "me" : ""}" style="--spot:${PERSON_COLOUR}">${
      me ? "" : '<i class="fas fa-user"></i>'
    }</div>${label ? `<div class="spot-label person">${escapeHtml(label)}</div>` : ""}`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

const isSelected = (selected, type, id) => selected?.type === type && String(selected.id) === String(id);

/**
 * A tap on a place or a shared spot opens it, unless a pin or an area is being
 * marked: then it is a tap on the map at that point, so a corner can land
 * inside an existing place.
 */
function spotClick(callbacksRef, spot) {
  return (event) => {
    L.DomEvent.stop(event);
    const callbacks = callbacksRef.current;
    const point = { lat: event.latlng.lat, lon: event.latlng.lng };
    if (callbacks.drawingArea || callbacks.markMode === "area") callbacks.onAreaPoint?.(point);
    else if (callbacks.markMode === "pin") callbacks.onMapPoint?.(point);
    else callbacks.onSelectSpot?.(spot);
  };
}

export function useTeamLayers({
  mapRef,
  layersRef,
  callbacksRef,
  teamButtonsRef,
  places,
  shares,
  draft,
  selected,
  showPlaces,
  markMode,
  sharing,
  myFix,
  now,
}) {
  // Saved places.
  useEffect(() => {
    const { placesLayer } = layersRef.current;
    if (!placesLayer) return;
    placesLayer.clearLayers();
    if (!showPlaces) return;
    for (const place of places) {
      const colour = placeColour(place.colour);
      const chosen = isSelected(selected, "place", place.id);
      const select = spotClick(callbacksRef, { type: "place", id: place.id });
      if (place.kind === "area" && Array.isArray(place.geometry)) {
        L.polygon(latLngsOf(place.geometry), {
          color: colour,
          weight: chosen ? 3 : 2,
          fillColor: colour,
          fillOpacity: chosen ? 0.22 : 0.12,
        })
          .on("click", select)
          .addTo(placesLayer);
      }
      L.marker([Number(place.lat), Number(place.lon)], {
        icon: pinIcon({ colour, label: place.name, selected: chosen, glyph: place.kind === "area" ? "fa-vector-square" : "fa-location-dot" }),
        zIndexOffset: chosen ? 900 : 0,
        keyboard: false,
      })
        .on("click", select)
        .addTo(placesLayer);
    }
  }, [places, selected, showPlaces, layersRef, callbacksRef]);

  // What teammates have shared with me, and my own dot while I share.
  useEffect(() => {
    const { teamLayer } = layersRef.current;
    if (!teamLayer) return;
    teamLayer.clearLayers();
    for (const share of shares) {
      if (share.mine) continue;
      const chosen = isSelected(selected, "share", share.id);
      const select = spotClick(callbacksRef, { type: "share", id: share.id });
      const lat = Number(share.lat);
      const lon = Number(share.lon);
      if (share.kind === "live") {
        const stale = now - new Date(share.position_at).getTime() > LIVE_STALE_MS;
        const accuracy = Number(share.accuracy_m);
        // A wide circle says "somewhere in here", which is the honest answer
        // for a phone indoors. Past a few hundred metres it is just noise.
        if (!stale && accuracy > 15 && accuracy < 500) {
          L.circle([lat, lon], { radius: accuracy, color: PERSON_COLOUR, weight: 1, opacity: 0.4, fillOpacity: 0.08, interactive: false }).addTo(teamLayer);
        }
        const age = stale ? ` · ${timeAgo(share.position_at, { now })}` : "";
        L.marker([lat, lon], {
          icon: personIcon({ label: `${share.sender_name}${age}`, stale, selected: chosen }),
          zIndexOffset: 1000,
          keyboard: false,
        })
          .on("click", select)
          .addTo(teamLayer);
        continue;
      }
      if (Array.isArray(share.geometry)) {
        L.polygon(latLngsOf(share.geometry), {
          color: PLACE_COLOURS.red,
          weight: 2,
          dashArray: "6 5",
          fillOpacity: chosen ? 0.18 : 0.08,
        })
          .on("click", select)
          .addTo(teamLayer);
      }
      L.marker([lat, lon], {
        icon: pinIcon({
          colour: PLACE_COLOURS.red,
          label: share.label || `From ${share.sender_name}`,
          glyph: "fa-share",
          selected: chosen,
          extraClass: "shared",
        }),
        zIndexOffset: chosen ? 900 : 500,
        keyboard: false,
      })
        .on("click", select)
        .addTo(teamLayer);
    }
    if (myFix) {
      L.marker([myFix.lat, myFix.lon], { icon: personIcon({ label: "You", me: true }), interactive: false, keyboard: false }).addTo(teamLayer);
    }
  }, [shares, selected, myFix, now, layersRef, callbacksRef]);

  // The pin just dropped (drag it to adjust), or the area being drawn.
  useEffect(() => {
    const { draftLayer } = layersRef.current;
    if (!draftLayer) return;
    draftLayer.clearLayers();
    if (!draft) return;
    if (draft.kind === "point") {
      const marker = L.marker([draft.lat, draft.lon], {
        icon: pinIcon({ colour: PLACE_COLOURS.red, selected: true, extraClass: "draft" }),
        draggable: true,
        autoPan: true,
        zIndexOffset: 1200,
        keyboard: false,
      });
      marker.on("dragend", () => {
        const { lat, lng } = marker.getLatLng();
        callbacksRef.current.onDraftMove?.({ lat, lon: lng });
      });
      marker.on("click", (event) => {
        L.DomEvent.stop(event);
        callbacksRef.current.onSelectSpot?.({ type: "draft" });
      });
      marker.addTo(draftLayer);
      return;
    }
    const points = latLngsOf(draft.points || []);
    if (points.length >= 3) {
      L.polygon(points, { color: PLACE_COLOURS.red, weight: 2, fillOpacity: 0.15, interactive: !draft.drawing })
        .on("click", (event) => {
          L.DomEvent.stop(event);
          callbacksRef.current.onSelectSpot?.({ type: "draft" });
        })
        .addTo(draftLayer);
    } else if (points.length === 2) {
      L.polyline(points, { color: PLACE_COLOURS.red, weight: 2, interactive: false }).addTo(draftLayer);
    }
    if (draft.drawing) {
      points.forEach((point, index) => {
        const first = index === 0 && points.length >= 3;
        const corner = L.circleMarker(point, {
          radius: first ? 8 : 5,
          color: "#fff",
          weight: 2,
          fillColor: PLACE_COLOURS.red,
          fillOpacity: 1,
          interactive: first,
          bubblingMouseEvents: false,
        });
        // Tapping the first corner again closes the shape.
        if (first) corner.on("click", (event) => {
          L.DomEvent.stop(event);
          callbacksRef.current.onFinishArea?.();
        });
        corner.addTo(draftLayer);
      });
    }
  }, [draft, layersRef, callbacksRef]);

  // Marking: a crosshair cursor, no double-tap zoom stealing a corner, and
  // the button for the mode lit up.
  const drawingArea = Boolean(draft?.drawing);
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const mode = drawingArea ? "area" : markMode;
    map.getContainer().classList.toggle("map-marking", Boolean(mode));
    if (mode) map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
    for (const [key, button] of Object.entries(teamButtonsRef.current || {})) {
      button.classList.toggle("active", key === mode || (key === "share" && sharing));
    }
  }, [markMode, drawingArea, sharing, mapRef, teamButtonsRef]);
}

/** Mark a spot, draw an area, share my location: three buttons under the zoom. */
export function addTeamControls(map, callbacksRef) {
  const buttons = {};
  const Control = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const container = L.DomUtil.create("div", "leaflet-bar map-team-controls");
      const add = (key, icon, label) => {
        const button = L.DomUtil.create("button", "map-utility-btn", container);
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.innerHTML = `<i class="fas ${icon}"></i>`;
        L.DomEvent.on(button, "click", (event) => {
          L.DomEvent.stop(event);
          callbacksRef.current.onTeamControl?.(key);
        });
        buttons[key] = button;
      };
      add("pin", "fa-location-dot", "Mark a spot");
      add("area", "fa-draw-polygon", "Mark an area");
      add("share", "fa-location-arrow", "Share my location");
      L.DomEvent.disableClickPropagation(container);
      return container;
    },
  });
  map.addControl(new Control());
  return buttons;
}
