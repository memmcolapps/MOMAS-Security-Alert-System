// Turning scraped HTML into plain text, and stable ids for scraped articles.

/** Decode the HTML entities news feeds use: &amp;, &#8217;, &#x2019;, &nbsp;... */
function decodeEntities(str: string | null | undefined) {
  return (str || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

/** HTML to one line of plain text: tags dropped, entities decoded, spaces squeezed. */
export function stripHtml(html: string | null | undefined) {
  return decodeEntities((html || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * "guardian:aHR0cHM6Ly93..." for an article URL. These ids are stored, and
 * re-scraping the same article must give the same id, so the format must not
 * change.
 */
export function urlId(prefix: string, url: string | null | undefined) {
  return `${prefix}:${Buffer.from(url || "").toString("base64").slice(0, 40)}`;
}
