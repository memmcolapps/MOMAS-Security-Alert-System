// Smooth playback of a radio's GPS points.
//
// Handsets take a point every 3s but upload them in batches every 15-30s. Drawn
// as they arrive, a pin would sit still and then dart through a batch. So each
// radio is played back a little behind real time - about one batch gap - which
// means there is always a next point to move toward, and the pin moves through
// the real points at the pace they were taken. Uber does the same.
//
// The delay is also what lets noise be filtered properly: a point that drifts
// away from a still radio is only treated as movement once the point after it
// agrees, and by the time the pin gets there, that next point has arrived.

import { MOTION, bearingBetween, destinationPoint, distanceMetres } from "./radio-motion.js";

// When a moving radio or vehicle goes quiet (a dropped upload, a patch with no
// coverage), its pin carries on at the speed and heading it had, instead of
// stopping and then jumping when the next batch lands. The guess is marked as
// such on the map, and the pin slides onto the real path when points return.
export const GUESS = {
  // Guess this long past the last real point; after that the pin goes back to
  // where the radio was last really seen.
  maxSec: 120,
  // A short silence is a connectivity blip, and the pin just keeps moving as
  // normal. Only a guess running longer than this is marked as estimated.
  markAfterSec: 60,
  // Slower than walking pace is drift, not travel.
  minSpeedMs: 1,
  // A quiet radio is guessed at three quarters of the speed it last had, so a
  // guess that turns out wrong strays less far.
  speedFactor: 0.75,
  // Speed and heading come from about this much of the path before it went quiet.
  lookbackSec: 20,
  // How long the pin takes to slide from a guess onto the real position: at
  // least correctMs, longer for a bigger miss (about correctSpeedMs of
  // catching up), so returning data reads as the pin easing, not jumping.
  correctMs: 3000,
  correctSpeedMs: 20,
  correctMaxMs: 8000,
  // When the guess ran ahead of a radio that really slowed down, the pin waits
  // for the real position to catch up rather than sliding backwards - at most
  // this long, then it slides. Only when the real position is on the line it
  // was guessed along (sideways off it by under holdOffLineM, or under a third
  // of the way back); a radio that turned off is slid onto, not waited for.
  holdMaxMs: 60_000,
  holdOffLineM: 40,
};

export const PLAYBACK = {
  // Used until a radio's own batch rhythm has been measured.
  defaultDelayMs: 30_000,
  minDelayMs: 6_000,
  maxDelayMs: 45_000,
  // Head-room on top of the measured batch lag, so the pin rarely catches up
  // with the newest point and has to stop.
  marginMs: 2_000,
  // A shrinking delay pulls the pin forward; at most this much per batch.
  shrinkPerBatchMs: 2_000,
  lagSamples: 20,
  keepMs: 15 * 60_000,
};

// Points averaged into a still radio's resting position: about 40-60 s of points.
const STILL_WINDOW = 12;

export function createTrack() {
  return { raw: [], path: [], lags: [], delayMs: PLAYBACK.defaultDelayMs, lastArrivalMs: null };
}

function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function speedBetween(a, b) {
  const sec = (b.t - a.t) / 1000;
  return sec > 0 ? distanceMetres(a, b) / sec : Infinity;
}

/**
 * The points worth moving through, from every raw point. Drift around a still
 * radio is dropped, a lone spike is dropped, a long gap or an impossible speed
 * becomes a jump, and a radio that sets off after standing still gets a
 * departure point so the move is not smeared across the time it stood there.
 */
export function buildPath(raw) {
  const path = [];
  let anchor = null;
  let prev = null;
  let lastStillT = null;
  // While a radio stands still its pin sits at the centre of its drift, not on
  // whichever point came first: measured from an edge of the cloud, ordinary
  // drift reaches twice as far and starts to look like a step.
  let still = [];
  const settle = (point) => {
    still = [point];
  };
  for (let index = 0; index < raw.length; index += 1) {
    const point = raw[index];
    if (!anchor) {
      anchor = point;
      prev = point;
      lastStillT = point.t;
      settle(point);
      path.push({ ...point, jump: false });
      continue;
    }
    const next = raw[index + 1];
    const gapSec = (point.t - prev.t) / 1000;
    if (speedBetween(prev, point) > MOTION.maxSpeedMs) {
      // Far from the point before and the point after: one bad fix.
      if (next && speedBetween(point, next) > MOTION.maxSpeedMs && speedBetween(prev, next) <= MOTION.maxSpeedMs) continue;
    }
    if (gapSec > MOTION.maxGlideGapSec || speedBetween(prev, point) > MOTION.maxSpeedMs) {
      path.push({ ...point, jump: true });
      anchor = point;
      prev = point;
      lastStillT = point.t;
      settle(point);
      continue;
    }
    prev = point;
    const distance = distanceMetres(anchor, point);
    const last = path[path.length - 1];
    const before = path[path.length - 2];
    const moving =
      before &&
      !last.jump &&
      distanceMetres(before, last) >= MOTION.minStepM &&
      point.t - last.t <= MOTION.stopAfterSec * 1000;
    if (distance < (moving ? MOTION.minStepM : MOTION.jitterM)) {
      if (!moving && distance < MOTION.jitterM * 0.6) {
        // The centre is the average of roughly the last minute of nearby
        // points, so it settles in the middle of the drift. Points further out
        // are left out: they may be a radio setting off, and must not drag its
        // resting place along behind it.
        lastStillT = point.t;
        still.push(point);
        if (still.length > STILL_WINDOW) still.shift();
        const centre = {
          lat: still.reduce((sum, p) => sum + p.lat, 0) / still.length,
          lon: still.reduce((sum, p) => sum + p.lon, 0) / still.length,
        };
        anchor = { ...anchor, ...centre };
        Object.assign(last, centre);
      }
      continue;
    }
    if (!moving) {
      // Starting to move has to be confirmed by the next point. With no next
      // point yet, wait: the playback delay means it is usually on its way.
      if (!next) break;
      // A real step carries on: the next point is further out, the same way.
      // Drift lands anywhere around the centre, often no further than before.
      const agrees =
        distanceMetres(anchor, next) > distance &&
        Math.abs(((bearingBetween(anchor, point) - bearingBetween(anchor, next) + 540) % 360) - 180) <= 45;
      if (!agrees) continue;
      if (lastStillT != null && lastStillT > anchor.t) path.push({ ...anchor, t: lastStillT, jump: false });
    }
    path.push({ ...point, jump: false });
    anchor = point;
    settle(point);
  }
  return path;
}

