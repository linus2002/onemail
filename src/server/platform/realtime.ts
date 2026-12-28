/**
 * Real-time event engine. Producers (web app, SMTP service, worker) publish via
 * PostgreSQL NOTIFY, so events cross process boundaries without extra infra.
 * The web app holds one LISTEN connection and fans events out to SSE clients.
 */
import pg from "pg";
import { sql } from "drizzle-orm";
import { getPool, type DBOrTx } from "../db";

export const CHANNEL = "rm_events";

export type RealtimeEvent =
  | { type: "mail.changed"; mailboxId: string; messageIds?: string[] }
  | { type: "mail.new"; mailboxId: string; messageId: string; folderId: string; subject: string; from: string }
  | { type: "folders.changed"; mailboxId: string }
  | { type: "notification"; userId: string; title: string }
  /** The person's mailbox access changed (shared mailboxes): streams recompute what they may see. */
  | { type: "access.changed"; userId: string }
  | { type: "stream.changed"; groupId: string }
  /** Team chat (server/chat): something in a conversation changed. userIds: its members (left out for big ones); orgId: its organization. */
  | { type: "chat.changed"; conversationId: string; orgId?: string; userIds?: string[];
    /** userIds is the full list of the conversation's members (plus `left`, people who just left): streams keep their cached membership in step. Without it the event is only addressed to userIds (one person's own view). */
    members?: true; left?: string[] }
  /** These people's chat access changed (joined, added, left, removed, suspended, deleted): streams reload their chat membership. Never sent on to clients. */
  | { type: "chat.access"; userIds: string[] }
  /** An ActiveSync device was removed, blocked or wiped (access/eas/server.ts): every process ends its waiting Ping / Sync. */
  | { type: "eas.device"; userId: string; deviceId: string; action: "remove" | "block" | "wipe" }
  /** Someone is typing in a conversation (never stored), in its thread of parentId when set. Sent on like chat.changed, minus the typist themselves. */
  | { type: "chat.typing"; conversationId: string; orgId?: string; parentId?: string | null; userId: string; name: string; userIds?: string[] };

export type StampedEvent = RealtimeEvent & { eventId: string; at: number };

export async function publish(event: RealtimeEvent, tx?: DBOrTx): Promise<void> {
  // Only ids/metadata travel over NOTIFY (8000 byte limit); clients refetch content via the API,
  // which re-applies authorization.
  // Text is shortened and long id lists dropped (clients then refresh everything), so an odd message, such
  // as one with a very long sender name, can't push the payload over the limit and fail its delivery.
  const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 199)}…` : s);
  const small: RealtimeEvent = event.type === "mail.new" ? { ...event, subject: clip(event.subject), from: clip(event.from) }
    : event.type === "notification" ? { ...event, title: clip(event.title) }
      : event.type === "mail.changed" && (event.messageIds?.length ?? 0) > 100 ? { type: "mail.changed", mailboxId: event.mailboxId }
        : event;
  const stamped = { ...small, eventId: crypto.randomUUID(), at: Date.now() };
  const payload = JSON.stringify(stamped);
  // Inside a transaction NOTIFY is delivered on commit, so listeners never see uncommitted state.
  if (tx) await tx.execute(sql`select pg_notify(${CHANNEL}, ${payload})`);
  else await getPool().query("select pg_notify($1, $2)", [CHANNEL, payload]);
  // New mail and notifications also go to people's devices (Web Push), queued with the same transaction.
  if (event.type === "mail.new" || event.type === "notification") {
    const { queuePush } = await import("./web-push");
    await queuePush(stamped, tx).catch((e: unknown) => console.error("[push] queueing failed", e));
  }
}

type Listener = (event: StampedEvent) => void;
const g = globalThis as unknown as { __rmListeners?: Set<Listener>; __rmListenClient?: Promise<pg.Client> };

function listeners(): Set<Listener> {
  if (!g.__rmListeners) g.__rmListeners = new Set();
  return g.__rmListeners;
}

async function connectListener(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
  } catch (e) {
    void client.end().catch(() => undefined);
    throw e;
  }
  client.on("notification", (msg) => {
    if (!msg.payload) return;
    try {
      const ev = JSON.parse(msg.payload) as StampedEvent;
      for (const l of listeners()) l(ev);
    } catch {
      /* ignore malformed payloads */
    }
  });
  let lost = false;
  const onLost = () => {
    if (lost) return;
    lost = true;
    client.removeAllListeners("notification");
    void client.end().catch(() => undefined);
    g.__rmListenClient = undefined;
    scheduleReconnect();
  };
  client.on("error", onLost);
  client.on("end", onLost);
  return client;
}

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const r = globalThis as unknown as { __rmReconnect?: { timer?: ReturnType<typeof setTimeout>; attempt: number } };

/**
 * After the LISTEN connection is lost, keep trying (1 s, 2 s, 4 s ... up to 30 s apart) until it is
 * back, as long as someone is listening. Events published while disconnected are missed; clients
 * refetch when their stream reconnects.
 */
function scheduleReconnect(): void {
  const state = (r.__rmReconnect ??= { attempt: 0 });
  if (state.timer || !listeners().size) return;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** state.attempt);
  state.attempt++;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    ensureListening().then(() => { state.attempt = 0; }, (e: unknown) => {
      console.warn(`[realtime] reconnecting to PostgreSQL LISTEN failed (attempt ${state.attempt}): ${(e as Error)?.message ?? e}`);
      scheduleReconnect();
    });
  }, delay);
  state.timer.unref?.();
}

function ensureListening(): Promise<pg.Client> {
  if (!g.__rmListenClient) {
    g.__rmListenClient = connectListener().catch((e: unknown) => {
      g.__rmListenClient = undefined;
      throw e;
    });
  }
  return g.__rmListenClient;
}

export async function subscribe(listener: Listener): Promise<() => void> {
  await ensureListening();
  listeners().add(listener);
  return () => {
    listeners().delete(listener);
  };
}
