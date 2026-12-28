/**
 * The events stream's team chat filter (app/api/events/route.ts), one per connection: which chat events go to this
 * person, and what is passed on (ids only; never the member list).
 *
 * The person's organizations and conversations are loaded once and again when stale (SCOPE_TTL_MS). Events of small
 * conversations name their members (userIds); big ones leave them out and are checked against that list.
 *  - Events marked `members` carry the full member list: the cached list follows them (joined, added, left).
 *    Personal events (one person's own view: read, pinned, muted) are only addressed to that person and change
 *    nothing in the cache of anyone else's connection.
 *  - "chat.access" (joined, added, left, removed, suspended, deleted) reloads the list at once, so people taken out
 *    of a big conversation stop receiving its changes and typing straight away, and people added to one start; the
 *    client gets a chat.changed for each conversation the reload added (services publish access before the change).
 *  - A conversation that isn't in the list (a big public channel the person isn't in) is looked up again at most
 *    once per MISS_TTL_MS, not on every event.
 */
import type { StampedEvent } from "../platform/realtime";

export type ChatScope = { orgs: string[]; conversations: string[] };
export const SCOPE_TTL_MS = 60_000;
/** After a conversation turned out not to be the person's, it isn't looked up again for this long (chat.access still reloads). */
export const MISS_TTL_MS = 60_000;
/** A conversation not in the list is looked up again only if the list is older than this. */
const RECHECK_MS = 5_000;
const MAX_MISSES = 10_000;

export function chatEventFilter(userId: string, loadScope: (userId: string) => Promise<ChatScope>, now: () => number = Date.now) {
  let chat: { orgs: Set<string>; conversations: Set<string>; at: number } | null = null;
  let loading: Promise<void> | null = null;
  const misses = new Map<string, number>();
  const load = () => (loading ??= loadScope(userId).then((s) => {
    chat = { orgs: new Set(s.orgs), conversations: new Set(s.conversations), at: now() };
    misses.clear();
  }).finally(() => { loading = null; }));
  /** A fresh load: one already under way may have read the database before the change. */
  const reload = async () => { if (loading) await loading.catch(() => undefined); await load(); };

  async function isMember(conversationId: string, orgId?: string): Promise<boolean> {
    if (!chat || now() - chat.at > SCOPE_TTL_MS) await load();
    if (orgId && !chat!.orgs.has(orgId)) return false;
    if (chat!.conversations.has(conversationId)) return true;
    const missAt = misses.get(conversationId);
    if (missAt !== undefined && now() - missAt < MISS_TTL_MS) return false;
    if (now() - chat!.at > RECHECK_MS) await load();
    if (chat!.conversations.has(conversationId)) return true;
    if (misses.size >= MAX_MISSES) misses.clear();
    misses.set(conversationId, now());
    return false;
  }

  /** The text to send for a chat event (null: not for this person, or nothing to pass on). */
  async function handle(ev: ChatEvent): Promise<string | null> {
    if (ev.type === "chat.access") {
      if (!ev.userIds.includes(userId)) return null;
      const before: Set<string> | null = chat ? new Set((chat as { conversations: Set<string> }).conversations) : null;
      await reload().catch(() => { chat = null; });
      // Conversations the person was just added to: their client is told, as a big conversation's own change event
      // (which names no one) may have been checked against the list before this reload and dropped.
      const after = chat ? (chat as { conversations: Set<string> }).conversations : null;
      if (!before || !after) return null;
      const added = [...after].filter((id) => !before.has(id));
      return added.length
        ? added.map((conversationId) => `event: chat.changed\ndata: ${JSON.stringify({ type: "chat.changed", conversationId, eventId: ev.eventId, at: ev.at })}\n\n`).join("")
        : null;
    }
    if (ev.type === "chat.changed") {
      const named = ev.userIds?.includes(userId) ?? false;
      if (ev.members && ev.userIds && chat) {
        if (named && !ev.left?.includes(userId)) { chat.conversations.add(ev.conversationId); misses.delete(ev.conversationId); }
        else chat.conversations.delete(ev.conversationId);
      }
      const member = ev.userIds ? named : await isMember(ev.conversationId, ev.orgId).catch(() => false);
      return member ? `id: ${ev.eventId}\nevent: chat.changed\ndata: ${JSON.stringify({ type: ev.type, conversationId: ev.conversationId, eventId: ev.eventId, at: ev.at })}\n\n` : null;
    }
    if (ev.type === "chat.typing") {
      if (ev.userId === userId) return null;
      const member = ev.userIds ? ev.userIds.includes(userId) : await isMember(ev.conversationId, ev.orgId).catch(() => false);
      return member ? `event: chat.typing\ndata: ${JSON.stringify({ type: ev.type, conversationId: ev.conversationId, parentId: ev.parentId ?? null, userId: ev.userId, name: ev.name })}\n\n` : null;
    }
    return null;
  }

  return { handle, isMember };
}

type ChatEvent = Extract<StampedEvent, { type: "chat.changed" | "chat.typing" | "chat.access" }>;
export const isChatEvent = (ev: StampedEvent): ev is ChatEvent => ev.type === "chat.changed" || ev.type === "chat.typing" || ev.type === "chat.access";