/**
 * Adds points to a radio's track. `live` points came off the stream as they
 * landed, so their arrival time says how far behind real time this radio's
 * batches run; backfilled points say nothing about that.
 */
export function addPoints(track, points, arrivalMs, { live = true } = {}) {
  const known = new Set(track.raw.map((point) => point.t));
  let added = 0;
  for (const point of points) {
    const t = Number(point.t);
    const lat = Number(point.lat);
    const lon = Number(point.lon);
    if (!Number.isFinite(t) || !Number.isFinite(lat) || !Number.isFinite(lon) || known.has(t)) continue;
    known.add(t);
    track.raw.push({ lat, lon, t });
    added += 1;
    if (live) {
      track.lags.push(arrivalMs - t);
      if (track.lags.length > PLAYBACK.lagSamples) track.lags.shift();
    }
  }
  if (!added) return false;
  track.raw.sort((a, b) => a.t - b.t);
  const newest = track.raw[track.raw.length - 1].t;
  track.raw = track.raw.filter((point) => point.t >= newest - PLAYBACK.keepMs);
  track.path = buildPath(track.raw);
  if (live) {
    track.lastArrivalMs = arrivalMs;
    if (track.lags.length) {
      const target = Math.min(
        PLAYBACK.maxDelayMs,
        Math.max(PLAYBACK.minDelayMs, percentile(track.lags, 0.9) + PLAYBACK.marginMs),
      );
      track.delayMs = target >= track.delayMs ? target : Math.max(target, track.delayMs - PLAYBACK.shrinkPerBatchMs);
    }
  }
  return true;
}

/**
 * How the radio was travelling when it reached path[index]: speed and heading
 * over the last stretch of path before it, or null if it was not travelling.
 */
function travelInto(path, index) {
  const end = path[index];
  if (index < 1 || end.jump) return null;
  // Still moving at the end: the last step was a real step, recently.
  const before = path[index - 1];
  if (distanceMetres(before, end) < MOTION.minStepM || end.t - before.t > MOTION.stopAfterSec * 1000) return null;
  let start = before;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (path[i + 1].jump) break;
    start = path[i];
    if (end.t - path[i].t >= GUESS.lookbackSec * 1000) break;
  }
  const sec = (end.t - start.t) / 1000;
  if (sec <= 0) return null;
  const speedMs = distanceMetres(start, end) / sec;
  if (speedMs < GUESS.minSpeedMs || speedMs > MOTION.maxSpeedMs) return null;
  return { speedMs, bearing: bearingBetween(start, end) };
}

/** A guessed position elapsedMs after path[index], or null when there is no guess to make. */
function guessFrom(path, index, elapsedMs) {
  if (elapsedMs <= 0 || elapsedMs > GUESS.maxSec * 1000) return null;
  const travel = travelInto(path, index);
  if (!travel) return null;
  const speedMs = travel.speedMs * GUESS.speedFactor;
  const at = destinationPoint(path[index], travel.bearing, speedMs * (elapsedMs / 1000));
  return {
    lat: at.lat,
    lon: at.lon,
    moving: true,
    bearing: travel.bearing,
    speedMs,
    guessing: true,
    estimated: elapsedMs > GUESS.markAfterSec * 1000,
  };
}

