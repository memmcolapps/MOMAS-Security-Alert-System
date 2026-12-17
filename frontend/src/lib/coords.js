// Writing coordinates for people: copying, linking and opening them elsewhere.
// Points are { lat, lon } in degrees.

/** "9.07650, 7.39860". Five decimals is about a metre, as precise as a phone's GPS. */
export function formatDecimal(lat, lon) {
  return `${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)}`;
}

function dms(value, positive, negative) {
  const abs = Math.abs(value);
  let degrees = Math.floor(abs);
  let minutes = Math.floor((abs - degrees) * 60);
  let seconds = Math.round(((abs - degrees) * 60 - minutes) * 60 * 10) / 10;
  // 59.96" rounds to 60.0": carry it rather than print it.
  if (seconds >= 60) {
    seconds = 0;
    minutes += 1;
  }
  if (minutes >= 60) {
    minutes = 0;
    degrees += 1;
  }
  return `${degrees}°${String(minutes).padStart(2, "0")}'${seconds.toFixed(1).padStart(4, "0")}"${value < 0 ? negative : positive}`;
}

/** `9°04'35.4"N 7°23'55.0"E`, as paper maps and many GPS units write it. */
export function formatDms(lat, lon) {
  return `${dms(Number(lat), "N", "S")} ${dms(Number(lon), "E", "W")}`;
}

export const COORD_FORMATS = ["decimal", "dms"];

export function formatCoords(lat, lon, format = "decimal") {
  return format === "dms" ? formatDms(lat, lon) : formatDecimal(lat, lon);
}

/** "9.0765,7.3986" or "9.0765,7.3986,17" from a link, or null. */
export function parseAt(value) {
  const parts = String(value || "").split(",").map((part) => Number(part.trim()));
  const [lat, lon, zoom] = parts;
  if (parts.length < 2 || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon, zoom: Number.isFinite(zoom) ? Math.min(19, Math.max(3, Math.round(zoom))) : null };
}

/**
 * A link that opens the map at this spot. A saved place's id rides along, so
 * a teammate who can see it gets its name and note; anyone else still lands
 * on the right spot.
 */
export function spotLink({ lat, lon, placeId = null }, origin = window.location.origin) {
  const query = new URLSearchParams({ at: `${Number(lat).toFixed(6)},${Number(lon).toFixed(6)},17` });
  if (placeId) query.set("place", String(placeId));
  return `${origin}/?${query.toString().replaceAll("%2C", ",")}`;
}

/** Turn-by-turn in whatever maps app the phone has, from where it is now. */
export function directionsUrl({ lat, lon }) {
  return `https://www.google.com/maps/dir/?api=1&destination=${Number(lat).toFixed(6)},${Number(lon).toFixed(6)}`;
}

/** Copies text, falling back to a hidden field for browsers without the clipboard API (or on plain http). */
export async function copyText(text) {
  try {
    if (window.navigator.clipboard && window.isSecureContext) {
      await window.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the old way.
  }
  const field = window.document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  window.document.body.appendChild(field);
  field.select();
  let copied = false;
  try {
    copied = window.document.execCommand("copy");
  } catch {
    copied = false;
  }
  field.remove();
  return copied;
}
