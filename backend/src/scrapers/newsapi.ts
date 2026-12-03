import axios from "axios";
import { classifyMany } from "../classifier";
import { looksLikeSecurityIncident } from "../classifier/prefilter";
import * as db from "../db";
import { persistIncident } from "./ingest";
import { stripHtml, urlId } from "./text";
import { daysAgoISO } from "./timing";

// Free tier: 100 req/day. With 30-min scrape cycles (48/day) we use 1 broad
// query per run = 48 req/day, leaving headroom for manual scrapes.
const QUERY =
  'nigeria (attack OR killed OR bomb OR explosion OR kidnap OR abduct OR bandits OR gunmen OR massacre OR terrorism OR shooting OR clash OR ambush OR herdsmen OR communal OR village raid OR hostage)';

function isEnabled() {
  return !!process.env.NEWSAPI_KEY;
}

async function scrapeNewsAPI(daysBack = 2) {
  const key = process.env.NEWSAPI_KEY;
  if (!key) {
    console.log('[NewsAPI] NEWSAPI_KEY not set — skipping');
    return [];
  }

  const from = daysAgoISO(daysBack);
  let raw = [];

  try {
    const params = new URLSearchParams({
      q: QUERY,
      language: 'en',
      sortBy: 'publishedAt',
      from,
      pageSize: '100',
      apiKey: key,
    });
    const resp = await axios.get(`https://newsapi.org/v2/everything?${params}`, {
      timeout: 15000,
    });
    raw = resp.data?.articles || [];
    console.log(`[NewsAPI] Fetched ${raw.length} articles`);
  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    console.warn(`[NewsAPI] Fetch failed: ${msg}`);
    await db.logScrape({ source: 'newsapi', status: 'error', items_found: 0, items_added: 0, error: msg });
    return [];
  }

  // 1. Build candidates from valid articles only
  const candidates = raw
    .filter((a) => a.url && a.title && a.title !== '[Removed]')
    .map((a) => ({
      external_id: urlId("newsapi", a.url),
      title: stripHtml(a.title).slice(0, 500),
      description: stripHtml(a.description || a.content || '').slice(0, 1000),
      date: a.publishedAt?.slice(0, 10) || new Date().toISOString().slice(0, 10),
      source: a.source?.name || 'NewsAPI',
      source_url: a.url,
    }));

  // 2. Pre-filter: must look like a real Nigerian security incident, not commentary
  const prefiltered = candidates.filter((c) =>
    looksLikeSecurityIncident(c.title, c.description),
  );

  // 3. Skip already-stored articles (no wasted Groq calls)
  const knownIds = await db.existingExternalIds(prefiltered.map((c) => c.external_id));
  const processedIds = await db.existingProcessedSourceItemIds(prefiltered.map((c) => c.external_id));
  // The same article often came in already through the publisher's own RSS
  // feed (Punch); classifying it again only makes a duplicate to review.
  const seenElsewhere = await db.processedSourceUrls(prefiltered.map((c) => c.source_url));
  const newItems = prefiltered.filter(
    (c) =>
      !knownIds.has(c.external_id) &&
      !processedIds.has(c.external_id) &&
      !seenElsewhere.has(db.articleUrl(c.source_url)),
  );

  console.log(
    `[NewsAPI] ${raw.length} fetched → ${prefiltered.length} pass prefilter → ${newItems.length} new`,
  );

  if (!newItems.length) {
    await db.logScrape({ source: 'newsapi', status: 'ok', items_found: raw.length, items_added: 0, error: null });
    return [];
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
      source: item.source,
      source_url: item.source_url,
      source_type: 'newsapi',
      published_at: item.date,
    });
    // Attached to another outlet's report of the same event counts as added;
    // folded into a matching incident does not.
    if (outcome.status === 'inserted' || outcome.linked) added++;
    else if (outcome.status === 'merged') {
      console.log(`[NewsAPI] Merged into existing incident #${outcome.incidentId}: ${item.title.slice(0, 60)}…`);
    }
  }

  console.log(`[NewsAPI] Done. added=${added}`);
  await db.logScrape({
    source: 'newsapi',
    status: classificationFailed ? 'error' : 'ok',
    items_found: raw.length,
    items_added: added,
    error: classificationFailed ? `${classificationFailed} item(s) could not be classified` : null,
  });
  return [{ found: raw.length, added }];
}

const isNewsAPIEnabled = isEnabled;

export { scrapeNewsAPI, isNewsAPIEnabled };
