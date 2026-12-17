// Distances and directions between two points on the map, for radio movement,
// following an alarm and replay. Points are { lat, lon } in degrees.
//
// Geofences do NOT use these: fence-placement.js has its own flat-earth maths
// and Earth radius that match where the server fires the alarm.

export const EARTH_RADIUS_M = 6_371_000;

export const toRad = (degrees) => (degrees * Math.PI) / 180;
export const toDeg = (radians) => (radians * 180) / Math.PI;

/** Great-circle distance in metres. */
export function distanceMetres(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/**
 * Initial great-circle bearing from a to b, 0–360 degrees from north. Over the
 * distances involved here it is the same as the final bearing, and it is the
 * number you steer by.
 */
export function bearingBetween(a, b) {
  const dLon = toRad(b.lon - a.lon);
  const y = Math.sin(dLon) * Math.cos(toRad(b.lat));
  const x = Math.cos(toRad(a.lat)) * Math.sin(toRad(b.lat)) - Math.sin(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** The point `metres` from `from` along `bearing` degrees. */
export function destinationPoint(from, bearing, metres) {
  const d = metres / EARTH_RADIUS_M;
  const b = toRad(bearing);
  const lat1 = toRad(from.lat);
  const lon1 = toRad(from.lon);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lon2 = lon1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: toDeg(lat2), lon: toDeg(lon2) };
}

const COMPASS_16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const COMPASS_8 = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/**
 * "NNE" for a bearing in degrees, or null without one. 16 points for steering
 * to an alarm; `points: 8` ("NE") for the short labels on moving radios.
 */
export function compassPoint(bearing, { points = 16 } = {}) {
  if (!Number.isFinite(bearing)) return null;
  const names = points === 8 ? COMPASS_8 : COMPASS_16;
  return names[Math.round(bearing / (360 / names.length)) % names.length];
}

/** "850 m", "2.4 km", "38 km". */
export function formatDistance(metres) {
  if (!Number.isFinite(metres)) return "—";
  if (metres < 1000) return `${Math.round(metres)} m`;
  if (metres < 10_000) return `${(metres / 1000).toFixed(1)} km`;
  return `${Math.round(metres / 1000)} km`;
}

/**
 * Square metres inside a ring of [lon, lat] pairs, flat-earth around its first
 * corner: exact enough for a building or a plot of land. The server works the
 * saved figure out the same way (backend team/rules.ts).
 */
export function ringAreaM2(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return 0;
  const metresPerDegree = 111_320;
  const [lon0, lat0] = ring[0];
  const xScale = Math.cos(toRad(lat0)) * metresPerDegree;
  const xy = ring.map(([lon, lat]) => [(lon - lon0) * xScale, (lat - lat0) * metresPerDegree]);
  let twice = 0;
  for (let i = 0; i < xy.length; i += 1) {
    const [x1, y1] = xy[i];
    const [x2, y2] = xy[(i + 1) % xy.length];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/** The average of a ring's corners, as { lat, lon }: an area's own point for links and directions. */
export function ringCentre(ring) {
  const lon = ring.reduce((sum, point) => sum + point[0], 0) / ring.length;
  const lat = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  return { lat, lon };
}