/** Where the radio was at renderT, and how it was moving. */
export function sampleTrack(track, renderT) {
  const path = track.path;
  if (!path.length) return null;
  if (renderT <= path[0].t) return { lat: path[0].lat, lon: path[0].lon, moving: false, bearing: null, speedMs: 0 };
  for (let index = 0; index < path.length - 1; index += 1) {
    const a = path[index];
    const b = path[index + 1];
    if (renderT >= b.t) continue;
    // A jump is not a path: the radio went quiet. While it was travelling, keep
    // it going for a while; otherwise hold where it was last seen, then appear.
    if (b.jump) return guessFrom(path, index, renderT - a.t) ?? { lat: a.lat, lon: a.lon, moving: false, bearing: null, speedMs: 0 };
    const f = (renderT - a.t) / (b.t - a.t);
    const step = distanceMetres(a, b);
    const moving = step >= MOTION.minStepM;
    return {
      lat: a.lat + (b.lat - a.lat) * f,
      lon: a.lon + (b.lon - a.lon) * f,
      moving,
      bearing: moving ? bearingBetween(a, b) : null,
      speedMs: moving ? step / ((b.t - a.t) / 1000) : 0,
    };
  }
  const last = path[path.length - 1];
  // Past the end of the path. Only a guess when the radio really has gone
  // quiet: newer points the path is still holding back (a still radio's drift,
  // a step not yet confirmed) mean it is reporting, just not travelling.
  const newest = track.raw[track.raw.length - 1];
  if (newest && renderT > newest.t && newest.t - last.t <= 10_000) {
    const guess = guessFrom(path, path.length - 1, renderT - last.t);
    if (guess) return guess;
  }
  return { lat: last.lat, lon: last.lon, moving: false, bearing: null, speedMs: 0 };
}

/** Metres `point` lies ahead of `origin` along `bearing` (negative: behind). */
function alongTrackM(origin, bearing, point) {
  const north = (point.lat - origin.lat) * 111_320;
  const east = (point.lon - origin.lon) * 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  const b = (bearing * Math.PI) / 180;
  return east * Math.sin(b) + north * Math.cos(b);
}

/** Metres `point` lies to the side of the line through `origin` along `bearing`. */
function offLineM(origin, bearing, point) {
  const north = (point.lat - origin.lat) * 111_320;
  const east = (point.lon - origin.lon) * 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  const b = (bearing * Math.PI) / 180;
  return Math.abs(east * Math.cos(b) - north * Math.sin(b));
}

/** The real position is behind the guess, on the line it was guessed along. */
function waitsFor(at, bearing, sample) {
  const behind = -alongTrackM(at, bearing, sample);
  return behind > 0 && offLineM(at, bearing, sample) <= Math.max(GUESS.holdOffLineM, behind / 3);
}

/** Slide from `from` onto the real path, longer for a bigger miss. */
function startCorrection(track, from, sample, nowMs) {
  const missM = distanceMetres(from, sample);
  const durationMs = Math.min(GUESS.correctMaxMs, Math.max(GUESS.correctMs, (missM / GUESS.correctSpeedMs) * 1000));
  track.correction = { dLat: from.lat - sample.lat, dLon: from.lon - sample.lon, from: nowMs, durationMs };
}

/**
 * sampleTrack for drawing, frame after frame. When a guess ends - real points
 * arrived, or it ran out - the pin slides from the guess onto the real
 * position instead of jumping there. `nowMs` is the
 * frame's clock; each track remembers what it last showed.
 */
export function followTrack(track, renderT, nowMs) {
  const sample = sampleTrack(track, renderT);
  if (!sample) return sample;
  const shown = track.shown;
  if (shown?.guessing && !sample.guessing) {
    // Ahead on the line it was guessed along: wait there for the real
    // position to come level, instead of sliding back to it.
    const ahead = shown.bearing != null && waitsFor(shown, shown.bearing, sample);
    track.hold = ahead ? { at: { lat: shown.lat, lon: shown.lon }, bearing: shown.bearing, from: nowMs } : null;
    if (!ahead) startCorrection(track, shown, sample, nowMs);
  } else if (sample.guessing) {
    track.correction = null;
    track.hold = null;
  }
  const hold = track.hold;
  if (hold) {
    if (alongTrackM(hold.at, hold.bearing, sample) < 0 && nowMs - hold.from < GUESS.holdMaxMs) {
      const out = { ...sample, lat: hold.at.lat, lon: hold.at.lon, moving: false, speedMs: 0 };
      track.shown = out;
      return out;
    }
    // Level with the pin (or waited long enough): ease off whatever sideways
    // difference is left, then follow the real path.
    track.hold = null;
    startCorrection(track, hold.at, sample, nowMs);
  }
  let out = sample;
  const correction = track.correction;
  if (correction) {
    const f = Math.min(1, (nowMs - correction.from) / correction.durationMs);
    if (f >= 1) {
      track.correction = null;
    } else {
      const left = 1 - f * f * (3 - 2 * f);
      out = { ...sample, lat: sample.lat + correction.dLat * left, lon: sample.lon + correction.dLon * left };
    }
  }
  track.shown = out;
  return out;
}

/** The newest point received, whatever playback is showing. */
export function newestPoint(track) {
  return track.raw.length ? track.raw[track.raw.length - 1] : null;
}
