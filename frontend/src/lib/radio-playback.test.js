import assert from "node:assert/strict";
import test from "node:test";
import { GUESS, PLAYBACK, addPoints, buildPath, createTrack, followTrack, newestPoint, sampleTrack } from "./radio-playback.js";
import { distanceMetres } from "./geo.js";

const M = 1 / 111_320;
const BASE = { lat: 6.784, lon: 3.422 };
const T0 = Date.parse("2026-10-29T09:00:00Z");

const pt = (northM, eastM, sec) => ({
  lat: BASE.lat + northM * M,
  lon: BASE.lon + (eastM * M) / Math.cos((BASE.lat * Math.PI) / 180),
  t: T0 + sec * 1000,
});

// A walk north at 1.4 m/s, one point every 5s.
const walk = (fromSec, toSec, startNorth = 0) => {
  const points = [];
  for (let sec = fromSec; sec <= toSec; sec += 5) points.push(pt(startNorth + (sec - fromSec) * 1.4, 0, sec));
  return points;
};

test("a still radio's drift never becomes movement", () => {
  const raw = [];
  for (let sec = 0; sec <= 300; sec += 5) raw.push(pt(Math.sin(sec) * 15, Math.cos(sec) * 15, sec));
  const path = buildPath(raw);
  assert.equal(path.length, 1);
  const track = createTrack();
  addPoints(track, raw, T0 + 330_000);
  for (let sec = 0; sec <= 300; sec += 7) assert.equal(sampleTrack(track, T0 + sec * 1000).moving, false);
});

test("a lone excursion past the jitter threshold is not followed", () => {
  const raw = [pt(0, 0, 0), pt(3, 0, 5), pt(40, 0, 10), pt(2, 0, 15), pt(1, 0, 20)];
  assert.equal(buildPath(raw).length, 1);
});

test("walking plays back smoothly through the points, at walking pace", () => {
  const raw = [pt(0, 0, 0), pt(1, 0, 30), pt(0, 0, 60), ...walk(65, 185)];
  const track = createTrack();
  addPoints(track, raw, T0 + 200_000);
  const samples = [];
  // Up to the last point taken, where playback correctly comes to rest.
  for (let sec = 90; sec < 180; sec += 1) samples.push(sampleTrack(track, T0 + sec * 1000));
  assert.ok(samples.every((sample) => sample.moving), "moving the whole way");
  for (const sample of samples) assert.ok(Math.abs(sample.bearing) < 2 || Math.abs(sample.bearing - 360) < 2);
  const speeds = samples.map((sample) => sample.speedMs);
  assert.ok(Math.min(...speeds) > 0.8 && Math.max(...speeds) < 2.5, `pace ${Math.min(...speeds)}..${Math.max(...speeds)}`);
  // Never jumps backwards, never leaps forward.
  for (let i = 1; i < samples.length; i += 1) {
    const step = (samples[i].lat - samples[i - 1].lat) / M;
    assert.ok(step >= -0.01 && step < 4, `step ${step} m at ${i}`);
  }
});

test("seeking in either direction uses the last fix at a timestamp, even with duplicates", () => {
  const path = [pt(0, 0, 0), pt(50, 0, 5), pt(60, 0, 5), pt(110, 0, 10)];
  const track = { path };
  assert.equal(sampleTrack(track, T0 + 10_000).moving, false);
  assert.equal(sampleTrack(track, T0 + 5000).lat, path[2].lat);
  assert.equal(sampleTrack(track, T0 + 2500).lat, (path[0].lat + path[1].lat) / 2);
  assert.equal(sampleTrack(track, T0 + 7500).lat, (path[2].lat + path[3].lat) / 2);
  assert.equal(sampleTrack(track, T0).moving, false);
});

