// Watchlist matching, shared between the analyst routes (manual extract/review)
// and the scrape ingest path so alerts fire automatically as items land.
//
// On ingest there is no request/org context, so matching runs against every
// enabled watchlist (each carries its own organization_id). Newly created
// alerts are emitted on the bus as "osint:alert" for SSE subscribers; we never
// emit on re-matches, so a steady scrape cycle won't spam the same alert.

import { bus } from "../events";
import * as db from "../db";
import { extractEntitiesFromText } from "./entities";

function sourceText(item: any) {
  return [item.description, item.content_text].filter(Boolean).join("\n\n").trim();
}

function itemSearchText(item: any, entities: any[] = []) {
  return [
    item.title,
    item.description,
    item.content_text,
    item.source,
    item.source_type,
    ...entities.map((entity) => entity.value),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function watchlistTerms(queryText: string) {
  return String(queryText || "")
    .split(/[,\n]+|\s+\+\s+/)
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
}

function watchlistMatches(watchlist: any, haystack: string, item: any, terms = watchlistTerms(watchlist.query_text)) {
  if (!terms.length) return null;
  const sourceConfidence = Number(item.confidence_score || 0);
  if (sourceConfidence < Number(watchlist.min_confidence || 0)) return null;

  const hits = terms.filter((term) => haystack.includes(term));
  const ruleType = watchlist.rule_type || "all_terms";
  const matched =
    ruleType === "any_term" ? hits.length > 0 :
    ruleType === "source" ? haystack.includes(String(item.source || "").toLowerCase()) && hits.length > 0 :
    hits.length === terms.length;
  if (!matched) return null;

  const score = Math.min(100, Math.round((hits.length / terms.length) * 60 + Math.min(sourceConfidence, 100) * 0.4));
  return { terms, hits, score };
}

function extractItem(item) {
  const text = sourceText(item) || item.title || "";
  return extractEntitiesFromText(`${item.title || ""}\n${text}`);
}

function prepareWatchlists(watchlists) {
  return watchlists.filter((w) => w.enabled).map((watchlist) => ({
    watchlist, terms: watchlistTerms(watchlist.query_text),
  }));
}

function matchesFor(item, entities, candidates) {
  const haystack = itemSearchText(item, entities);
  const matches = [];
  for (const { watchlist, terms } of candidates) {
    const match = watchlistMatches(watchlist, haystack, item, terms);
    if (!match) continue;
    const alert = {
      watchlist_id: watchlist.id,
      source_item_id: item.id,
      title: item.title,
      reason: `Matched ${watchlist.rule_type || "all_terms"}: ${match.hits.join(", ")}`,
      score: match.score,
    };
    matches.push({ item, watchlist, alert });
  }
  return matches;
}

function publishAlert({ item, watchlist }, alert) {
  if (!alert?.created) return;
  bus.emit("osint:alert", {
    ...alert,
    organization_id: watchlist.organization_id ?? null,
    watchlist_name: watchlist.name,
    watchlist_severity: watchlist.severity,
    source: item.source,
    source_type: item.source_type,
    source_url: item.source_url,
    published_at: item.published_at,
  });
}

/**
 * Extract entities for one source item, match it against watchlists, and
 * upsert alerts. Pass `watchlists` to reuse a preloaded set (batch ingest);
 * otherwise they are loaded for `organizationId` (null = all orgs).
 */
async function runWatchlistMatch(
  item: any,
  { organizationId = null, watchlists = null }: { organizationId?: number | null; watchlists?: any[] | null } = {},
) {
  const extracted = extractItem(item);
  const saved = await db.upsertOsintEntities(item.id, extracted);
  const entities = saved.length ? saved : extracted;
  const candidates = prepareWatchlists(watchlists ?? (await db.listWatchlists({ organizationId })));
  const alerts = [];
  for (const match of matchesFor(item, entities, candidates)) {
    const alert = await db.upsertOsintAlert(match.alert);
    publishAlert(match, alert);
    alerts.push(alert);
  }
  return { entities, alerts };
}

/**
 * Persist scraped source items, then run watchlist matching on the ones that
 * were newly inserted (skipping re-upserts of items we already matched).
 * Drop-in replacement for db.upsertSourceItems — returns the same rows.
 */
async function ingestAndMatch(items: any[]) {
  const rows = await db.upsertSourceItems(items);
  const fresh = rows.filter((row: any) => row && row._inserted !== false);
  if (!fresh.length) return rows;

  let active: any[] = [];
  try {
    const watchlists = await db.listWatchlists({ organizationId: null });
    active = watchlists.filter((w: any) => w.enabled);
  } catch (error) {
    console.error("[OSINT] watchlist load failed during ingest:", error instanceof Error ? error.message : error);
    return rows;
  }
  if (!active.length) return rows;

  const candidates = prepareWatchlists(active);
  // At most 40 entities per report. Bound alerts as well so even large
  // watchlists stay well below PostgreSQL's parameter limit.
  const size = Math.max(1, Math.min(100, Math.floor(5000 / active.length)));
  for (let start = 0; start < fresh.length; start += size) {
    const batch = fresh.slice(start, start + size);
    try {
      const entities = [];
      const matches = [];
      for (const item of batch) {
        const extracted = extractItem(item);
        for (const entity of extracted) entities.push({ ...entity, source_item_id: item.id });
        // Upserting an entity only changes confidence, never its search text.
        for (const match of matchesFor(item, extracted, candidates)) matches.push(match);
      }
      await db.writeOsintEntities(entities);
      for (let i = 0; i < matches.length; i += 5000) {
        const group = matches.slice(i, i + 5000);
        const alerts = await db.upsertOsintAlerts(group.map((m) => m.alert));
        // A listener failure must not suppress later alerts already committed.
        group.forEach((match, index) => {
          try {
            publishAlert(match, alerts[index]);
          } catch (error) {
            console.error("[OSINT] alert delivery failed:", error instanceof Error ? error.message : error);
          }
        });
      }
    } catch (error) {
      // A failed multi-row statement rolls back as a unit. Isolate bad
      // reports on the original path; re-matches never re-emit an alert.
      console.warn("[OSINT] retrying watchlist batch individually:", error instanceof Error ? error.message : error);
      for (const item of batch) {
        try {
          await runWatchlistMatch(item, { watchlists: active });
        } catch (itemError) {
          console.error("[OSINT] watchlist match failed:", itemError instanceof Error ? itemError.message : itemError);
        }
      }
    }
  }
  return rows;
}

export { sourceText, itemSearchText, watchlistTerms, watchlistMatches, runWatchlistMatch, ingestAndMatch };
