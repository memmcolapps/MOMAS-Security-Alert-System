import assert from "node:assert/strict";
import test from "node:test";
import { formatDate, formatDateTime, formatDuration, formatSmartTime, formatStopwatch, formatTime, plural, relativeDay, timeAgo } from "./format.js";

// Built from local parts so the test passes in any time zone.
const at = new Date(2026, 11, 3, 14, 5, 9).getTime();

test("dates and times read the same everywhere", () => {
  assert.equal(formatDate(at), "3 Dec 2026");
  assert.equal(formatDate(at, { year: false }), "3 Dec");
  assert.equal(formatTime(at), "14:05");
  assert.equal(formatTime(at, { seconds: true }), "14:05:09");
  assert.equal(formatDateTime(at), "3 Dec 2026, 14:05");
  assert.equal(formatDateTime(at, { year: false, seconds: true }), "3 Dec, 14:05:09");
});

test("missing or bad dates show a dash, or the caller's own word", () => {
  assert.equal(formatDate(null), "—");
  assert.equal(formatDateTime("not a date"), "—");
  assert.equal(formatDate(undefined, { empty: "No date" }), "No date");
  assert.equal(timeAgo(null), null);
});

test("time ago counts down whole units and never says 60 min", () => {
  const ago = (sec, options) => timeAgo(at - sec * 1000, { now: at, ...options });
  assert.equal(ago(5), "5 s ago");
  assert.equal(ago(5, { seconds: false }), "just now");
  assert.equal(ago(61), "1 min ago");
  assert.equal(ago(3599), "59 min ago");
  assert.equal(ago(3600 * 5), "5 h ago");
  assert.equal(ago(86_400 * 2 + 10), "2 d ago");
  assert.equal(ago(-30), "0 s ago", "a clock running ahead is not the future");
});

test("durations", () => {
  assert.equal(formatDuration(45), "45 s");
  assert.equal(formatDuration(312), "5 min");
  assert.equal(formatDuration(3599), "59 min");
  assert.equal(formatDuration(7500), "2 h 5 min");
  assert.equal(formatDuration(7199), "1 h 59 min");
  assert.equal(formatDuration(3600), "1 h");
  assert.equal(formatDuration(90_000), "1 d 1 h");
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(4.23, { precise: true }), "4.2 s");
  assert.equal(formatDuration(312, { precise: true }), "5 min 12 s");
});

test("smart time and relative day", () => {
  assert.equal(formatSmartTime(at - 60_000, { now: at }), "14:04");
  assert.equal(formatSmartTime(at - 2 * 86_400_000, { now: at }), "1 Dec, 14:05");
  assert.equal(relativeDay(at, { now: at }), "Today");
  assert.equal(relativeDay(at - 86_400_000, { now: at }), "Yesterday");
  assert.equal(relativeDay(at - 3 * 86_400_000, { now: at }), "3 d ago");
  assert.equal(relativeDay(at - 10 * 86_400_000, { now: at }), "23 Nov");
});

test("stopwatch and plural", () => {
  assert.equal(formatStopwatch(5), "0:05");
  assert.equal(formatStopwatch(125), "2:05");
  assert.equal(formatStopwatch(3725), "1:02:05");
  assert.equal(plural(1, "radio"), "1 radio");
  assert.equal(plural(3, "person", "people"), "3 people");
});