test("setting off after standing still does not smear the move over the wait", () => {
  const still = [];
  for (let sec = 0; sec <= 120; sec += 5) still.push(pt(0, 0, sec));
  const track = createTrack();
  addPoints(track, [...still, ...walk(125, 200, 7)], T0 + 220_000);
  const waiting = sampleTrack(track, T0 + 100_000);
  assert.equal(waiting.moving, false);
  // Within a few metres: the first steps nudge the resting point a little.
  assert.ok(Math.abs(waiting.lat - BASE.lat) < 5 * M, "still at the start until it leaves");
});

test("a long silence is a jump: the pin waits, then appears", () => {
  const track = createTrack();
  addPoints(track, [pt(0, 0, 0), pt(0, 0, 5), pt(400, 0, 400), pt(401, 0, 405)], T0 + 420_000);
  const during = sampleTrack(track, T0 + 200_000);
  assert.ok(Math.abs(during.lat - BASE.lat) < 1e-7);
  assert.equal(during.moving, false);
  assert.ok(Math.abs(sampleTrack(track, T0 + 402_000).lat - (BASE.lat + 400 * M)) < 2 * M);
});

test("one bad fix in the middle of a walk is dropped", () => {
  const raw = walk(0, 60);
  raw.splice(6, 0, { ...pt(3000, 0, 32) });
  const path = buildPath(raw);
  assert.ok(path.every((point) => point.lat < BASE.lat + 200 * M));
});

test("the delay follows how far behind this radio's batches arrive", () => {
  const track = createTrack();
  assert.equal(track.delayMs, PLAYBACK.defaultDelayMs);
  // Batches of 4 points every 20s: the oldest point in each is ~20s old on arrival.
  for (let batch = 0; batch < 6; batch += 1) {
    const end = batch * 20;
    addPoints(track, [pt(0, 0, end - 15), pt(0, 0, end - 10), pt(0, 0, end - 5), pt(0, 0, end)], T0 + (end + 2) * 1000);
  }
  assert.ok(track.delayMs >= 17_000 && track.delayMs <= 24_000, `delay ${track.delayMs}`);
});

test("backfilled points do not set the delay", () => {
  const track = createTrack();
  addPoints(track, walk(0, 60), T0 + 600_000, { live: false });
  assert.equal(track.delayMs, PLAYBACK.defaultDelayMs);
  assert.equal(newestPoint(track).t, T0 + 60_000);
});

test("duplicate points are ignored", () => {
  const track = createTrack();
  assert.equal(addPoints(track, walk(0, 20), T0 + 30_000), true);
  assert.equal(addPoints(track, walk(0, 20), T0 + 31_000), false);
  assert.equal(track.raw.length, 5);
});

// ── Guessing while a moving radio sends nothing ─────────────────────────────

// Driving north at 25 m/s, a point every 3 s, for `toSec` seconds.
const driveNorth = (toSec) => {
  const points = [];
  for (let sec = 0; sec <= toSec; sec += 3) points.push(pt(sec * 25, 0, sec));
  return points;
};
const northOf = (sample) => (sample.lat - BASE.lat) / M;

test("a moving vehicle that goes quiet carries on at its heading, at 75% of its speed", () => {
  const track = createTrack();
  addPoints(track, driveNorth(60), T0, { live: false });
  const sample = sampleTrack(track, T0 + 90_000); // 30 s after its last point
  assert.equal(sample.guessing, true);
  // A short silence is a connectivity blip: moving as normal, not marked.
  assert.equal(sample.estimated, false);
  assert.ok(sample.moving);
  // 60 s at 25 m/s, then 30 s guessed at 18.75 m/s.
  assert.ok(Math.abs(northOf(sample) - (60 * 25 + 30 * 25 * GUESS.speedFactor)) < 30, `north ${northOf(sample)}`);
  assert.ok(Math.abs(sample.speedMs - 25 * GUESS.speedFactor) < 1);
});

test("a guess running past GUESS.markAfterSec is marked as estimated", () => {
  const track = createTrack();
  addPoints(track, driveNorth(60), T0, { live: false });
  assert.equal(sampleTrack(track, T0 + (60 + GUESS.markAfterSec - 5) * 1000).estimated, false);
  assert.equal(sampleTrack(track, T0 + (60 + GUESS.markAfterSec + 5) * 1000).estimated, true);
});

