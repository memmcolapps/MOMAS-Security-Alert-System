// Handset heartbeats, pushed from the bridge on the POCSTARS host.
//
// Every online handset reports its battery and signal about every 15 seconds,
// for every company on the install. It needs no login and no channel
// membership, so it sees radios the tk4849 presence watchers cannot - those of
// companies MOMAS does not operate, or whose watcher has been switched off. A
// fresh heartbeat makes a radio online; the sweep below takes it offline again
// once the reports stop, unless the watcher still vouches for it.
//
// It holds its own connection, like the position push, so a problem here can
// never cost an alarm or a trail. See bridge-push.ts for how the connection
// is kept.
import * as db from "../db";
import { createBridgePush } from "./bridge-push";
import { liveRadioConfigured } from "./live-gateway";

const SWEEP_INTERVAL_MS = 15_000;

type Beat = { uid: string; battery: number | null; signal: number | null; at: number };

let started = false;
let lastBeatAt: number | null = null;
let received = 0;

const push = createBridgePush({
  label: "Heartbeats",
  metric: "push.heartbeat",
  minBackoffMs: 5_000,
  maxBackoffMs: 120_000,
  timeoutMs: 15_000,
  listen: (client) => {
    client.on("heartbeats", (beats: Beat[]) => {
      if (!beats.length) return;
      lastBeatAt = Date.now();
      received += beats.length;
      void db.applyHeartbeats(beats)
        .then(({ cameOnline }) => {
          if (cameOnline.length) console.log(`[Heartbeats] reporting, now online: ${cameOnline.join(" ")}`);
        })
        .catch((error) => {
          console.error("[Heartbeats] storing heartbeats failed:", error instanceof Error ? error.message : error);
        });
    });
  },
  subscribe: (client) => client.watchHeartbeats(),
});

export function heartbeatPushStatus() {
  const { enabled, connected, connectedSince, lastError } = push.status();
  return {
    enabled,
    connected,
    connectedSince,
    lastBeatAt: lastBeatAt ? new Date(lastBeatAt).toISOString() : null,
    received,
    lastError,
  };
}

/** True while heartbeats are actually arriving. */
function heartbeatsLive(withinMs = 90_000) {
  return Boolean(push.client && lastBeatAt && Date.now() - lastBeatAt < withinMs);
}

export function startHeartbeatPush() {
  if (!liveRadioConfigured() || started) return;
  started = true;
  push.start();
  setInterval(() => void sweep(), SWEEP_INTERVAL_MS).unref?.();
}

// Only while heartbeats are flowing. With the bridge link down every radio's
// last report ages out together, and taking the whole fleet offline because
// our own link dropped is the failure the watchers were built to avoid.
async function sweep() {
  if (!heartbeatsLive()) return;
  try {
    const wentOffline = await db.sweepStaleHeartbeats();
    if (wentOffline.length) console.log(`[Heartbeats] no report, now offline: ${wentOffline.join(" ")}`);
  } catch (error) {
    console.warn("[Heartbeats] offline sweep failed:", error instanceof Error ? error.message : error);
  }
}
