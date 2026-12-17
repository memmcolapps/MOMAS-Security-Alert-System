import L from "leaflet";
import { useEffect, useRef, useState } from "react";
import { createBaseMap } from "../lib/base-map";
import { hideZoneNamesWhenFar } from "../lib/zone-colours";
import { NIGERIA_BOUNDS, addRecenterControl, createOperationsLayers } from "./operations-map/layers";
import { useOverlayLayers } from "./operations-map/use-overlay-layers";
import { useRadioLayer } from "./operations-map/use-radio-layer";
import { useReplayLayer } from "./operations-map/use-replay-layer";
import { useZoneLayers } from "./operations-map/use-zone-layers";
import { addTeamControls, useTeamLayers } from "./operations-map/use-team-layers";

const NO_IDS = new Set();
const NO_SOS_TRAILS = {};

/**
 * The live operations map. This file creates the map and holds what its parts
 * share; each kind of thing drawn on it lives in operations-map/.
 */
export function OperationsMap({
  incidents,
  devices,
  locations,
  sosAlerts = [],
  sosRadioIds = NO_IDS,
  sosTrails = NO_SOS_TRAILS,
  drones = [],
  geofences = [],
  zoneAlarms = [],
  fenceSteps = "auto",
  activeLayers,
  basemap,
  onIncidentFocus,
  onRadioSelect,
  followLine,
  focusTarget,
  trackedRadioId = null,
  trackPaused = false,
  trail = [],
  radioTracks = null,
  radioFilter = "all",
  onRadioStatuses,
  replay = null,
  replayTime = null,
  coverage = null,
  onTrackRadio,
  onTrackPause,
  onTrackedMotion,
  places = [],
  shares = [],
  draft = null,
  selectedSpot = null,
  markMode = null,
  sharingLocation = false,
  myFix = null,
  now = 0,
  onMapPoint,
  onAreaPoint,
  onFinishArea,
  onDraftMove,
  onSelectSpot,
  onTeamControl,
}) {
  const mapNode = useRef(null);
  const mapRef = useRef(null);
  const layersRef = useRef({});
  // One entry per radio on the map, kept across refreshes so a pin can move
  // rather than be torn down and redrawn: { marker, fix, motion, layer, ... }.
  const radiosRef = useRef(new Map());
  const frameRef = useRef(null);
  const trackRef = useRef({ id: null, paused: false, lastCheck: 0 });
  const callbacksRef = useRef({});
  const trailRef = useRef(trail);
  const teamButtonsRef = useRef({});
  callbacksRef.current = {
    onRadioSelect,
    onTrackRadio,
    onTrackPause,
    onTrackedMotion,
    onRadioStatuses,
    onMapPoint,
    onAreaPoint,
    onFinishArea,
    onDraftMove,
    onSelectSpot,
    onTeamControl,
    markMode,
    drawingArea: Boolean(draft?.drawing),
  };
  const filterRef = useRef(radioFilter);
  filterRef.current = radioFilter;
  trackRef.current.id = trackedRadioId;
  trackRef.current.paused = trackPaused;
  trailRef.current = trail;
  // Which zone is clicked or under the pointer, and the map's zoom and view,
  // decide which step lines show.
  const [zoneFocus, setZoneFocus] = useState(null);
  const [zoneHover, setZoneHover] = useState(null);
  const [zoneView, setZoneView] = useState({ zoom: 6, bounds: null });

  useEffect(() => {
    if (!mapNode.current || mapRef.current) return;

    const { map, setBasemap } = createBaseMap(mapNode.current, {
      basemap: "switchable",
      zoomButtons: "topleft",
      scale: "bottomleft",
      maxBounds: NIGERIA_BOUNDS.pad(0.2),
      maxBoundsViscosity: 0.85,
    });

    const layers = createOperationsLayers(map);
    addRecenterControl(map);
    teamButtonsRef.current = addTeamControls(map, callbacksRef);

    layersRef.current = { setBasemap, ...layers };
    mapRef.current = map;
    hideZoneNamesWhenFar(map);
    const syncView = () => setZoneView({ zoom: map.getZoom(), bounds: map.getBounds() });
    map.on("moveend", syncView);
    syncView();
    // A click on empty map puts a clicked zone's lines away again. While
    // marking, it drops the pin or adds the area's next corner instead.
    map.on("click", (event) => {
      const callbacks = callbacksRef.current;
      if (callbacks.drawingArea || callbacks.markMode === "area") {
        callbacks.onAreaPoint?.({ lat: event.latlng.lat, lon: event.latlng.lng });
        return;
      }
      if (callbacks.markMode === "pin") {
        callbacks.onMapPoint?.({ lat: event.latlng.lat, lon: event.latlng.lng });
        return;
      }
      setZoneFocus(null);
    });
    // Right-click, or press and hold on a touch screen: drop a pin there.
    map.on("contextmenu", (event) => {
      const callbacks = callbacksRef.current;
      if (callbacks.drawingArea) return;
      callbacks.onMapPoint?.({ lat: event.latlng.lat, lon: event.latlng.lng });
    });

    // Grabbing the map means the operator wants to look somewhere else; the
    // camera stops chasing the tracked radio until they ask it to.
    map.on("dragstart", () => {
      if (trackRef.current.id && !trackRef.current.paused) callbacksRef.current.onTrackPause?.();
    });
    map.on("popupopen", (event) => {
      const button = event.popup.getElement()?.querySelector("[data-track-radio]");
      if (!button) return;
      L.DomEvent.on(button, "click", (click) => {
        L.DomEvent.stop(click);
        callbacksRef.current.onTrackRadio?.(button.dataset.trackRadio);
        map.closePopup(event.popup);
      });
    });

    const radios = radiosRef.current;
    return () => {
      if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      radios.clear();
      const node = mapNode.current;
      try {
        map.off();
        map.remove();
      } catch (error) {
        console.warn("[Map] Leaflet cleanup skipped:", error);
      }
      if (node) {
        node.replaceChildren();
        delete node._leaflet_id;
      }
      mapRef.current = null;
      layersRef.current = {};
    };
  }, []);

  useEffect(() => {
    layersRef.current.setBasemap?.(basemap);
  }, [basemap]);

  // Each layer's hook runs after the map is created above, so on the first
  // render its layers are already there.
  useZoneLayers({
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
  });
  useRadioLayer({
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
  });
  useReplayLayer({ mapRef, layersRef, replay, replayTime });
  useTeamLayers({
    mapRef,
    layersRef,
    callbacksRef,
    teamButtonsRef,
    places,
    shares,
    draft,
    selected: selectedSpot,
    showPlaces: activeLayers?.places !== false,
    markMode,
    sharing: sharingLocation,
    myFix,
    now,
  });
  useOverlayLayers({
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
  });

  return <div ref={mapNode} className="ops-map" />;
}
