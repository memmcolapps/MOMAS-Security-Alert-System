import { expect, test } from "bun:test";
import { pool } from "../db/pool";
import { bus } from "../events";
import { ingestAndMatch } from "./matcher";

test("batched ingest preserves source and alert order and skips re-matches", async () => {
  const original = pool.query;
  const published: any[] = [];
  const receive = (a) => published.push([a.source_item_id, a.organization_id, a.watchlist_name]);
  bus.on("osint:alert", receive);
  const ids = new Map();
  const writes: number[] = [];
  // Reverse RETURNING rows to ensure the code matches keys, not array offsets.
  pool.query = (async (sql: string, params: any[]) => {
    const rows = [];
    if (sql.includes("INSERT INTO source_items")) {
      const batch = new Set();
      for (let i = 0; i < params.length; i += 10) {
        const external_id = params[i];
        expect(batch.has(external_id)).toBe(false);
        batch.add(external_id);
        const fresh = !ids.has(external_id);
        if (fresh) ids.set(external_id, ids.size + 1);
        rows.push({ external_id, id: ids.get(external_id), title: params[i + 3], _inserted: fresh });
      }
    } else if (sql.includes("FROM osint_watchlists")) {
      return { rows: [
        { id: 3, enabled: true, query_text: "Police", name: "A", organization_id: 5 },
        { id: 1, enabled: true, query_text: "Lagos", name: "B", organization_id: 2 },
        { id: 2, enabled: false, query_text: "Lagos", name: "Disabled" },
      ] };
    } else if (sql.includes("INSERT INTO osint_entities")) {
      writes.push(params.length / 4);
    } else if (sql.includes("INSERT INTO osint_alerts")) {
      for (let i = 0; i < params.length; i += 5) {
        rows.push({ watchlist_id: params[i], source_item_id: params[i + 1], created: true });
      }
    } else throw new Error("Unexpected query");
    return { rows: rows.reverse() };
  }) as any;
  try {
    const items = ["a", "b", "a", "c"].map((external_id) => ({ external_id, title: "Lagos police" }));
    const saved = await ingestAndMatch(items);
    expect(saved.map((r) => r.id)).toEqual([1, 2, 1, 3]);
    await ingestAndMatch(items);
    expect(writes).toEqual([6]);
    expect(published).toEqual([
      [1, 5, "A"], [1, 2, "B"], [2, 5, "A"], [2, 2, "B"], [3, 5, "A"], [3, 2, "B"],
    ]);
  } finally {
    pool.query = original;
    bus.off("osint:alert", receive);
  }
});
