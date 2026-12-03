// Radio position history: every GPS point, trails, replay and coverage.
import { pool, queryWithRetry } from "./pool";

/** Store new radio fixes. A fix already stored for that GPS time is skipped. */
export async function insertRadioPositions(rows) {
  if (!rows.length) return;
  const vals = [];
  const tuples = rows.map((row) => {
    vals.push(row.device_id, row.lat, row.lon, row.observed_at, row.received_at);
    const n = vals.length;
    return `($${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
  });
  await pool.query(
    `INSERT INTO radio_positions (device_id, lat, lon, observed_at, received_at)
     VALUES ${tuples.join(", ")}
     ON CONFLICT (device_id, observed_at) DO NOTHING`,
    vals,
  );
}

/** The newest stored fix per radio, so a restart does not make every fix look new. */
export async function latestRadioPositions() {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (device_id) device_id, lat, lon, observed_at, received_at
       FROM radio_positions
      ORDER BY device_id, observed_at DESC`,
  );
  return rows;
}

/** One radio's fixes since a moment, oldest first. */
export async function listRadioTrack(deviceId, since) {
  const { rows } = await pool.query(
    `SELECT lat, lon, observed_at, received_at
       FROM radio_positions
      WHERE device_id = $1 AND received_at >= $2
      ORDER BY observed_at ASC
      LIMIT 5000`,
    [deviceId, since],
  );
  return rows;
}

/**
 * Several radios' fixes since a moment, in one query, oldest first, with at
 * most about `maxPoints` per radio. One limit across every radio kept the
 * oldest rows, so with many alarmed radios the newest part of each route -
 * the part that matters - was the part cut. Each radio keeps its last
 * `RECENT_FULL` fixes in full and every n-th fix before that.
 */
export const RECENT_FULL = 120;

export async function listRadioTracks(deviceIds, since, maxPoints = 600) {
  const { rows } = await pool.query(
    `SELECT device_id, lat, lon, observed_at, received_at
       FROM (
         SELECT device_id, lat, lon, observed_at, received_at,
                row_number() OVER (PARTITION BY device_id ORDER BY observed_at DESC) AS age_rank,
                count(*) OVER (PARTITION BY device_id) AS total
           FROM radio_positions
          WHERE device_id = ANY($1) AND received_at >= $2
       ) ranked
      WHERE age_rank <= $3
         OR age_rank % GREATEST(1, CEIL((total - $3)::numeric / GREATEST(1, $4 - $3)))::int = 0
      ORDER BY device_id, observed_at ASC`,
    [deviceIds, since, RECENT_FULL, maxPoints],
  );
  return rows;
}

/** One radio's fixes taken between two moments, for replaying a shift. */
export async function listRadioTrackBetween(deviceId, from, to) {
  const { rows } = await pool.query(
    `SELECT lat, lon, observed_at
       FROM radio_positions
      WHERE device_id = $1 AND observed_at >= $2 AND observed_at <= $3
      ORDER BY observed_at ASC
      LIMIT 25000`,
    [deviceId, from, to],
  );
  return rows;
}

/**
 * Every radio that reported between two moments: how many fixes, when, where
 * on average, and how far apart its fixes spread (metres, the larger of the
 * north-south and east-west extent). The spread is what tells a radio that
 * went somewhere from one that sat on a desk drifting. deviceIds null means
 * every radio.
 */
export async function radioReplaySummary(deviceIds, from, to) {
  const { rows } = await pool.query(
    `SELECT device_id, count(*)::int AS fixes,
            min(observed_at) AS first_at, max(observed_at) AS last_at,
            avg(lat) AS lat, avg(lon) AS lon,
            111320 * greatest(max(lat) - min(lat), (max(lon) - min(lon)) * cos(radians(avg(lat)))) AS extent_m
       FROM radio_positions
      WHERE observed_at >= $1 AND observed_at <= $2 AND ($3::text[] IS NULL OR device_id = ANY($3::text[]))
      GROUP BY device_id`,
    [from, to, deviceIds],
  );
  return rows;
}

/**
 * Fixes for several radios between two moments, thinned to at most one per
 * radio per bucketSec, oldest first. A day of 3-second fixes is more than a
 * browser needs to draw a route; one every 15-30 s still follows the roads.
 */
export async function radioReplayTracks(deviceIds, from, to, bucketSec) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (device_id, floor(extract(epoch FROM observed_at) / $4))
            device_id, lat, lon, observed_at
       FROM radio_positions
      WHERE observed_at >= $1 AND observed_at <= $2 AND device_id = ANY($3::text[])
      ORDER BY device_id, floor(extract(epoch FROM observed_at) / $4), observed_at
      LIMIT 200000`,
    [from, to, deviceIds, bucketSec],
  );
  return rows;
}

/**
 * Where radios have been: fixes since a moment, binned into a grid of roughly
 * cellM-metre squares, with when each square was last visited and by how many
 * radios. deviceIds null means every radio.
 */
export async function radioCoverage(deviceIds, since, cellDeg) {
  const { rows } = await pool.query(
    `SELECT floor(lat / $3)::bigint AS gy, floor(lon / $3)::bigint AS gx,
            count(*)::int AS fixes, count(DISTINCT device_id)::int AS radios,
            max(observed_at) AS last_at
       FROM radio_positions
      WHERE observed_at >= $1 AND ($2::text[] IS NULL OR device_id = ANY($2::text[]))
      GROUP BY 1, 2
      LIMIT 20000`,
    [since, deviceIds, cellDeg],
  );
  return rows;
}

/** Reports waiting for review, newest first, for grouping into events. */
export async function listReviewQueue(organizationId = null) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM source_items
      WHERE status = 'needs_review'
        AND created_at > NOW() - INTERVAL '60 days'
        AND ($1::int IS NULL OR organization_id IS NULL OR organization_id = $1)
      ORDER BY created_at DESC
      LIMIT 1000`,
    [organizationId],
  );
  return rows;
}

/** Recent fixes for many radios at once, so a map that opens can start playing. */
export async function listRecentRadioPoints(deviceIds, since) {
  const { rows } = await pool.query(
    `SELECT device_id, lat, lon, observed_at
       FROM radio_positions
      WHERE received_at >= $1 AND ($2::text[] IS NULL OR device_id = ANY($2::text[]))
      ORDER BY observed_at ASC
      LIMIT 20000`,
    [since, deviceIds],
  );
  return rows;
}

export async function pruneRadioPositions(before) {
  const { rowCount } = await pool.query("DELETE FROM radio_positions WHERE received_at < $1", [before]);
  return rowCount;
}
