// The connection pool every query in this folder goes through.
import { Pool } from "pg";

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://postgres:postgres@localhost:5432/nigeria_security",
  ssl: process.env.DATABASE_URL?.includes("sslmode=require")
    ? { rejectUnauthorized: false }
    : false,
  // pg defaults to 10, shared by every scrape tier, the geofence and SOS
  // pollers and user requests; a long scrape cycle used to queue the UI.
  max: Number(process.env.DATABASE_POOL_MAX) || 20,
});

pool.on("error", (err) => {
  console.error("[DB] Unexpected pool error:", err.message);
});

export async function queryWithRetry(sql: string, params: any[] = []): Promise<any> {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    const msg = err?.message || "";
    if (
      /Connection terminated unexpectedly|Connection terminated|ECONNRESET|ETIMEDOUT/i.test(msg)
    ) {
      console.warn(`[DB] Transient query failure (${msg}); retrying once.`);
      return await pool.query(sql, params);
    }
    throw err;
  }
}