test("the guess stops after GUESS.maxSec and the pin goes back to the last real point", () => {
  const track = createTrack();
  addPoints(track, driveNorth(60), T0, { live: false });
  const sample = sampleTrack(track, T0 + (60 + GUESS.maxSec + 5) * 1000);
  assert.ok(!sample.guessing);
  assert.ok(Math.abs(northOf(sample) - 60 * 25) < 5);
});

test("a radio standing still is not guessed forward", () => {
  const track = createTrack();
  // Walked in, then stood still for a minute sending drift.
  const points = [...walk(0, 60)];
  for (let sec = 65; sec <= 120; sec += 5) points.push(pt(84 + (sec % 2 ? 3 : -3), 2, sec));
  addPoints(track, points, T0, { live: false });
  const sample = sampleTrack(track, T0 + 150_000);
  assert.ok(!sample.guessing);
});

test("slower than walking pace is not guessed", () => {
  const track = createTrack();
  const points = [];
  for (let sec = 0; sec <= 120; sec += 10) points.push(pt(sec * 0.5 + (sec >= 60 ? 30 : 0), 0, sec));
  addPoints(track, points, T0, { live: false });
  const sample = sampleTrack(track, T0 + 150_000);
  assert.ok(!sample?.guessing);
});

test("when points return, the pin zips from the guess to the real position in GUESS.correctMs", () => {
  const track = createTrack();
  addPoints(track, driveNorth(60), T0, { live: false });
  // Showing the guess 40 s into the gap.
  let now = T0 + 100_000;
  const guess = followTrack(track, now, now);
  assert.equal(guess.guessing, true);
  // The vehicle actually turned east; its points arrive after a 150 s silence.
  const after = [];
  for (let sec = 210; sec <= 240; sec += 3) after.push(pt(60 * 25 + 500, (sec - 210) * 25, sec));
  addPoints(track, after, T0 + 241_000);
  now = T0 + 215_000;
  const first = followTrack(track, now, now);
  assert.ok(!first.guessing);
  // The first frame still starts from the guess: a zip, not a teleport.
  assert.ok(distanceMetres(first, guess) < 1, "starts from the guess");
  // Most of the way there within a quarter of the time.
  const quarter = now + GUESS.correctMs / 4;
  const early = followTrack(track, quarter, quarter);
  const missM = distanceMetres(guess, sampleTrack(track, now));
  assert.ok(distanceMetres(early, sampleTrack(track, quarter)) < missM * 0.5, "fast at the start");
  const later = now + GUESS.correctMs + 20;
  const settled = followTrack(track, later, later);
  assert.ok(distanceMetres(settled, sampleTrack(track, later)) < 1, "on the real path");
});

test("data back within a minute: the pin is on the real path in under half a second", () => {
  const track = createTrack();
  addPoints(track, driveNorth(60), T0, { live: false });
  // Quiet for 30 s; the pin keeps going, not marked.
  let shown = null;
  for (let sec = 60; sec <= 90; sec += 1) shown = followTrack(track, T0 + sec * 1000, T0 + sec * 1000);
  assert.equal(shown.guessing, true);
  assert.equal(shown.estimated, false);
  // It really slowed down, so the guess is ahead; the points for those 30 s arrive.
  const real = [];
  for (let sec = 63; sec <= 120; sec += 3) real.push(pt(60 * 25 + (sec - 60) * 12, 0, sec));
  addPoints(track, real, T0 + 121_000);
  const back = T0 + 90_500;
  followTrack(track, back, back); // the frame that notices the real points
  const done = back + GUESS.correctMs + 20;
  const onPath = followTrack(track, done, done);
  assert.ok(distanceMetres(onPath, sampleTrack(track, done)) < 1);
  assert.ok(GUESS.correctMs <= 500);
});
