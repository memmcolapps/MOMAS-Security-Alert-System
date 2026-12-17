// Marked places and sharing with teammates. Who may see what is decided by
// the circle (team/rules.ts); every query here takes one and stays inside it.
import type { Circle } from "../team/rules";
import { pool } from "./pool";

const PLACE_COLUMNS = `
  p.id, p.organization_id, p.unit_id, p.created_by, p.name, p.note, p.colour, p.kind,
  p.lat, p.lon, p.geometry, p.area_m2, p.visibility, p.created_at, p.updated_at,
  creator.name AS created_by_name, unit.name AS unit_name`;

const PLACE_FROM = `
  FROM places p
  LEFT JOIN users creator ON creator.id = p.created_by
  LEFT JOIN organization_units unit ON unit.id = p.unit_id`;

/**
 * Places this person can see: their own in this circle, and the shared ones
 * of their organization (team places only for that team, or a manager).
 * Platform staff see every place that is not private.
 */
export async function listPlaces(circle: Circle, userId: number) {
  const { rows } = await pool.query(
    `SELECT ${PLACE_COLUMNS} ${PLACE_FROM}
      WHERE (p.created_by = $1 AND p.organization_id IS NOT DISTINCT FROM $3::int)
         OR (p.visibility <> 'private' AND (
              $2::boolean
              OR (p.organization_id = $3::int AND (p.visibility = 'org' OR $4::boolean OR p.unit_id = $5::int))
            ))
      ORDER BY p.created_at DESC
      LIMIT 2000`,
    [userId, circle.platform, circle.organizationId, circle.manager, circle.unitId],
  );
  return rows;
}

export async function getPlace(id: number) {
  const { rows } = await pool.query(`SELECT ${PLACE_COLUMNS} ${PLACE_FROM} WHERE p.id = $1`, [id]);
  return rows[0] || null;
}

type PlaceFields = {
  name: string;
  note: string | null;
  colour: string;
  kind: string;
  lat: number;
  lon: number;
  geometry: number[][] | null;
  area_m2: number | null;
  visibility: string;
};

export async function createPlace(circle: Circle, userId: number, place: PlaceFields) {
  const { rows } = await pool.query(
    `INSERT INTO places (organization_id, unit_id, created_by, name, note, colour, kind, lat, lon, geometry, area_m2, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      circle.organizationId,
      circle.unitId,
      userId,
      place.name,
      place.note,
      place.colour,
      place.kind,
      place.lat,
      place.lon,
      place.geometry ? JSON.stringify(place.geometry) : null,
      place.area_m2,
      place.visibility,
    ],
  );
  return getPlace(rows[0].id);
}

/** Name, note, colour and who can see it. The shape stays as marked. */
export async function updatePlace(id: number, place: Pick<PlaceFields, "name" | "note" | "colour" | "visibility">) {
  await pool.query(
    `UPDATE places SET name = $2, note = $3, colour = $4, visibility = $5, updated_at = NOW() WHERE id = $1`,
    [id, place.name, place.note, place.colour, place.visibility],
  );
  return getPlace(id);
}

export async function deletePlace(id: number) {
  await pool.query(`DELETE FROM places WHERE id = $1`, [id]);
}

/** Everyone a person can share with, apart from themselves. */
export async function listTeammates(circle: Circle, userId: number) {
  if (circle.platform) {
    const { rows } = await pool.query(
      `SELECT id, name, email, NULL::int AS unit_id, NULL::text AS unit_name
         FROM users
        WHERE platform_role <> 'none' AND status = 'active' AND id <> $1
        ORDER BY COALESCE(NULLIF(name, ''), email)`,
      [userId],
    );
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, m.unit_id, unit.name AS unit_name
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN organization_units unit ON unit.id = m.unit_id
      WHERE m.organization_id = $1 AND u.status = 'active' AND u.id <> $2
      ORDER BY COALESCE(NULLIF(u.name, ''), u.email)`,
    [circle.organizationId, userId],
  );
  return rows;
}

// Who a share goes to, worked out in the database so a picked id from another
// organization (or a disabled account) is simply dropped.
function recipientsSql(circle: Circle) {
  if (circle.platform) {
    return {
      sql: `SELECT id AS user_id FROM users
             WHERE platform_role <> 'none' AND status = 'active' AND id <> $2
               AND ($3 <> 'people' OR id = ANY($4::int[]))`,
      params: [],
    };
  }
  return {
    sql: `SELECT m.user_id FROM organization_memberships m JOIN users u ON u.id = m.user_id
           WHERE m.organization_id = $5 AND u.status = 'active' AND m.user_id <> $2
             AND ($3 <> 'people' OR m.user_id = ANY($4::int[]))
             AND ($3 <> 'team' OR m.unit_id = $6)`,
    params: [circle.organizationId, circle.unitId],
  };
}

type ShareFields = {
  kind: string;
  audience: string;
  people: number[];
  label: string | null;
  note: string | null;
  place_id: number | null;
  lat: number;
  lon: number;
  accuracy_m: number | null;
  heading: number | null;
  geometry: number[][] | null;
  duration_min: number | null;
};

const SHARE_COLUMNS = `
  s.id, s.organization_id, s.sender_id, s.kind, s.label, s.note, s.place_id, s.lat, s.lon,
  s.accuracy_m, s.heading, s.geometry, s.audience, s.created_at, s.position_at, s.expires_at, s.ended_at,
  COALESCE(NULLIF(sender.name, ''), sender.email) AS sender_name`;

/**
 * Sends a share. Returns it and who got it; null when nobody in the circle
 * matched (everyone picked has left, or the team is just this person).
 * A new live share ends the sender's previous one: one person, one dot.
 */
