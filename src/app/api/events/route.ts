/**
 * Server-Sent Events stream for real-time updates (new mail, counts, changes).
 * Events carry ids only; clients refetch through the authorized API. Each event
 * has an id so clients can de-duplicate; EventSource reconnects automatically.
 */
import type { NextRequest } from "next/server";
import { sessionUser, errorResponse } from "@/server/api/http";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { subscribe, type StampedEvent } from "@/server/platform/realtime";
import { membership } from "@/server/apps/streams";
import { watchFolderShares } from "@/server/mail/folder-share-live";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  let user;
  try {
    user = await sessionUser(req);
  } catch (e) {
    return errorResponse(e);
  }
  let allowed = new Set((await listAccessibleMailboxes(user.userId)).map((m) => m.id));
  const userId = user.userId;
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        try { controller.enqueue(enc.encode(s)); } catch { cleanup(); }
      };
      send("retry: 3000\n\n");
      // Stream group membership, cached briefly per connection (membership changes are rare).
      const groupCache = new Map<string, { member: boolean; at: number }>();
      const isMember = async (groupId: string) => {
        const hit = groupCache.get(groupId);
        if (hit && Date.now() - hit.at < 30_000) return hit.member;
        const member = await membership(user.userId, groupId).then(() => true, () => false);
        groupCache.set(groupId, { member, at: Date.now() });
        return member;
      };
      // Folders shared with me: only "this share changed", never the owner's mailbox events themselves.
      const shares = watchFolderShares(userId, (shareId, modseq) => send(`id: share-${shareId}-${modseq}\nevent: shared.changed\ndata: ${JSON.stringify({ type: "shared.changed", shareId })}\n\n`));
      await shares.ready.catch(() => undefined);
      const unsub = await subscribe((ev: StampedEvent) => {
        const emit = () => send(`id: ${ev.eventId}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        if (ev.type === "access.changed") {
          // Access was granted or removed: recompute before anything else is sent, so a removed
          // mailbox's events (which include subjects) stop at once.
          if (ev.userId === userId) void listAccessibleMailboxes(userId).then((rows) => { allowed = new Set(rows.map((m) => m.id)); emit(); });
          return;
        }
        if (ev.type === "stream.changed") {
          void isMember(ev.groupId).then((ok) => ok && emit());
          return;
        }
        const visible = "mailboxId" in ev ? allowed.has(ev.mailboxId) : ev.userId === user.userId;
        if (visible) emit();
        else if ("mailboxId" in ev) shares.onEvent(ev);
        // A folder shared with me arrives with a notification; pick the new share up at once.
        if (visible && ev.type === "notification") void shares.refresh().catch(() => undefined);
      });
      const ping = setInterval(() => send(": ping\n\n"), 25_000);
      // Shares removed or disabled mailboxes are noticed within a minute.
      const reshares = setInterval(() => void shares.refresh().catch(() => undefined), 60_000);
      cleanup = () => { clearInterval(ping); clearInterval(reshares); shares.close(); unsub(); };
      req.signal.addEventListener("abort", () => { cleanup(); try { controller.close(); } catch { /* closed */ } });
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
}
