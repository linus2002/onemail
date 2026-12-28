/**
 * JMAP push (RFC 8620 §7.3): an event stream of StateChange objects for the person's accounts, so a mail app
 * knows to call Email/changes and Mailbox/changes. Signed in like the JMAP API (Basic or an API token).
 *   ?types=*|Email,Mailbox,Thread  &closeafter=state|no  &ping=<seconds>
 */
import type { NextRequest } from "next/server";
import { browserNavigation, clientInfo, errorResponse } from "@/server/api/http";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { subscribe, type StampedEvent } from "@/server/platform/realtime";
import { jmapAuth, states, statesChanged } from "@/server/access/jmap";
import { numEnv } from "@/server/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const REVALIDATE_MS = 5 * 60_000;
/** Open event streams per person in this process (JMAP_MAX_STREAMS_PER_USER): each holds a subscription and timers. */
const MAX_STREAMS_PER_USER = Math.floor(numEnv("JMAP_MAX_STREAMS_PER_USER", 10, { min: 1 }));
const openStreams = new Map<string, number>();

export async function GET(req: NextRequest) {
  let user;
  const authorization = req.headers.get("authorization"), ip = clientInfo(req).ip;
  try {
    user = await jmapAuth(authorization, ip, "GET");
  } catch (e) {
    const res = errorResponse(e);
    // No Basic challenge for a browser opening the link: its password box on this site would be a phishing prompt.
    if (!browserNavigation(req)) res.headers.set("WWW-Authenticate", 'Basic realm="Relaymail", charset="UTF-8"' /* kept after the rename: saved logins are per realm */);
    return res;
  }
  const streamsOpen = openStreams.get(user.userId) ?? 0;
  if (streamsOpen >= MAX_STREAMS_PER_USER) {
    return Response.json({ type: "about:blank", status: 429, detail: `Too many open event streams (at most ${MAX_STREAMS_PER_USER}); close one first` }, { status: 429, headers: { "Retry-After": "60" } });
  }
  openStreams.set(user.userId, streamsOpen + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const left = (openStreams.get(user.userId) ?? 1) - 1;
    if (left > 0) openStreams.set(user.userId, left); else openStreams.delete(user.userId);
  };
  const q = req.nextUrl.searchParams;
  const types = (q.get("types") ?? "*").split(",").map((t) => t.trim()).filter(Boolean);
  const wants = (t: string) => types.includes("*") || types.includes(t);
  const closeAfterState = q.get("closeafter") === "state";
  const pingSeconds = Math.min(Math.max(Number(q.get("ping") ?? 0) || 0, 0), 300);
  let accounts: Set<string>;
  try { accounts = new Set((await listAccessibleMailboxes(user.userId)).map((m) => m.id)); } catch (e) { release(); throw e; }
  const last = new Map<string, Record<string, string>>();
  const enc = new TextEncoder();
  let cleanup = () => release();
  // Until the stream is set up, a client going away still gives its slot back (cleanup is replaced once it is).
  req.signal.addEventListener("abort", () => cleanup());

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (s: string) => { if (!closed) try { controller.enqueue(enc.encode(s)); } catch { cleanup(); } };
      const pending = new Set<string>();
      let timer: ReturnType<typeof setTimeout> | null = null;
      // Changes come in bursts (a move touches many messages): one StateChange per burst.
      const flush = async () => {
        timer = null;
        // Take this burst's accounts first: a change arriving while their states are read goes into the next one.
        const batch = [...pending];
        pending.clear();
        const changed: Record<string, Record<string, string>> = {};
        for (const id of batch) {
          if (!accounts.has(id)) continue; // access removed since the change was queued
          const s = await states(id).catch(() => null);
          if (!s) continue;
          const picked = Object.fromEntries(Object.entries(s).filter(([t]) => wants(t)));
          // Nothing changed (the mail's state may differ only in which transactions were in flight): nothing to say.
          if (!Object.keys(picked).length || !(await statesChanged(id, last.get(id), picked).catch(() => true))) continue;
          last.set(id, picked);
          changed[id] = picked;
        }
        if (!Object.keys(changed).length) return;
        send(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed })}\n\n`);
        if (closeAfterState) cleanup();
      };
      const unsub = await subscribe((ev: StampedEvent) => {
        if (ev.type === "access.changed" && ev.userId === user.userId) {
          // Nothing is reported until the new list is known (a removed account's changes mustn't be), and if it can't
          // be read the stream ends (the client reconnects) rather than keep the old list.
          accounts = new Set();
          void listAccessibleMailboxes(user.userId).then((rows) => { accounts = new Set(rows.map((m) => m.id)); }, () => cleanup());
          return;
        }
        if (!("mailboxId" in ev) || !accounts.has(ev.mailboxId)) return;
        pending.add(ev.mailboxId);
        timer ??= setTimeout(() => void flush().catch(() => undefined), 300);
      });
      // The first states, so a client can tell whether it missed anything while disconnected.
      for (const id of accounts) {
        const s = await states(id).catch(() => null);
        if (s) last.set(id, Object.fromEntries(Object.entries(s).filter(([t]) => wants(t))));
      }
      if (!closeAfterState) send(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed: Object.fromEntries(last) })}\n\n`);
      const ping = pingSeconds ? setInterval(() => send(`event: ping\ndata: ${JSON.stringify({ interval: pingSeconds })}\n\n`), pingSeconds * 1000) : setInterval(() => send(": keep-alive\n\n"), 25_000);
      // A stream can stay open for hours: the sign-in is checked again every few minutes (a revoked app password or
      // token, a new password or a suspended account closes it).
      const recheck = setInterval(() => {
        void jmapAuth(authorization, ip, "GET").then((u) => { if (u.userId !== user.userId) cleanup(); }, () => cleanup());
      }, REVALIDATE_MS);
      cleanup = () => {
        if (closed) return;
        closed = true;
        release();
        clearInterval(recheck);
        clearInterval(ping);
        if (timer) clearTimeout(timer);
        unsub();
        try { controller.close(); } catch { /* already closed */ }
      };
      req.signal.addEventListener("abort", () => cleanup());
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
}
