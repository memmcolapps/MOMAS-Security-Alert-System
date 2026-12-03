// Every date, time, duration and count the app shows as text goes through
// here, so the same thing always reads the same way on every page.
//
// Dates and times are always en-GB ("3 Dec 2026, 14:05"), whatever language
// the browser is set to: an operator on a US-set laptop and one on a phone see
// the same text. Units are written with a space: 45 s, 5 min, 3 h, 2 d.

const LOCALE = "en-GB";
const EMPTY = "—";

function toDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "3 Dec 2026". Options: `year` (default true), `weekday` ("Wed 3 Dec"), `month` ("short" | "long"). */
export function formatDate(value, { year = true, weekday = false, month = "short", empty = EMPTY } = {}) {
  const date = toDate(value);
  if (!date) return empty;
  return date.toLocaleDateString(LOCALE, {
    ...(weekday ? { weekday: "short" } : {}),
    day: "numeric",
    month,
    ...(year ? { year: "numeric" } : {}),
  });
}

/** "14:05", or "14:05:09" with `seconds`. */
export function formatTime(value, { seconds = false, empty = EMPTY } = {}) {
  const date = toDate(value);
  if (!date) return empty;
  return date.toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
}

/** "3 Dec 2026, 14:05". Options: `year` (default true), `seconds`. */
export function formatDateTime(value, { year = true, seconds = false, empty = EMPTY } = {}) {
  const date = toDate(value);
  if (!date) return empty;
  return `${formatDate(date, { year })}, ${formatTime(date, { seconds })}`;
}

/** Just the time for today ("14:05"), otherwise the day too ("3 Dec, 14:05"). */
export function formatSmartTime(value, { now = Date.now(), empty = EMPTY } = {}) {
  const date = toDate(value);
  if (!date) return empty;
  if (date.toDateString() === new Date(now).toDateString()) return formatTime(date);
  return formatDateTime(date, { year: false });
}

/**
 * "12 s ago", "5 min ago", "3 h ago", "2 d ago". Returns null for a missing or
 * bad value so callers can say "Never" or similar. With `seconds: false`
 * anything under a minute is "just now", for text that does not re-render
 * every second.
 */
export function timeAgo(value, { now = Date.now(), seconds = true } = {}) {
  const date = toDate(value);
  if (!date) return null;
  const sec = Math.max(0, Math.round((now - date.getTime()) / 1000));
  if (sec < 60) return seconds ? `${sec} s ago` : "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} h ago`;
  return `${Math.floor(sec / 86_400)} d ago`;
}

/** "Today", "Yesterday", "3 d ago", then the date ("3 Dec"). */
export function relativeDay(value, { now = Date.now() } = {}) {
  const date = toDate(value);
  if (!date) return "";
  const days = Math.floor((now - date.getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} d ago`;
  return formatDate(date, { year: false });
}

/**
 * How long something took or has lasted, from seconds: "45 s", "5 min",
 * "2 h 5 min", "3 d 4 h". `precise` keeps more detail for measurements:
 * "4.2 s" under ten seconds and "5 min 12 s" under an hour.
 */
export function formatDuration(seconds, { precise = false, empty = EMPTY } = {}) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return empty;
  const sec = Math.max(0, Number(seconds));
  if (sec < 60) return precise && sec < 10 ? `${sec.toFixed(1)} s` : `${Math.floor(sec)} s`;
  // Whole units, counted down, so 59 min 59 s is "59 min" and never "60 min".
  const total = Math.floor(sec);
  if (total < 3600) {
    const rest = total % 60;
    return precise && rest ? `${Math.floor(total / 60)} min ${rest} s` : `${Math.floor(total / 60)} min`;
  }
  if (total < 86_400) {
    const min = Math.floor((total % 3600) / 60);
    return min ? `${Math.floor(total / 3600)} h ${min} min` : `${Math.floor(total / 3600)} h`;
  }
  const hours = Math.floor((total % 86_400) / 3600);
  return hours ? `${Math.floor(total / 86_400)} d ${hours} h` : `${Math.floor(total / 86_400)} d`;
}

/** A running timer: "0:05", "2:05", "1:02:05". */
export function formatStopwatch(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** "1 radio", "3 radios", plural(2, "person", "people") → "2 people". */
export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}
