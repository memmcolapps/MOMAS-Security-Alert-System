import { Hono } from "hono";
import { serveStatic, upgradeWebSocket, websocket } from "hono/bun";
import { env } from "./config";
import * as db from "./db";
import alertsRouter from "./routes/alerts";
import authRouter from "./routes/auth";
import dronesRouter from "./routes/drones";
import geofencesRouter from "./routes/geofences";
import incidentsRouter from "./routes/incidents";
import orgRouter from "./routes/org";
import organizationsRouter from "./routes/organizations";
import osintRouter from "./routes/osint";
import pocstarsRouter from "./routes/pocstars";
import pocstarsAdminRouter from "./routes/pocstars-admin";
import platformStaffRouter from "./routes/platform-staff";
import teamRouter from "./routes/team";
import { startMavlinkListener } from "./drones/mavlink-listener";
import { startGeofenceMonitor } from "./geofencing/engine";
import { startRadioPositionRecorder } from "./pocstars/position-recorder";
import { isGDELTEnabled, scrapeGDELT } from "./scrapers/gdelt";
import { isGuardianEnabled, scrapeGuardian } from "./scrapers/guardian";
import { fetchHAPI, isHAPIEnabled } from "./scrapers/hapi";
import { isNewsAPIEnabled, scrapeNewsAPI } from "./scrapers/newsapi";
import { isReliefWebEnabled, scrapeReliefWeb } from "./scrapers/reliefweb";
import { scrapeAll } from "./scrapers/rss";
import { isTelegramEnabled, scrapeTelegram } from "./scrapers/telegram";
import {
  isTelegramMtprotoEnabled,
  startTelegramMtproto,
} from "./scrapers/telegram-mtproto";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { invalidateAuthCache, isPlatformStaff, optionalAuth, requireAuth } from "./auth";
import { liveRadioWebSocket } from "./pocstars/live-gateway";
import { callsWebSocket } from "./calls/socket";
import { sosPushStatus } from "./pocstars/sos-push";
import { positionPushStatus } from "./pocstars/position-push";
import { heartbeatPushStatus, startHeartbeatPush } from "./pocstars/heartbeat-push";
import { checkClassifierModels, getClassifierHealth } from "./classifier";
import { observeRequest, startMetrics } from "./metrics";
import { startServerChecks } from "./server-checks";
import platformStatsRouter from "./routes/platform-stats";

const app = new Hono();
const PORT = env.PORT;
const HOT_INTERVAL_SEC = env.SCRAPE_HOT_SEC;
const WARM_INTERVAL_SEC = env.SCRAPE_WARM_SEC;
const COLD_INTERVAL_MIN = env.SCRAPE_COLD_MIN;
const START_SCRAPE_JOBS = env.START_SCRAPE_JOBS;

if (env.environment === "local") {
  console.log("[Startup] Development mode enabled");
  app.use(cors());
}

function isDatabaseQuotaError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || "");
  return /exceeded the data transfer quota/i.test(message);
}

app.onError((error, c) => {
  if (isDatabaseQuotaError(error)) {
    console.error("[DB] Data transfer quota exceeded:", error.message);
    return c.json(
      {
        error:
          "Database transfer quota exceeded. Upgrade the database plan or temporarily disable background scrape jobs.",
      },
      503,
    );
  }

  console.error(
    "[API] Unhandled error:",
    error instanceof Error ? error.message : error,
  );
  return c.json({ error: "Internal server error" }, 500);
});

// One count per finished request, for the platform stats page. Registered
// first so it sees the final status, including what onError produced.
app.use("*", async (c, next) => {
  const started = performance.now();
  await next();
  observeRequest(c, performance.now() - started);
});

// Older Bun releases have no CompressionStream, and there the middleware would
// throw on every response, so it is skipped rather than trusted. SSE is
// never compressed (Hono excludes text/event-stream), which keeps it live.
if (typeof CompressionStream === "function") {
  app.use("/api/*", compress());
} else {
  console.warn("[Startup] CompressionStream unavailable in this Bun; API responses go uncompressed");
}

