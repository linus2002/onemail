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
  | { type: "stream.changed"; groupId: string };

export type StampedEvent = RealtimeEvent & { eventId: string; at: number };

export async function publish(event: RealtimeEvent, tx?: DBOrTx): Promise<void> {
  // Only ids/metadata travel over NOTIFY (8000 byte limit); clients refetch content via the API,
  // which re-applies authorization.
  const payload = JSON.stringify({ ...event, eventId: crypto.randomUUID(), at: Date.now() });
  // Inside a transaction NOTIFY is delivered on commit, so listeners never see uncommitted state.
  if (tx) await tx.execute(sql`select pg_notify(${CHANNEL}, ${payload})`);
  else await getPool().query("select pg_notify($1, $2)", [CHANNEL, payload]);
}

type Listener = (event: StampedEvent) => void;
const g = globalThis as unknown as { __rmListeners?: Set<Listener>; __rmListenClient?: Promise<pg.Client> };

function listeners(): Set<Listener> {
  if (!g.__rmListeners) g.__rmListeners = new Set();
  return g.__rmListeners;
}

async function connectListener(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(`LISTEN ${CHANNEL}`);
  client.on("notification", (msg) => {
    if (!msg.payload) return;
    try {
      const ev = JSON.parse(msg.payload) as StampedEvent;
      for (const l of listeners()) l(ev);
    } catch {
      /* ignore malformed payloads */
    }
  });
  client.on("error", () => {
    g.__rmListenClient = undefined;
    setTimeout(() => void ensureListening().catch(() => undefined), 2000);
  });
  return client;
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
