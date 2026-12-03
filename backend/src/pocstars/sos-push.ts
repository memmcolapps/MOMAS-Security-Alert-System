// SOS alarms pushed from the bridge on the POCSTARS host.
//
// The VPS polls the vendor SOS service across the internet every few seconds,
// and on the site's link those requests time out often enough that alarms
// arrived minutes late. The bridge runs next to that service, checks it over
// loopback every second, and sends each new alarm down the reverse tunnel it
// already keeps open. This holds that subscription (see bridge-push.ts for how
// the connection is kept).
//
// The poll in routes/pocstars.ts stays as the backstop: both paths feed the
// same idempotent insert, so whichever lands first wins and the other is a
// no-op. Losing this session therefore costs speed, never alarms.
import { env } from "../config";
import { createBridgePush } from "./bridge-push";
import { liveRadioConfigured } from "./live-gateway";

type SosHandler = (rows: any[]) => Promise<void>;

let handler: SosHandler | null = null;
let lastAlarmAt: number | null = null;

const push = createBridgePush({
  label: "SOS",
  metric: "push.sos",
  minBackoffMs: 2_000,
  // Kept short on purpose: this is the fast path for alarms, and the cost of a
  // failed attempt is one small request over the tunnel.
  maxBackoffMs: 30_000,
  timeoutMs: 10_000,
  listen: (client) => {
    client.on("sos", (rows: any[]) => {
      if (!rows.length || !handler) return;
      lastAlarmAt = Date.now();
      void handler(rows).catch((error) => {
        console.error("[SOS] storing pushed alarms failed:", error instanceof Error ? error.message : error);
      });
    });
  },
  subscribe: (client) => client.watchSos(env.POCSTARS_TARGET_UID),
  liveMessage: () => `bridge push live for alarm recipient ${env.POCSTARS_TARGET_UID}`,
});

export function sosPushStatus() {
  const { enabled, connected, connectedSince, lastError, retryInMs } = push.status();
  return {
    enabled,
    connected,
    connectedSince,
    lastAlarmAt: lastAlarmAt ? new Date(lastAlarmAt).toISOString() : null,
    lastError,
    retryInMs,
  };
}

/**
 * The radio network's current state of these alarms, read from its database
 * over the open push link. Null when the link is down or the bridge is too
 * old to answer, so the caller simply tries again next round.
 */
export async function readSosStatuses(sosMsgIds: number[]) {
  const client = push.client;
  if (!client || !sosMsgIds.length) return null;
  try {
    return (await client.provision("provision.sos.statuses", { sosMsgIds })) as any[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith("Unknown provisioning command")) {
      console.warn("[SOS] reading alarm statuses from the bridge failed:", message);
    }
    return null;
  }
}

export function startSosPush(onAlarms: SosHandler) {
  if (!liveRadioConfigured() || handler) return;
  handler = onAlarms;
  push.start();
}

export async function stopSosPush() {
  await push.stop();
}