// Browser protections. The script policy only lets the app's own files run,
// so a name or headline that sneaks HTML onto a page still cannot run code.
// Styles, images and connections are left open: map tiles and the API live
// on other hosts.
const CONTENT_POLICY = [
  "script-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");
app.use("*", async (c, next) => {
  await next();
  c.header("Content-Security-Policy", CONTENT_POLICY);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "SAMEORIGIN");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
});

// Database errors name tables and columns. They are logged here and replaced
// with a plain message before they reach the browser.
const DATABASE_ERROR = /relation "|column "|syntax error|violates|duplicate key|invalid input syntax|ECONNREFUSED|connection terminated|out of range for type/i;
app.use("/api/*", async (c, next) => {
  await next();
  if (c.res.status < 500 || !(c.res.headers.get("content-type") || "").includes("application/json")) return;
  const body: any = await c.res.clone().json().catch(() => null);
  const message = typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : "";
  if (!DATABASE_ERROR.test(message)) return;
  console.error(`[API] ${c.req.method} ${c.req.path} failed:`, message);
  c.res = c.json({ error: "Something went wrong on the server. Try again shortly." }, c.res.status as any);
});

// Auth lookups are cached for a few seconds (see auth.ts). Any write through
// the API may have changed a user, a membership or an organization's states,
// so it drops that cache once the handler has finished.
app.use("/api/*", async (c, next) => {
  await next();
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) invalidateAuthCache();
});

app.route("/api/incidents", incidentsRouter);
app.route("/api/pocstars/admin", pocstarsAdminRouter);
app.route("/api/pocstars", pocstarsRouter);
app.route("/api/drones", dronesRouter);
app.route("/api/auth", authRouter);
app.route("/api/organizations", organizationsRouter);
app.route("/api/platform/staff", platformStaffRouter);
app.route("/api/platform/stats", platformStatsRouter);
app.route("/api/org", orgRouter);
app.route("/api/osint", osintRouter);
app.route("/api/geofences", geofencesRouter);
app.route("/api/alerts", alertsRouter);
app.route("/api/team", teamRouter);
app.use("/api/pocstars/radio/live", requireAuth);
app.get("/api/pocstars/radio/live", upgradeWebSocket((c) => liveRadioWebSocket(c)));
// Console-to-console calls: presence, ringing and call setup. Voice goes
// browser to browser and never passes through here.
app.use("/api/calls/live", requireAuth);
app.get("/api/calls/live", upgradeWebSocket((c) => callsWebSocket(c)));

app.get("/api/config", (c) =>
  c.json({
    apiBase: env.FRONTEND_API_BASE,
    refreshMs: env.FRONTEND_REFRESH_MS,
    maxMarkers: env.FRONTEND_MAX_MARKERS,
  }),
);

app.get("/api/health", optionalAuth, async (c) => {
  // Anyone may ask whether the server is up. The detail (feeds, models, radio
  // links, error text) is for platform staff.
  if (!isPlatformStaff((c as any).get("user"))) {
    return c.json({ status: "ok", runtime: "bun", time: new Date().toISOString() });
  }
  const osint = await db.getOsintPipelineHealth().catch((error) => ({
    error: error instanceof Error ? error.message : "Health query failed",
  }));
  const classifier = getClassifierHealth();
  const degraded = classifier.model_available === false
    || (classifier.verify_enabled && classifier.verify_model_available === false)
    || "error" in osint
    || Number(osint.classification_failures_24h || 0) > 0;
  return c.json({
    status: degraded ? "degraded" : "ok",
    runtime: "bun",
    time: new Date().toISOString(),
    tiers: {
      hot_seconds: HOT_INTERVAL_SEC,
      warm_seconds: WARM_INTERVAL_SEC,
      cold_minutes: COLD_INTERVAL_MIN,
    },
    sources: {
      rss_enabled: true,
      telegram_enabled: isTelegramEnabled(),
      telegram_mtproto_enabled: isTelegramMtprotoEnabled(),
      gdelt_enabled: isGDELTEnabled(),
      hapi_enabled: isHAPIEnabled(),
      reliefweb_enabled: isReliefWebEnabled(),
      newsapi_enabled: isNewsAPIEnabled(),
      guardian_enabled: isGuardianEnabled(),
    },
    classifier,
    osint,
    sos_push: sosPushStatus(),
    position_push: positionPushStatus(),
    heartbeat_push: heartbeatPushStatus(),
  });
});

