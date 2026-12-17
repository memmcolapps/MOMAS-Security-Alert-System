// The operations map's layers, built once when the map is created.
import L from "leaflet";
import "leaflet.heat";
import "leaflet.markercluster";
import { DRONE_SVG, RADIO_GLYPH, assetClusterGroup } from "./markers";

export const NIGERIA_BOUNDS = L.latLngBounds([4.3, 2.7], [13.9, 14.7]);

// leaflet.heat 0.2 breaks when the heatmap is switched off: a redraw it had
// already queued, or new incidents arriving while it is off, reach for the
// map it has left. Skip redraws while off; switching it back on draws the
// latest points anyway.
L.HeatLayer.include({
  redraw() {
    if (this._heat && this._map && !this._frame && !this._map._animating) {
      this._frame = L.Util.requestAnimFrame(this._redraw, this);
    }
    return this;
  },
  onRemove(map) {
    L.Util.cancelAnimFrame(this._frame);
    this._frame = null;
    map.getPanes().overlayPane.removeChild(this._canvas);
    map.off("moveend", this._reset, this);
    if (map.options.zoomAnimation) map.off("zoomanim", this._animateZoom, this);
  },
});

/** Creates every layer, adds the ones shown from the start, and returns them all. */
export function createOperationsLayers(map) {
  const incidentLayer = L.markerClusterGroup({ maxClusterRadius: 46 });
  const heatLayer = L.heatLayer([], {
    radius: 28,
    blur: 22,
    maxZoom: 10,
    gradient: { 0.2: "#3399ff", 0.45: "#00bbaa", 0.7: "#ff6600", 1: "#ffb300" },
  });
  const deviceClusterLayer = assetClusterGroup("radio", RADIO_GLYPH);
  // A radio in alarm never clusters - it would disappear into a count at the
  // exact moment someone needs to see where it is.
  const deviceAlertLayer = L.layerGroup();
  // Moving and tracked radios. A marker sliding inside a cluster group is
  // re-clustered on every frame, so anything that animates lives out here.
  const deviceMovingLayer = L.layerGroup();
  const deviceLayer = L.layerGroup([deviceClusterLayer, deviceAlertLayer, deviceMovingLayer]);
  const trailLayer = L.layerGroup();
  const replayLayer = L.layerGroup();
  // Coverage can be thousands of squares; canvas keeps that cheap.
  const coverageLayer = L.layerGroup();
  const coverageRenderer = L.canvas({ padding: 0.3 });
  const sosLayer = L.layerGroup();
  const droneLayer = assetClusterGroup("drone", DRONE_SVG);
  // Shapes and step lines apart, so hovering or panning redraws only the lines.
  const zoneShapeLayer = L.layerGroup();
  const zoneStepLayer = L.layerGroup();
  const geofenceLayer = L.layerGroup([zoneStepLayer, zoneShapeLayer]);
  const followLayer = L.layerGroup();
  // Marked places, what teammates shared, and the pin or area being marked.
  const placesLayer = L.layerGroup();
  const teamLayer = L.layerGroup();
  const draftLayer = L.layerGroup();

  incidentLayer.addTo(map);
  geofenceLayer.addTo(map);
  coverageLayer.addTo(map);
  followLayer.addTo(map);
  trailLayer.addTo(map);
  replayLayer.addTo(map);
  deviceLayer.addTo(map);
  droneLayer.addTo(map);
  placesLayer.addTo(map);
  teamLayer.addTo(map);
  sosLayer.addTo(map);
  draftLayer.addTo(map);

  return {
    incidentLayer,
    heatLayer,
    deviceLayer,
    deviceClusterLayer,
    deviceAlertLayer,
    deviceMovingLayer,
    trailLayer,
    replayLayer,
    coverageLayer,
    coverageRenderer,
    sosLayer,
    droneLayer,
    geofenceLayer,
    zoneShapeLayer,
    zoneStepLayer,
    followLayer,
    placesLayer,
    teamLayer,
    draftLayer,
  };
}

/** The crosshairs button that frames the whole country again. */
export function addRecenterControl(map) {
  const recenter = L.Control.extend({
    options: { position: "topleft" },
    onAdd() {
      const container = L.DomUtil.create("div", "leaflet-bar");
      const button = L.DomUtil.create("button", "map-utility-btn", container);
      button.type = "button";
      button.innerHTML = '<i class="fas fa-crosshairs"></i>';
      L.DomEvent.disableClickPropagation(container);
      L.DomEvent.on(button, "click", (event) => {
        L.DomEvent.stop(event);
        map.fitBounds(NIGERIA_BOUNDS, { padding: [20, 20] });
      });
      return container;
    },
  });
  map.addControl(new recenter());
}
