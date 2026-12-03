// Small time helpers the news-API scrapers share.

/** The calendar date n days ago, as YYYY-MM-DD (UTC), for an API's from-date. */
export function daysAgoISO(n: number) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

/** Wait, e.g. to stay polite between calls to the same API. */
export function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
