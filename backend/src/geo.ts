// Distance between two places, for news clustering, geocoding, report matching
// and unusual-place sign-in alarms.
//
// Geofences do NOT use this: geofencing/geometry.ts has its own maths that the
// alarm rules and the console's fence drawing are both built on.

const EARTH_RADIUS_KM = 6371;

/** Great-circle distance in kilometres between two { lat, lon } points. */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}
