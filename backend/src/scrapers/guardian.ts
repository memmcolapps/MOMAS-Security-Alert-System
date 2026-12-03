import axios from "axios";
import { classifyMany } from "../classifier";
import { looksLikeSecurityIncident } from "../classifier/prefilter";
import * as db from "../db";
import { persistIncident } from "./ingest";
import { urlId } from "./text";
import { daysAgoISO, delay } from "./timing";

// Guardian API is free with no hard rate limit — run multiple focused queries.
// Each targets a different incident type so results don't heavily overlap.
const QUERIES = [
  'nigeria attack killed soldiers gunmen',
  'nigeria kidnap abduct hostage ransom',
  'boko haram ISWAP attack nigeria',
  'nigeria bomb explosion blast IED',
  'nigeria bandit massacre violence',
  'nigeria ambush village raid gunmen',
  'nigeria herdsmen farmers clash killed',
  'plateau benue kaduna zamfara attack killed',
];

const QUERY_DELAY_MS = 1500; // polite pause between calls

function isEnabled() {
  return !!process.env.GUARDIAN_API_KEY;
}

async function fetchQuery(query, fromDate, apiKey) {
  const params = new URLSearchParams({
    q: query,
    'api-key': apiKey,
    'show-fields': 'headline,bodyText,trailText',
    'order-by': 'newest',
    'page-size': '50',
    'from-date': fromDate,
  });
  const resp = await axios.get(
    `https://content.guardianapis.com/search?${params}`,
    { timeout: 15000 },
  );
  return resp.data?.response?.results || [];
}

async function scrapeGuardian(daysBack = 2) {
  const key = process.env.GUARDIAN_API_KEY;
  if (!key) {
    console.log('[Guardian] GUARDIAN_API_KEY not set — skipping');
    return [];
  }

  const fromDate = daysAgoISO(daysBack);
  const allResults = [];

  for (const query of QUERIES) {
    let articles = [];
    try {
      articles = await fetchQuery(query, fromDate, key);
      console.log(`[Guardian] "${query}": ${articles.length} articles`);
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      // A rejected key fails every query the same way. Say so once, plainly,
      // and stop, rather than logging six identical errors every run.
      if (err.response?.status === 401 || /unauthori[sz]ed/i.test(msg)) {
        console.warn('[Guardian] GUARDIAN_API_KEY was rejected — get a new key at open-platform.theguardian.com/access');
        await db.logScrape({ source: 'guardian', status: 'error', items_found: 0, items_added: 0, error: 'API key rejected' });
        break;
      }
      console.warn(`[Guardian] Query failed ("${query}"): ${msg}`);
      await db.logScrape({ source: `guardian:${query.slice(0, 40)}`, status: 'error', items_found: 0, items_added: 0, error: msg });
      await delay(QUERY_DELAY_MS);
      continue;
    }

    // 1. Build candidates — prefer bodyText > trailText for richer context
    const candidates = articles
      .filter((a) => a.webUrl && (a.fields?.headline || a.webTitle))
      .map((a) => {
        const title = (a.fields?.headline || a.webTitle || '').trim();
        const body = (a.fields?.bodyText || a.fields?.trailText || '').slice(0, 1000);
        return {
          external_id: urlId("guardian", a.webUrl),
          title: title.slice(0, 500),
          description: body,
          date: a.webPublicationDate?.slice(0, 10) || new Date().toISOString().slice(0, 10),
          source_url: a.webUrl,
        };
      });

    // 2. Pre-filter: block political reactions, require security + Nigeria signal
    const prefiltered = candidates.filter((c) =>
      looksLikeSecurityIncident(c.title, c.description),
    );

    // 3. Skip already-stored articles
    const knownIds = await db.existingExternalIds(prefiltered.map((c) => c.external_id));
    const processedIds = await db.existingProcessedSourceItemIds(prefiltered.map((c) => c.external_id));
    const newItems = prefiltered.filter((c) => !knownIds.has(c.external_id) && !processedIds.has(c.external_id));

    console.log(
      `[Guardian] "${query}": ${prefiltered.length} pass prefilter, ${newItems.length} new`,
    );

    if (!newItems.length) {
      await db.logScrape({ source: `guardian:${query.slice(0, 40)}`, status: 'ok', items_found: articles.length, items_added: 0, error: null });
      await delay(QUERY_DELAY_MS);
      continue;
    }

    // 4. LLM classification
    const classifications = await classifyMany(
      newItems.map((i) => ({ title: i.title, description: i.description, publishedAt: i.date })),
    );

    let added = 0;
    let classificationFailed = 0;
    for (let i = 0; i < newItems.length; i++) {
      const item = newItems[i];
      const result = classifications[i];
      if (!result) {
        classificationFailed++;
        continue;
      }
      if (!result.is_security_incident) continue;

      const outcome = await persistIncident({
        result,
        title: item.title,
        description: item.description,
        date: result.date || item.date,
        external_id: item.external_id,
        source: 'The Guardian',
        source_url: item.source_url,
        source_type: 'guardian',
        published_at: item.date,
      });
      // Attached to another outlet's report of the same event counts as added;
      // folded into a matching incident does not.
      if (outcome.status === 'inserted' || outcome.linked) added++;
      else if (outcome.status === 'merged') {
        console.log(`[Guardian] Merged into existing incident #${outcome.incidentId}: ${item.title.slice(0, 60)}…`);
      }
    }

    console.log(`[Guardian] "${query}": added=${added}`);
    await db.logScrape({
      source: `guardian:${query.slice(0, 40)}`,
      status: classificationFailed ? 'error' : 'ok',
      items_found: articles.length,
      items_added: added,
      error: classificationFailed ? `${classificationFailed} item(s) could not be classified` : null,
    });
    allResults.push({ query, found: articles.length, added });
    await delay(QUERY_DELAY_MS);
  }

  const totalAdded = allResults.reduce((s, r) => s + r.added, 0);
  console.log(`[Guardian] Done. Total new: ${totalAdded}`);
  return allResults;
}

const isGuardianEnabled = isEnabled;

export { scrapeGuardian, isGuardianEnabled };
