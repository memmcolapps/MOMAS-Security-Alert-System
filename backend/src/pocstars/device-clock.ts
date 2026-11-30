// Some devices keep their clock in the wrong time zone. TK100 vehicle trackers
// ship set to China time and stamp every point 8 hours ahead. The map plays a
// radio's points by those stamps, so a tracker living 8 hours in the future
// never moves.
//
// A point cannot be taken after it reached the server, so a stamp well ahead
// of when it arrived is a clock offset. It is taken off in whole quarter hours,
// which covers every real time zone and leaves the real gaps between points
// alone.

const QUARTER_HOUR_MS = 15 * 60_000;
// Server clocks may differ by a few seconds; a minute ahead is not an offset.
const TOLERANCE_MS = 60_000;

/**
 * The device's time with any time-zone offset removed. `receivedMs` is when the
 * point reached the radio server (or this server).
 *
 * A point is taken before it is uploaded, so the stamp sits at most one offset
 * ahead, less however long the upload took. Rounding up to the next quarter
 * hour recovers the offset for uploads up to ~14 minutes late.
 */
export function correctDeviceTime(observedMs: number, receivedMs: number) {
  if (!Number.isFinite(observedMs) || !Number.isFinite(receivedMs)) return observedMs;
  const ahead = observedMs - receivedMs;
  if (ahead <= TOLERANCE_MS) return observedMs;
  const offset = Math.ceil((ahead - TOLERANCE_MS) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  return observedMs - offset;
}
