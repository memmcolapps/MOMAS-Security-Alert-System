/**
 * The SOS fast path, radio trails and online status all ride on this cycle.
 * If it stops retrying, or retries flat out, alarms arrive late or the bridge
 * is hammered; these cover that it backs off, resets, and recovers from a
 * dead link.
 */
import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { createBridgePush } from "./bridge-push";

class FakeClient extends EventEmitter {
  closed = false;
  constructor(private readonly fail: boolean) {
    super();
  }
  async connect() {
    if (this.fail) throw new Error("tunnel down");
  }
  async close() {
    this.closed = true;
  }
  async ping() {}
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(failures: number) {
  const clients: FakeClient[] = [];
  const subscribed: FakeClient[] = [];
  let attempts = 0;
  const push = createBridgePush<FakeClient>({
    label: "Test",
    metric: "push.test",
    minBackoffMs: 10,
    maxBackoffMs: 40,
    timeoutMs: 1000,
    listen: () => {},
    subscribe: async (client) => {
      subscribed.push(client);
    },
    createClient: () => {
      attempts += 1;
      const client = new FakeClient(attempts <= failures);
      clients.push(client);
      return client;
    },
  });
  return { push, clients, subscribed, attempts: () => attempts };
}

describe("bridge push", () => {
  test("backs off, doubling up to the cap, then connects and resets", async () => {
    const warn = console.warn;
    const log = console.log;
    console.warn = () => {};
    console.log = () => {};
    try {
      const { push, subscribed, attempts } = harness(3);
      push.start();
      await wait(1);
      expect(push.status()).toMatchObject({ connected: false, retryInMs: 20, lastError: "tunnel down" });
      // Waits of 10, 20 and 40 ms, then the fourth attempt works.
      await wait(120);
      expect(attempts()).toBe(4);
      expect(subscribed.length).toBe(1);
      expect(push.status()).toMatchObject({ enabled: true, connected: true, lastError: null, retryInMs: null });
      await push.stop();
    } finally {
      console.warn = warn;
      console.log = log;
    }
  });

  test("a dropped link closes the old client and reconnects", async () => {
    const warn = console.warn;
    const log = console.log;
    console.warn = () => {};
    console.log = () => {};
    try {
      const { push, clients, subscribed } = harness(0);
      push.start();
      await wait(1);
      expect(push.client).toBe(clients[0]);

      clients[0].emit("error", new Error("socket closed"));
      expect(push.client).toBeNull();
      expect(clients[0].closed).toBe(true);
      expect(push.status().lastError).toBe("socket closed");

      await wait(30);
      expect(push.client).toBe(clients[1]);
      expect(subscribed.length).toBe(2);
      await push.stop();
    } finally {
      console.warn = warn;
      console.log = log;
    }
  });

  test("stop ends retrying", async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const { push, attempts } = harness(100);
      push.start();
      await wait(1);
      await push.stop();
      const after = attempts();
      await wait(50);
      expect(attempts()).toBe(after);
      expect(push.status()).toMatchObject({ enabled: false, retryInMs: null });
    } finally {
      console.warn = warn;
    }
  });
});