export async function createShare(circle: Circle, senderId: number, share: ShareFields) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let ended: { id: number; recipientIds: number[] }[] = [];
    if (share.kind === "live") {
      const { rows } = await client.query(
        `WITH ended AS (
           UPDATE team_shares SET ended_at = NOW()
            WHERE sender_id = $1 AND kind = 'live' AND ended_at IS NULL AND expires_at > NOW()
            RETURNING id
         )
         SELECT ended.id, ARRAY(SELECT r.user_id FROM team_share_recipients r WHERE r.share_id = ended.id) AS recipient_ids
           FROM ended`,
        [senderId],
      );
      ended = rows.map((row) => ({ id: Number(row.id), recipientIds: row.recipient_ids.map(Number) }));
    }
    const { rows: inserted } = await client.query(
      `INSERT INTO team_shares (organization_id, sender_id, kind, label, note, place_id, lat, lon, accuracy_m, heading, geometry, audience, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               CASE WHEN $13::int IS NULL THEN NULL ELSE NOW() + make_interval(mins => $13::int) END)
       RETURNING id`,
      [
        circle.organizationId,
        senderId,
        share.kind,
        share.label,
        share.note,
        share.place_id,
        share.lat,
        share.lon,
        share.accuracy_m,
        share.heading,
        share.geometry ? JSON.stringify(share.geometry) : null,
        share.audience,
        share.duration_min,
      ],
    );
    const shareId = Number(inserted[0].id);
    const who = recipientsSql(circle);
    const { rows: recipients } = await client.query(
      `INSERT INTO team_share_recipients (share_id, user_id)
       SELECT $1, user_id FROM (${who.sql}) AS picked
       RETURNING user_id`,
      [shareId, senderId, share.audience, share.people, ...who.params],
    );
    if (!recipients.length) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    const saved = await getShare(shareId);
    return { share: saved, recipientIds: recipients.map((row) => Number(row.user_id)), ended };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function getShare(id: number) {
  const { rows } = await pool.query(
    `SELECT ${SHARE_COLUMNS},
            (SELECT COUNT(*) FROM team_share_recipients r WHERE r.share_id = s.id)::int AS recipient_count
       FROM team_shares s JOIN users sender ON sender.id = s.sender_id
      WHERE s.id = $1`,
    [id],
  );
  return rows[0] || null;
}

/**
 * What is live for this person right now, in one query: spots sent to them in
 * the last day that they have not dismissed, live shares to them still
 * running, and their own live share.
 */
export async function listActiveShares(userId: number) {
  const { rows } = await pool.query(
    `SELECT ${SHARE_COLUMNS},
            (s.sender_id = $1) AS mine,
            CASE WHEN s.sender_id = $1
                 THEN (SELECT COUNT(*) FROM team_share_recipients rr WHERE rr.share_id = s.id)::int
            END AS recipient_count
       FROM team_shares s
       JOIN users sender ON sender.id = s.sender_id
       LEFT JOIN team_share_recipients r ON r.share_id = s.id AND r.user_id = $1
      WHERE s.ended_at IS NULL
        AND (
          (s.kind = 'live' AND s.expires_at > NOW() AND (s.sender_id = $1 OR (r.user_id IS NOT NULL AND r.dismissed_at IS NULL)))
          OR (s.kind = 'spot' AND s.created_at > NOW() - INTERVAL '24 hours' AND r.user_id IS NOT NULL AND r.dismissed_at IS NULL)
        )
      ORDER BY s.created_at DESC
      LIMIT 300`,
    [userId],
  );
  return rows;
}

/**
 * Moves a running live share, if it is this sender's and still running.
 * Returns the new position and who to tell, in the same round trip.
 */
export async function moveLiveShare(id: number, senderId: number, position: { lat: number; lon: number; accuracy_m: number | null; heading: number | null }) {
  const { rows } = await pool.query(
    `WITH moved AS (
       UPDATE team_shares
          SET lat = $3, lon = $4, accuracy_m = $5, heading = $6, position_at = NOW()
        WHERE id = $1 AND sender_id = $2 AND kind = 'live' AND ended_at IS NULL AND expires_at > NOW()
        RETURNING id, lat, lon, accuracy_m, heading, position_at, expires_at
     )
     SELECT moved.*,
            ARRAY(SELECT r.user_id FROM team_share_recipients r WHERE r.share_id = moved.id AND r.dismissed_at IS NULL) AS recipient_ids
       FROM moved`,
    [id, senderId, position.lat, position.lon, position.accuracy_m, position.heading],
  );
  return rows[0] || null;
}

/** Stops the sender's share. Returns who had it, or null if it was not theirs or had already ended. */
export async function endShare(id: number, senderId: number) {
  const { rows } = await pool.query(
    `WITH ended AS (
       UPDATE team_shares SET ended_at = NOW()
        WHERE id = $1 AND sender_id = $2 AND ended_at IS NULL
        RETURNING id
     )
     SELECT ended.id, ARRAY(SELECT r.user_id FROM team_share_recipients r WHERE r.share_id = ended.id) AS recipient_ids
       FROM ended`,
    [id, senderId],
  );
  return rows[0] || null;
}

/** A recipient putting a share away. Only their own copy goes. */
export async function dismissShare(id: number, userId: number) {
  const { rowCount } = await pool.query(
    `UPDATE team_share_recipients SET dismissed_at = NOW() WHERE share_id = $1 AND user_id = $2 AND dismissed_at IS NULL`,
    [id, userId],
  );
  return rowCount > 0;
}
