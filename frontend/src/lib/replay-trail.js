import { pathIndexAt } from "./radio-playback.js";

// Keep the settled part in a separate Leaflet line so that moving the head
// doesn't reproject the whole shift. The two lines share one endpoint.
const BLOCK = 128;

export function routePieces(path, first = 0, last = path.length - 1, here = null) {
  const pieces = [];
  let piece = [];
  for (let index = first; index <= last; index += 1) {
    const point = path[index];
    if (point.jump && piece.length) {
      pieces.push(piece);
      piece = [];
    }
    piece.push([point.lat, point.lon]);
  }
  const next = path[last + 1];
  if (here && piece.length && next && !next.jump) piece.push([here.lat, here.lon]);
  if (piece.length) pieces.push(piece);
  return pieces;
}

export function updateTrail(trail, path, t, here, since = -Infinity) {
  const last = pathIndexAt(path, t);
  // A ten-minute tail is already short and its start changes on every seek.
  const cut = since === -Infinity && last > 0 ? Math.floor(last / BLOCK) * BLOCK : 0;
  if (cut !== trail.cut) {
    if (cut || trail.cut) trail.history.setLatLngs(cut ? routePieces(path, 0, cut) : []);
    trail.cut = cut;
  }
  let first = cut;
  if (since !== -Infinity) {
    // Include all fixes exactly on the cutoff, even with duplicate timestamps.
    first = pathIndexAt(path, since) + 1;
    while (first > 0 && path[first - 1].t === since) first -= 1;
  }
  trail.tip.setLatLngs(routePieces(path, first, last, here));
}
