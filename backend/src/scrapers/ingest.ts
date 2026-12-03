// Shared incident persistence: fingerprint-merge into an existing incident
// when one matches, otherwise insert a new row. Every scraper goes through
// mergeOrInsert, so the dedup rule lives in one place. Sources whose report
// is located from the classifier's answer use persistIncident on top of it;
// structured sources (GDELT, ReliefWeb, HAPI) and RSS build their own row.

import {
  buildFingerprint,
  fingerprintsMatch,
} from "../classifier/fingerprint";
import { locateReport } from "../geocoder";
import * as db from "../db";

/**
 * Fold one report into the incident it duplicates, or insert it as new.
 *
 * `match` is what the fingerprint compares and the candidates are searched
 * by (date, state, type, title, description); `merge` is what a merge adds to
 * the existing incident; `incident` is the row to insert when nothing
 * matches. They are separate because sources legitimately differ: a source
 * may match on one state and store a more precise one.
 *
 * Returns { status, incidentId, linked? }:
 * - "merged": folded into a matching incident; with `linked`, the insert
 *   found another outlet's report of the same event and attached to it.
 * - "inserted": a new incident.
 * - "needs_review": stored as a report but not published.
 */
async function mergeOrInsert({ match, merge, incident }) {
  const fp = buildFingerprint(match);
  const matches = await db.findMatchingIncidents({ date: match.date, state: match.state, type: match.type });

  for (const existing of matches) {
    const existingFp = buildFingerprint({
      date: existing.date.toISOString().slice(0, 10),
      state: existing.state,
      type: existing.type,
      title: existing.title,
      description: existing.description,
    });
    if (fingerprintsMatch(fp, existingFp)) {
      const merged = await db.mergeIntoIncident(existing.id, merge);
      if (merged) return { status: "merged", incidentId: existing.id };
      break;
    }
  }

  const inserted = await db.insertIncident(incident);
  if (!inserted) return { status: "needs_review", incidentId: null };
  // Another outlet's report of this event was already an incident; this one
  // was attached to it as more evidence.
  if (inserted.linked) return { status: "merged", incidentId: inserted.id, linked: true };
  return { status: "inserted", incidentId: inserted.id };
}

/**
 * Persist one classified incident, located from the classifier's answer.
 * `result` is a positive classifier output (is_security_incident === true).
 */
async function persistIncident({
  result,
  title,
  description,
  date,
  external_id,
  source,
  source_url,
  source_type,
  published_at = null,
  approval_status = null,
  approved_by = null,
  // Backfills only: judge the report as of this moment instead of now.
  assessed_at = null,
}) {
  const { type, fatalities, victims, severity } = result;
  const fullText = `${title} ${description}`;

  // Prefer the classifier's extracted location; body text can contain
  // off-article place names that hijack first-match geocoding.
  const locText = result.location_text || "";
  const { geo, state } = locateReport({ locationText: locText, fullText, title });

  return mergeOrInsert({
    match: { date, state, type, title, description },
    merge: {
      source,
      source_url,
      fatalities,
      victims,
      verification_status: approval_status === "human_approved" ? "human_approved" : result.verification_status,
    },
    incident: {
      external_id,
      title: title.slice(0, 500),
      description: description.slice(0, 2000),
      date,
      location: geo
        ? geo.matched.charAt(0).toUpperCase() + geo.matched.slice(1)
        : state || "Nigeria",
      state,
      lat: geo?.lat ?? null,
      lon: geo?.lon ?? null,
      type,
      severity,
      fatalities,
      victims,
      source,
      source_url,
      source_type,
      verified: 0,
      claimed_location: result.location_text || null,
      event_date_confirmed: Boolean(result.date),
      verification_status: result.verification_status || "unavailable",
      published_at: published_at || date,
      source_item_external_id: external_id.replace(/^osint:/, ""),
      approval_status,
      approved_by,
      assessed_at,
    },
  });
}

export { mergeOrInsert, persistIncident };
