/**
 * Server-Sent Events stream for real-time updates (new mail, counts, changes).
 * Events carry ids only; clients refetch through the authorized API. Each event
 * has an id so clients can de-duplicate; EventSource reconnects automatically.
 */
import type { NextRequest } from "next/server";
import { sessionUser, errorResponse, clientInfo, SESSION_COOKIE } from "@/server/api/http";
import { resolveSession } from "@/server/auth/service";
import { ipAllowed } from "@/server/auth/security-policy";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { subscribe, type StampedEvent } from "@/server/platform/realtime";
import { membership } from "@/server/apps/streams";
import { watchFolderShares } from "@/server/mail/folder-share-live";
import { chatScope } from "@/server/chat/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEARTBEAT_MS = 25_000;

/** The stream's session is still valid, for the same person, from an allowed address. Doesn't count as activity. */
async function stillSignedIn(req: NextRequest, userId: string): Promise<boolean> {
  const user = await resolveSession(req.cookies.get(SESSION_COOKIE)?.value, { touch: false });
  if (!user || user.userId !== userId) return false;
  return !user.security || ipAllowed(user.security.ipRestriction, clientInfo(req).ip);
}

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
  let close = () => {};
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
      // Chat: the person's organizations and conversations, loaded once per connection and again when stale (a
      // minute), or sooner (5 s) for a conversation not in it yet (just joined or added). Events of big
      // conversations come without their members; those of other organizations are dropped without a lookup.
      let chat: { orgs: Set<string>; conversations: Set<string>; at: number } | null = null;
      let chatLoading: Promise<void> | null = null;
      const loadChat = () => (chatLoading ??= chatScope(userId).then((s) => { chat = { orgs: new Set(s.orgs), conversations: new Set(s.conversations), at: Date.now() }; }).finally(() => { chatLoading = null; }));
      const isChatMember = async (conversationId: string, orgId?: string) => {
        if (!chat || Date.now() - chat.at > 60_000) await loadChat();
        if (orgId && !chat!.orgs.has(orgId)) return false;
        if (!chat!.conversations.has(conversationId) && Date.now() - chat!.at > 5_000) await loadChat();
        return chat!.conversations.has(conversationId);
      };
      // Folders shared with me: only "this share changed", never the owner's mailbox events themselves.
      const shares = watchFolderShares(userId, (shareId, modseq) => send(`id: share-${shareId}-${modseq}\nevent: shared.changed\ndata: ${JSON.stringify({ type: "shared.changed", shareId })}\n\n`));
      await shares.ready.catch(() => undefined);
      // Events are handled one after another, in order: while access is being recomputed after access.changed,
      // later events wait for the new list instead of being checked against the old one (a removed mailbox's
      // events include subjects).
      let queue: Promise<void> = Promise.resolve();
      const handle = async (ev: StampedEvent) => {
        const emit = () => send(`id: ${ev.eventId}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        if (ev.type === "access.changed") {
          if (ev.userId !== userId) return;
          // If the new access can't be read, end the stream (the client reconnects) rather than keep the old list.
          try { allowed = new Set((await listAccessibleMailboxes(userId)).map((m) => m.id)); } catch { close(); return; }
          emit();
          return;
        }
        if (ev.type === "stream.changed") {
          if (await isMember(ev.groupId).catch(() => false)) emit();
          return;
        }
        // Team chat: only to the conversation's members (named in the event, or looked up for big conversations).
        // The member list itself isn't passed on.
        if (ev.type === "chat.changed") {
          const member = ev.userIds ? ev.userIds.includes(userId) : await isChatMember(ev.conversationId, ev.orgId).catch(() => false);
          // A small conversation's event names its members: keep the cached list in step (joined, added, left).
          if (ev.userIds && chat) { if (member) chat.conversations.add(ev.conversationId); else chat.conversations.delete(ev.conversationId); }
          if (member) send(`id: ${ev.eventId}\nevent: chat.changed\ndata: ${JSON.stringify({ type: ev.type, conversationId: ev.conversationId, eventId: ev.eventId, at: ev.at })}\n\n`);
          return;
        }
        if (ev.type === "chat.typing") {
          if (ev.userId === userId) return;
          const member = ev.userIds ? ev.userIds.includes(userId) : await isChatMember(ev.conversationId, ev.orgId).catch(() => false);
          if (member) send(`event: chat.typing\ndata: ${JSON.stringify({ type: ev.type, conversationId: ev.conversationId, parentId: ev.parentId ?? null, userId: ev.userId, name: ev.name })}\n\n`);
          return;
        }
        const visible = "mailboxId" in ev ? allowed.has(ev.mailboxId) : ev.userId === user.userId;
        if (visible) emit();
        else if ("mailboxId" in ev) shares.onEvent(ev);
        // A folder shared with me arrives with a notification; pick the new share up at once.
        if (visible && ev.type === "notification") void shares.refresh().catch(() => undefined);
      };
      const unsub = await subscribe((ev: StampedEvent) => { queue = queue.then(() => handle(ev)).catch(() => undefined); });
      // The session is checked again with every heartbeat: signing out, a password reset, a suspension,
      // a revoked or expired session, or a changed allowed-IP list ends the stream within HEARTBEAT_MS.
      let checking = false;
      const ping = setInterval(() => {
        if (checking) return;
        checking = true;
        void stillSignedIn(req, userId).then(
          (ok) => (ok ? send(": ping\n\n") : close()),
          () => send(": ping\n\n"), // a database hiccup is not a sign-out
        ).finally(() => { checking = false; });
      }, HEARTBEAT_MS);
      // Shares removed or disabled mailboxes are noticed within a minute.
      const reshares = setInterval(() => void shares.refresh().catch(() => undefined), 60_000);
      let cleaned = false;
      cleanup = () => { if (cleaned) return; cleaned = true; clearInterval(ping); clearInterval(reshares); shares.close(); unsub(); };
      close = () => { cleanup(); try { controller.close(); } catch { /* closed */ } };
      req.signal.addEventListener("abort", close);
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" } });
}