// Vite fingerprints everything under /assets, so a file there never changes
// under the same name and the browser can keep it for good.
app.use("/assets/*", async (c, next) => {
  await next();
  if (c.res.ok) c.header("Cache-Control", "public, max-age=31536000, immutable");
});
app.use("/*", serveStatic({ root: "../frontend/dist" }));
app.get("*", serveStatic({ path: "../frontend/dist/index.html" }));

const running = { hot: false, warm: false, cold: false };

async function runTier(
  name: keyof typeof running,
  jobs: Array<{ label: string; fn: () => Promise<unknown> }>,
) {
  if (running[name]) {
    console.log(`[Scrape:${name}] already running - skip`);
    return;
  }
  running[name] = true;
  const start = Date.now();
  try {
    const outcomes = await Promise.allSettled(jobs.map((job) => job.fn()));
    outcomes.forEach((outcome, index) => {
      if (outcome.status === "rejected") {
        console.error(
          `[Scrape:${name}] ${jobs[index].label} failed:`,
          outcome.reason?.message || outcome.reason,
        );
      }
    });
    console.log(
      `[Scrape:${name}] cycle done in ${((Date.now() - start) / 1000).toFixed(1)}s`,
    );
  } finally {
    running[name] = false;
  }
}

const runHot = () =>
  runTier("hot", [
    { label: "RSS", fn: () => scrapeAll() },
    { label: "Telegram", fn: () => scrapeTelegram() },
  ]);

const runWarm = () =>
  runTier("warm", [{ label: "GDELT", fn: () => scrapeGDELT(7) }]);

const runCold = () =>
  runTier("cold", [
    { label: "HAPI", fn: () => fetchHAPI(90) },
    { label: "ReliefWeb", fn: () => scrapeReliefWeb(7) },
    { label: "NewsAPI", fn: () => scrapeNewsAPI(2) },
    { label: "Guardian", fn: () => scrapeGuardian(2) },
  ]);

try {
  await db.init();

  Bun.serve({
    port: PORT,
    fetch: app.fetch,
    websocket,
  });

  console.log(`
╔══════════════════════════════════════════════╗
║       MOMAS Security Operations API         ║
╠══════════════════════════════════════════════╣
║  Runtime : Bun                              ║
║  Server  : http://localhost:${PORT}             ║
╚══════════════════════════════════════════════╝`);

  startMetrics();
  startServerChecks();
  void startGeofenceMonitor();
  startMavlinkListener();
  void startRadioPositionRecorder();
  startHeartbeatPush();

  const classifierStatus = await checkClassifierModels();
  if (classifierStatus.model_available === false) {
    console.error(`[Classifier] ${classifierStatus.last_error}`);
  } else {
    console.log(`[Classifier] primary=${classifierStatus.model} verify=${classifierStatus.verify_model}`);
  }

  void startTelegramMtproto().catch((error) => {
    console.error(
      "[TG-MTProto] Failed to start:",
      error instanceof Error ? error.message : error,
    );
  });

  if (START_SCRAPE_JOBS) {
    void runHot();
    void runWarm();
    void runCold();

    setInterval(runHot, HOT_INTERVAL_SEC * 1000);
    console.log(`[Jobs] HOT  tier (RSS+Telegram) every ${HOT_INTERVAL_SEC}s`);

    setInterval(runWarm, WARM_INTERVAL_SEC * 1000);
    console.log(`[Jobs] WARM tier (GDELT) every ${WARM_INTERVAL_SEC}s`);

    setInterval(runCold, COLD_INTERVAL_MIN * 60 * 1000);
    console.log(
      `[Jobs] COLD tier (HAPI+ReliefWeb+NewsAPI+Guardian) every ${COLD_INTERVAL_MIN} min`,
    );
  } else {
    console.log("[Jobs] Scrape jobs disabled by START_SCRAPE_JOBS=false");
  }
} catch (error) {
  console.error(
    "[Startup] Failed to initialise backend:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
}
