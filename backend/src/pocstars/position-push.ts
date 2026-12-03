// Every GPS point each radio sends, pushed from the bridge on the POCSTARS host.
//
// Handsets upload a batch of points every 15-30s, and the vendor API we poll
// only returns the newest one. The bridge reads every point from the vendor's
// own store and sends each batch down the reverse tunnel; this holds that
// subscription (see bridge-push.ts for how the connection is kept).
//
// On reconnect it asks for everything since the last point it received, so a
// dropped tunnel leaves no hole in a radio's trail.
import { createBridgePush } from "./bridge-push";
import { liveRadioConfigured } from "./live-gateway";

const CATCH_UP_MS = 10 * 60_000;

export type PushedPoint = { uid: string; lat: number; lon: number; t: number; s: number };
type PositionHandler = (points: PushedPoint[]) => Promise<void>;

let handler: PositionHandler | null = null;
let lastPointAt: number | null = null;
// Vendor save time of the newest point received, the catch-up mark.
let lastSavedMs: number | null = null;
let received = 0;

const push = createBridgePush({
  label: "Positions",
  metric: "push.position",
  minBackoffMs: 5_000,
  maxBackoffMs: 120_000,
  timeoutMs: 15_000,
  listen: (client) => {
    client.on("positions", (points: PushedPoint[]) => {
      if (!points.length || !handler) return;
      lastPointAt = Date.now();
      received += points.length;
      for (const point of points) {
        if (!lastSavedMs || point.s > lastSavedMs) lastSavedMs = point.s;
      }
      void handler(points).catch((error) => {
        console.error("[Positions] storing pushed points failed:", error instanceof Error ? error.message : error);
      });
    });
  },
  subscribe: (client) => client.watchPositions(lastSavedMs ? lastSavedMs + 1 : Date.now() - CATCH_UP_MS),
});

export function positionPushStatus() {
  const { enabled, connected, connectedSince, lastError } = push.status();
  return {
    enabled,
    connected,
    connectedSince,
    lastPointAt: lastPointAt ? new Date(lastPointAt).toISOString() : null,
    received,
    lastError,
  };
}

/** True while points are actually arriving, so the slower poll can stand aside. */
export function positionPushLive(withinMs = 90_000) {
  return Boolean(push.client && lastPointAt && Date.now() - lastPointAt < withinMs);
}

export function startPositionPush(onPoints: PositionHandler) {
  if (!liveRadioConfigured() || handler) return;
  handler = onPoints;
  push.start();
}
