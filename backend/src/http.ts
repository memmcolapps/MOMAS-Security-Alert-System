// Small pieces every route uses: error bodies and live event streams.
import { closeWhenSessionEnds } from "./security/sessions";

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** { error: "message" } for a caught error. */
export function jsonError(error: unknown) {
  return { error: messageOf(error) };
}

// Errors the person can fix by changing what they sent: a role that doesn't
// exist, a duplicate, a missing temporary password, a rule they broke ("You
// cannot remove yourself"). Anything else is the server's fault.
const USER_FIXABLE =
  /platform admin|is not a (platform )?role|temporary password|already belongs|duplicate key|cannot/i;

/**
 * Status and body for a caught error: 400 when the person can fix it, 500
 * otherwise. A database duplicate reads as a plain sentence instead of the raw
 * Postgres message.
 */
export function clientError(error: unknown) {
  const message = messageOf(error);
  if (!USER_FIXABLE.test(message)) return { status: 500 as const, body: { error: message } };
  const text = /duplicate key/i.test(message) ? "A record with these details already exists." : message;
  return { status: 400 as const, body: { error: text } };
}

const encoder = new TextEncoder();
const HEARTBEAT_MS = 25_000;

/**
 * A live event stream (server-sent events) for one browser. It says ":ok"
 * straight away, sends a heartbeat every 25 s so proxies keep it open, and
 * closes when the browser goes away, a write fails, or the session it was
 * opened with is signed out. `onClose` runs once, whichever happens first.
 *
 * Send events with write(`event: name\ndata: ${json}\n\n`).
 */
export function openEventStream({
  signal,
  sessionId,
  onClose,
}: {
  signal: AbortSignal;
  sessionId: string | null | undefined;
  onClose?: () => void;
}) {
  const stream = new TransformStream<Uint8Array>();
  const writer = stream.writable.getWriter();
  let closed = false;

  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    stopWatching();
    onClose?.();
    await writer.close().catch(() => {});
  };
  const write = (chunk: string): Promise<void> =>
    closed ? Promise.resolve() : writer.write(encoder.encode(chunk)).catch(() => void close());

  const heartbeat = setInterval(() => void write(":heartbeat\n\n"), HEARTBEAT_MS);
  const stopWatching = closeWhenSessionEnds(sessionId, () => void close());
  signal.addEventListener("abort", () => void close(), { once: true });
  void write(":ok\n\n");

  const response = new Response(stream.readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
  return { write, close, response };
}
