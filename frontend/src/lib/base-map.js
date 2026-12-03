/**
 * The setup every Leaflet map in MOMAS shares: where it opens, which basemap
 * it draws, the zoom and scale buttons, and keeping its size in step with its
 * box. Each map then adds only its own layers and behaviour.
 */
import L from "leaflet";
import {
  DARK_TILES,
  IMAGERY_LABEL_TILES,
  IMAGERY_ROAD_TILES,
  LABELLED_BASEMAPS,
  VECTOR_STYLES,
  satelliteLayer,
  vectorBasemapLayer,
} from "./basemaps";

export const NIGERIA_CENTER = [9.0, 8.5];

// map.remove() empties the panes. Checked directly rather than through the
// "unload" event, because a map that calls map.off() first never fires it.
const isRemoved = (map) => !map.getPane("mapPane");

/** Street names under place names, so a town label is never hidden by a road. */
export function imageryLabels(tileOptions = {}) {
  return L.layerGroup([
    L.tileLayer(IMAGERY_ROAD_TILES.url, { ...IMAGERY_ROAD_TILES.options, ...tileOptions }),
    L.tileLayer(IMAGERY_LABEL_TILES.url, { ...IMAGERY_LABEL_TILES.options, ...tileOptions }),
  ]);
}

/**
 * Switches between satellite (with its labels) and the vector basemaps.
 * Vector basemaps are built the first time they are picked, then kept. A pick
 * made while an earlier one is still loading wins.
 */
function basemapSwitcher(map, logLabel) {
  const cache = { satellite: satelliteLayer(L) };
  const labels = imageryLabels();
  let active = null;
  let latest = 0;

  const show = (layer, key) => {
    if (active !== layer) {
      if (active) map.removeLayer(active);
      layer.addTo(map);
      active = layer;
      layer.bringToBack?.();
    }
    // Labels ride above the imagery but stay inside the tile pane, so every
    // marker, cluster and fence still draws over them.
    const wantsLabels = LABELLED_BASEMAPS.has(key);
    if (wantsLabels && !map.hasLayer(labels)) labels.addTo(map);
    else if (!wantsLabels && map.hasLayer(labels)) map.removeLayer(labels);
  };

  return function setBasemap(requested) {
    // An unknown key falls back to satellite *and* its labels, never to bare
    // imagery with nothing named on it.
    const key = Object.hasOwn(VECTOR_STYLES, requested) ? requested : "satellite";
    const ask = ++latest;
    if (cache[key]) return show(cache[key], key);
    vectorBasemapLayer(L, key)
      .then((layer) => {
        cache[key] = layer;
        if (ask === latest && !isRemoved(map)) show(layer, key);
      })
      // No WebGL, or the tile service is unreachable: stay on imagery.
      .catch((error) => {
        console.warn(`[${logLabel}] vector basemap unavailable:`, error);
        if (ask === latest && !isRemoved(map)) show(cache.satellite, "satellite");
      });
  };
}

/**
 * Creates a map in `node`.
 *
 * - basemap: "imagery" (satellite with road and place names), "dark", or
 *   "switchable" (starts on satellite; returns setBasemap to change it).
 * - photoDate / tileOptions: for "imagery" only. Where the photo-date label
 *   goes (false for none), and extra options for its tile layers.
 * - zoomButtons / scale: the corner for each, or false for none.
 * - resize: refit the map whenever its box changes size (it keeps its centre).
 * - Anything else is passed to Leaflet (maxBounds, doubleClickZoom, ...).
 *
 * Returns { map, setBasemap }; setBasemap is only there for "switchable".
 * map.remove() cleans up everything this sets up.
 */
export function createBaseMap(
  node,
  {
    center = NIGERIA_CENTER,
    zoom = 6,
    basemap = "imagery",
    photoDate = "bottomleft",
    tileOptions = {},
    zoomButtons = "bottomright",
    scale = false,
    resize = false,
    logLabel = "Map",
    ...leafletOptions
  } = {},
) {
  const map = L.map(node, { zoomControl: false, maxZoom: 21, ...leafletOptions }).setView(center, zoom);

  let setBasemap;
  if (basemap === "dark") {
    L.tileLayer(DARK_TILES.url, DARK_TILES.options).addTo(map);
  } else if (basemap === "switchable") {
    setBasemap = basemapSwitcher(map, logLabel);
    setBasemap("satellite");
  } else {
    satelliteLayer(L, tileOptions, { photoDate }).addTo(map);
    imageryLabels(tileOptions).addTo(map);
  }

  if (zoomButtons) L.control.zoom({ position: zoomButtons }).addTo(map);
  if (scale) L.control.scale({ position: scale, imperial: false }).addTo(map);

  if (resize) {
    const observer = new window.ResizeObserver(() => {
      if (isRemoved(map)) observer.disconnect();
      else map.invalidateSize({ pan: true, animate: false });
    });
    observer.observe(node);
    map.on("unload", () => observer.disconnect());
  }

  return { map, setBasemap };
}
