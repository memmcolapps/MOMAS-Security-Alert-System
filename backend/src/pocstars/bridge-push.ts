// One subscription to the bridge on the POCSTARS host, held open for good.
//
// The SOS, position and heartbeat pushes each keep their own connection, so a
// problem reading one can never cost another (positions can never cost an
// alarm). They share how that connection is kept: connect, subscribe, prove
// the path with a ping every 20 s, and on any failure drop it and try again
// after a wait that doubles each time up to a cap and resets once it works.
//
// Each push supplies only its own part: which events it listens to and what
// it subscribes to.
import { env } from "../config";
import { count, watchLink } from "../metrics";
import { PocstarsBridgeClient } from "./bridge-client";

const LIVENESS_INTERVAL_MS = 20_000;

// What the cycle needs from a client; the real one and the test's fake both fit.
type BridgeClient = {
  connect(): Promise<unknown>;
  close(): Promise<unknown>;
  ping(): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

export type BridgePushOptions<Client extends BridgeClient = PocstarsBridgeClient> = {
  /** Log prefix, e.g. "SOS" logs as "[SOS] ...". */
  label: string;
  /** Metrics name, e.g. "push.sos": counts drops and reports the link up/down. */
  metric: string;
  minBackoffMs: number;
  maxBackoffMs: number;
  timeoutMs: number;
  /** Wire event handlers on a fresh client, before it connects. */
  listen: (client: Client) => void;
  /** Subscribe once connected. The client already counts as live while this runs. */
  subscribe: (client: Client) => Promise<unknown>;
  /** The line logged once the push is live. Defaults to "bridge push live". */
  liveMessage?: () => string;
  /** For tests. Defaults to a real bridge client from the env settings. */
  createClient?: () => Client;
};

export function createBridgePush<Client extends BridgeClient = PocstarsBridgeClient>(options: BridgePushOptions<Client>) {
  const { label, metric, minBackoffMs, maxBackoffMs } = options;
  const createClient =
    options.createClient ??
    (() =>
      new PocstarsBridgeClient({
        url: env.POCSTARS_BRIDGE_URL,
        token: env.POCSTARS_BRIDGE_TOKEN,
        timeoutMs: options.timeoutMs,
      }) as unknown as Client);

  const state = {
    started: false,
    stopped: false,
    client: null as Client | null,
    backoffMs: minBackoffMs,
    timer: null as ReturnType<typeof setTimeout> | null,
    liveness: null as ReturnType<typeof setInterval> | null,
    connectedAt: null as number | null,
    lastError: null as string | null,
  };

  function stopLiveness() {
    if (state.liveness) clearInterval(state.liveness);
    state.liveness = null;
  }

  function scheduleReconnect(reason: string) {
    if (state.stopped || state.timer) return;
    count(`${metric}.drop`);
    const delay = state.backoffMs;
    state.lastError = reason;
    console.warn(`[${label}] bridge push down (${reason}), retrying in ${Math.round(delay / 1000)}s`);
    state.timer = setTimeout(() => {
      state.timer = null;
      void connect();
    }, delay);
    state.backoffMs = Math.min(state.backoffMs * 2, maxBackoffMs);
  }

  async function connect() {
    if (state.stopped || !state.started) return;
    const client = createClient();

    const drop = (error: Error) => {
      if (state.client !== client) return;
      state.client = null;
      state.connectedAt = null;
      stopLiveness();
      void client.close().catch(() => {});
      scheduleReconnect(error.message);
    };

    client.on("error", drop);
    options.listen(client);

    try {
      await client.connect();
      // Set before subscribing: the bridge's first batch can arrive right
      // behind its acknowledgement, and the handlers are wired either way.
      state.client = client;
      await options.subscribe(client);
      state.connectedAt = Date.now();
      state.backoffMs = minBackoffMs;
      state.lastError = null;
      // A reverse SSH tunnel can stay "open" with nothing getting through. The
      // round trip is what proves the path, and a missed one reconnects.
      stopLiveness();
      state.liveness = setInterval(() => {
        if (state.client !== client) return;
        client.ping().catch((error) => drop(error instanceof Error ? error : new Error(String(error))));
      }, LIVENESS_INTERVAL_MS);
      console.log(`[${label}] ${options.liveMessage?.() ?? "bridge push live"}`);
    } catch (error) {
      if (state.client === client) state.client = null;
      await client.close().catch(() => {});
      scheduleReconnect(error instanceof Error ? error.message : String(error));
    }
  }

  return {
    /** Start holding the subscription. Calling it again does nothing. */
    start() {
      if (state.started && !state.stopped) return;
      state.started = true;
      state.stopped = false;
      watchLink(metric, () => (state.stopped ? null : Boolean(state.client)));
      void connect();
    },
    async stop() {
      state.stopped = true;
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      stopLiveness();
      const client = state.client;
      state.client = null;
      await client?.close().catch(() => {});
    },
    /** The live client, or null while the link is down. */
    get client() {
      return state.client;
    },
    /** The parts of each push's status that are the same for all of them. */
    status() {
      return {
        enabled: state.started && !state.stopped,
        connected: Boolean(state.client),
        connectedSince: state.connectedAt ? new Date(state.connectedAt).toISOString() : null,
        lastError: state.lastError,
        retryInMs: state.client || !state.started || state.stopped ? null : state.backoffMs,
      };
    },
  };
}
