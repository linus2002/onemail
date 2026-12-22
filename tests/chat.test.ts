import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { getDb, schema } from "@/server/db";
import * as chat from "@/server/chat/service";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, dan: string, zed: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Team", domain: "chat-team.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const invite = async (local: string, name: string) => {
    const inv = await createInvitation(ctx, { displayName: name, localPart: local, domainId, role: "user" });
    return (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  };
  ben = await invite("ben", "Ben Ito");
  cat = await invite("cat", "Cat Roy");
  dan = await invite("dan", "Dan Moe");
  zed = (await register({ orgName: "Other", domain: "chat-other.test", localPart: "zed", displayName: "Zed Ward", password: PW }, client)).user.id;
});

const err = async (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code ?? "error");

describe("team chat", () => {
  it("creates one direct chat per pair, whoever starts it", async () => {
    const a = await chat.openDirect(ann, ben);
    const b = await chat.openDirect(ben, ann);
    const c = await chat.startChat(ann, { userIds: [ben] });
    expect(b.id).toBe(a.id);
    expect(c.id).toBe(a.id);
    expect(a.kind).toBe("dm");
    expect(a.title).toBe("Ben Ito");
    expect(await err(chat.openDirect(ann, ann))).toBe("invalid_input");
  });

  it("keeps other organizations out", async () => {
    expect(await err(chat.openDirect(ann, zed))).toBe("not_found");
    expect(await err(chat.startChat(ann, { userIds: [ben, zed] }))).toBe("not_found");
    const dm = await chat.openDirect(ann, ben);
    expect(await err(chat.listMessages(zed, dm.id))).toBe("not_found");
    expect(await err(chat.postMessage(zed, dm.id, { body: "hi" }))).toBe("not_found");
    expect((await chat.listPeople(zed)).map((p) => p.id)).toEqual([]);
    expect((await chat.listPeople(ann)).map((p) => p.name)).toEqual(["Ben Ito", "Cat Roy", "Dan Moe"]);
  });

  it("lets only members read and post", async () => {
    const dm = await chat.openDirect(ann, ben);
    await chat.postMessage(ann, dm.id, { body: "Hello Ben" });
    expect(await err(chat.listMessages(cat, dm.id))).toBe("not_found");
    expect(await err(chat.postMessage(cat, dm.id, { body: "hi" }))).toBe("not_found");
    expect(await err(chat.getConversation(cat, dm.id))).toBe("not_found");
    const page = await chat.listMessages(ben, dm.id);
    expect(page.messages.map((m) => m.body)).toEqual(["Hello Ben"]);
    expect(await err(chat.postMessage(ann, dm.id, { body: "   " }))).toBe("invalid_input");
    expect(await err(chat.postMessage(ann, dm.id, { body: "x".repeat(4001) }))).toBe("invalid_input");
  });

  it("lets anyone in the organization join a public channel, but not a private one", async () => {
    const pub = await chat.createChannel(ann, { name: "general", description: "Everyone", visibility: "public", userIds: [] });
    const priv = await chat.createChannel(ann, { name: "leads", description: "", visibility: "private", userIds: [ben] });
    expect(await err(chat.createChannel(ben, { name: "General", description: "", visibility: "public", userIds: [] }))).toBe("conflict");
    expect((await chat.browseChannels(cat)).map((c) => c.name)).toEqual(["general"]);
    expect(await chat.browseChannels(zed)).toEqual([]);
    expect(await err(chat.joinChannel(zed, pub.id))).toBe("not_found");
    expect(await err(chat.joinChannel(cat, priv.id))).toBe("not_found");
    const joined = await chat.joinChannel(cat, pub.id);
    expect(joined.members.map((m) => m.name)).toContain("Cat Roy");
    // Private: only owners invite.
    expect(await err(chat.addMembers(ben, priv.id, [cat]))).toBe("forbidden");
    await chat.addMembers(ann, priv.id, [cat]);
    expect((await chat.getConversation(cat, priv.id)).title).toBe("leads");
    expect(await err(chat.addMembers(ann, priv.id, [zed]))).toBe("not_found");
    await chat.leaveConversation(cat, priv.id);
    expect(await err(chat.listMessages(cat, priv.id))).toBe("not_found");
    expect(await err(chat.leaveConversation(ann, (await chat.openDirect(ann, ben)).id))).toBe("invalid_input");
  });

  it("counts unread messages and clears them when read", async () => {
    const g = await chat.startChat(ann, { userIds: [ben, cat], name: "Launch" });
    await chat.postMessage(ann, g.id, { body: "one" });
    await chat.postMessage(ann, g.id, { body: "two" });
    const forBen = (await chat.listConversations(ben, "chats")).find((c) => c.id === g.id)!;
    expect(forBen.unread).toBe(2);
    expect(forBen.lastMessage?.body).toBe("two");
    expect((await chat.listConversations(ann, "chats")).find((c) => c.id === g.id)!.unread).toBe(0);
    expect((await chat.summary(ben)).chats).toBeGreaterThanOrEqual(2);
    await chat.markRead(ben, g.id);
    expect((await chat.listConversations(ben, "chats")).find((c) => c.id === g.id)!.unread).toBe(0);
    expect((await chat.listConversations(ben, "channels")).every((c) => c.kind === "channel")).toBe(true);
  });

  it("keeps replies in threads, listed for those taking part, with unread replies", async () => {
    const ch = await chat.createChannel(ann, { name: "design", description: "", visibility: "public", userIds: [ben, cat] });
    const root = await chat.postMessage(ann, ch.id, { body: "Which logo?" });
    await chat.postMessage(ben, ch.id, { body: "The blue one", parentId: root.id });
    const top = await chat.listMessages(cat, ch.id);
    expect(top.messages.map((m) => m.body)).toEqual(["Which logo?"]);
    expect(top.messages[0]!.replyCount).toBe(1);
    const thread = await chat.getThread(cat, root.id);
    expect(thread.replies.map((r) => r.body)).toEqual(["The blue one"]);
    const annThreads = await chat.listThreads(ann);
    expect(annThreads.map((t) => [t.root.body, t.unread, t.conversationTitle])).toEqual([["Which logo?", true, "design"]]);
    expect((await chat.listThreads(ben))[0]!.unread).toBe(false);
    expect(await chat.listThreads(cat)).toEqual([]); // not started or replied in
    await chat.markThreadRead(ann, root.id);
    expect((await chat.listThreads(ann))[0]!.unread).toBe(false);
    // Replies go to a message of the same conversation, never to a reply.
    const reply = thread.replies[0]!;
    expect(await err(chat.postMessage(ann, ch.id, { body: "x", parentId: reply.id }))).toBe("not_found");
    const other = await chat.openDirect(ann, ben);
    expect(await err(chat.postMessage(ann, other.id, { body: "x", parentId: root.id }))).toBe("not_found");
  });

  it("pins conversations and messages for the person only", async () => {
    const dm = await chat.openDirect(ann, cat);
    const msg = await chat.postMessage(cat, dm.id, { body: "Remember the deadline" });
    await chat.pinMessage(ann, msg.id, true);
    await chat.updateConversation(ann, dm.id, { pinned: true });
    const pins = await chat.listPins(ann);
    expect(pins.messages.map((m) => m.body)).toEqual(["Remember the deadline"]);
    expect(pins.conversations.map((c) => c.id)).toEqual([dm.id]);
    expect((await chat.listPins(cat)).messages).toEqual([]);
    expect(await err(chat.pinMessage(ben, msg.id, true))).toBe("not_found");
    await chat.pinMessage(ann, msg.id, false);
    await chat.updateConversation(ann, dm.id, { pinned: false });
    expect(await chat.listPins(ann)).toEqual({ conversations: [], messages: [] });
  });

  it("lets only the sender edit or delete a message", async () => {
    const dm = await chat.openDirect(ann, dan);
    const msg = await chat.postMessage(ann, dm.id, { body: "Draft" });
    expect(await err(chat.editMessage(dan, msg.id, "Hacked"))).toBe("forbidden");
    expect(await err(chat.deleteMessage(dan, msg.id))).toBe("forbidden");
    expect(await err(chat.editMessage(cat, msg.id, "Hacked"))).toBe("not_found");
    await chat.editMessage(ann, msg.id, "Final");
    let page = await chat.listMessages(dan, dm.id);
    expect(page.messages[0]!.body).toBe("Final");
    expect(page.messages[0]!.editedAt).not.toBeNull();
    await chat.deleteMessage(ann, msg.id);
    page = await chat.listMessages(dan, dm.id);
    expect(page.messages[0]!.deleted).toBe(true);
    expect(page.messages[0]!.body).toBe("");
    expect(await err(chat.editMessage(ann, msg.id, "Back"))).toBe("not_found");
  });

  it("mentions and notifies only people in the conversation", async () => {
    const g = await chat.startChat(ann, { userIds: [ben], name: "Pair" });
    const msg = await chat.postMessage(ann, g.id, { body: "@Ben Ito @Cat Roy look", mentions: [ben, cat, zed, ann] });
    expect(msg.mentions).toEqual([ben]);
    const notes = async (u: string) => getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, u), eq(schema.notifications.kind, "chat")));
    expect((await notes(ben)).map((n) => n.link)).toEqual([`chat:${g.id}`]);
    expect(await notes(cat)).toEqual([]);
    expect(await notes(zed)).toEqual([]);
    expect((await chat.listMentions(ben)).map((m) => m.id)).toEqual([msg.id]);
    expect(await chat.listMentions(cat)).toEqual([]);
  });

  it("searches people, conversations and messages within reach", async () => {
    const r = await chat.search(ann, "logo");
    expect(r.messages.map((m) => m.body)).toEqual(["Which logo?"]);
    expect((await chat.search(zed, "logo")).messages).toEqual([]);
    expect((await chat.search(ann, "ben")).people.map((p) => p.name)).toEqual(["Ben Ito"]);
    expect((await chat.search(ann, "")).people).toEqual([]);
  });

  it("works out presence from heartbeats, activity and the chosen status", async () => {
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo);
    expect(chat.effectiveStatus(undefined, now)).toBe("offline");
    expect(chat.effectiveStatus({ manualStatus: null, lastActiveAt: at(1000), lastHeartbeatAt: at(1000) }, now)).toBe("available");
    expect(chat.effectiveStatus({ manualStatus: null, lastActiveAt: at(6 * 60_000), lastHeartbeatAt: at(1000) }, now)).toBe("idle");
    expect(chat.effectiveStatus({ manualStatus: null, lastActiveAt: at(1000), lastHeartbeatAt: at(3 * 60_000) }, now)).toBe("offline");
    expect(chat.effectiveStatus({ manualStatus: "busy", lastActiveAt: at(6 * 60_000), lastHeartbeatAt: at(1000) }, now)).toBe("busy");
    expect(chat.effectiveStatus({ manualStatus: "busy", lastActiveAt: at(1000), lastHeartbeatAt: at(3 * 60_000) }, now)).toBe("offline");

    expect((await chat.presenceOf([ben])).get(ben)).toBe("offline");
    await chat.heartbeat(ben, true);
    expect((await chat.presenceOf([ben])).get(ben)).toBe("available");
    await chat.setStatus(ben, "away");
    expect((await chat.presenceOf([ben])).get(ben)).toBe("away");
    expect(await chat.myPresence(ben)).toEqual({ status: "away", effective: "away" });
    await chat.setStatus(ben, "offline");
    expect((await chat.listPeople(ann)).find((p) => p.id === ben)!.presence).toBe("offline");
    await chat.setStatus(ben, "available");
    expect((await chat.presenceOf([ben])).get(ben)).toBe("available");
    await chat.heartbeat(ben, false, new Date(Date.now() + 6 * 60_000));
    expect((await chat.presenceOf([ben], Date.now() + 6 * 60_000)).get(ben)).toBe("idle");
  });

  it("puts people one chats with first", async () => {
    const people = await chat.listPeople(ann);
    expect(people[0]!.group).toBe("recent");
    expect(people.filter((p) => p.group === "recent").length).toBeGreaterThan(0);
  });
});

describe("chat reactions, files and typing", () => {
  const file = (name: string, text: string, type = "text/plain") => ({ name, type, data: Buffer.from(text) });

  it("toggles reactions per person, only for members, and counts them", async () => {
    const g = await chat.startChat(ann, { userIds: [ben, cat], name: "Reactions" });
    const msg = await chat.postMessage(ann, g.id, { body: "Ship it?" });
    expect(await chat.toggleReaction(ben, msg.id, "👍")).toEqual({ reacted: true });
    await chat.toggleReaction(cat, msg.id, "👍");
    await chat.toggleReaction(cat, msg.id, "🎉");
    let m = (await chat.listMessages(ann, g.id)).messages.find((x) => x.id === msg.id)!;
    expect(m.reactions).toEqual([
      { emoji: "👍", count: 2, mine: false, names: ["Ben Ito", "Cat Roy"] },
      { emoji: "🎉", count: 1, mine: false, names: ["Cat Roy"] },
    ]);
    // Again: taken back.
    expect(await chat.toggleReaction(ben, msg.id, "👍")).toEqual({ reacted: false });
    m = (await chat.listMessages(cat, g.id)).messages.find((x) => x.id === msg.id)!;
    expect(m.reactions[0]).toMatchObject({ emoji: "👍", count: 1, mine: true });
    // Skin tones and joined emojis are one emoji; text isn't.
    await chat.toggleReaction(ann, msg.id, "👍🏽");
    await chat.toggleReaction(ann, msg.id, "👩‍💻");
    expect(await err(chat.toggleReaction(ann, msg.id, "lol"))).toBe("invalid_input");
    expect(await err(chat.toggleReaction(ann, msg.id, "<b>"))).toBe("invalid_input");
    expect(await err(chat.toggleReaction(ann, msg.id, "😀".repeat(20)))).toBe("invalid_input");
    // Not a member: as if there were no such message.
    expect(await err(chat.toggleReaction(dan, msg.id, "👍"))).toBe("not_found");
    expect(await err(chat.toggleReaction(zed, msg.id, "👍"))).toBe("not_found");
    // Deleting the message takes its reactions with it.
    await chat.deleteMessage(ann, msg.id);
    expect(await err(chat.toggleReaction(ben, msg.id, "👍"))).toBe("not_found");
    expect(await getDb().select().from(schema.chatReactions).where(eq(schema.chatReactions.messageId, msg.id))).toEqual([]);
  });

  it("sends files with a message for the conversation's members only, and deleting the message deletes them", async () => {
    const dm = await chat.openDirect(ann, ben);
    const a = await chat.uploadDraftFile(ann, dm.id, file("plan.txt", "step one"));
    const b = await chat.uploadDraftFile(ann, dm.id, file("dot.png", "png-bytes", "image/png"));
    expect(a).toMatchObject({ filename: "plan.txt", sizeBytes: 8 });
    // Not a member: can't upload. Someone else's draft can't be sent or removed.
    expect(await err(chat.uploadDraftFile(cat, dm.id, file("x.txt", "x")))).toBe("not_found");
    expect(await err(chat.uploadDraftFile(ann, dm.id, file("empty.txt", "")))).toBe("invalid_input");
    expect(await err(chat.postMessage(ben, dm.id, { body: "mine now", fileIds: [a.id] }))).toBe("not_found");
    expect(await err(chat.discardDraftFile(ben, dm.id, a.id))).toBe("not_found");
    // Text is optional with files.
    const msg = await chat.postMessage(ann, dm.id, { body: "", fileIds: [a.id, b.id] });
    expect(msg.body).toBe("");
    expect(msg.files.map((f) => f.filename)).toEqual(["plan.txt", "dot.png"]);
    // A sent file can't be sent again.
    expect(await err(chat.postMessage(ann, dm.id, { body: "again", fileIds: [a.id] }))).toBe("not_found");
    expect(await err(chat.postMessage(ann, dm.id, { body: "" }))).toBe("invalid_input");

    const res = await chat.downloadMessageFile(ben, msg.id, a.id, true);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await res.text()).toBe("step one");
    const img = await chat.downloadMessageFile(ben, msg.id, b.id, false);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(await err(chat.downloadMessageFile(cat, msg.id, a.id, false))).toBe("not_found");
    expect(await err(chat.downloadMessageFile(zed, msg.id, a.id, false))).toBe("not_found");
    // The id of a file of another message doesn't open through this one.
    const other = await chat.postMessage(ann, dm.id, { body: "other" });
    expect(await err(chat.downloadMessageFile(ben, other.id, a.id, false))).toBe("not_found");

    await chat.deleteMessage(ann, msg.id);
    expect(await err(chat.downloadMessageFile(ben, msg.id, a.id, false))).toBe("not_found");
    const left = await getDb().select().from(schema.appFiles).where(eq(schema.appFiles.ownerId, msg.id));
    expect(left).toEqual([]);
  });

  it("limits files: 20 per message, and drafts can be removed", async () => {
    const dm = await chat.openDirect(ann, cat);
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push((await chat.uploadDraftFile(cat, dm.id, file(`f${i}.txt`, `file ${i}`))).id);
    expect(await err(chat.postMessage(cat, dm.id, { body: "all", fileIds: ids }))).toBe("invalid_input");
    await chat.discardDraftFile(cat, dm.id, ids[0]!);
    expect(await err(chat.discardDraftFile(cat, dm.id, ids[0]!))).toBe("not_found");
    const msg = await chat.postMessage(cat, dm.id, { body: "files", fileIds: ids.slice(1, 21) });
    expect(msg.files).toHaveLength(20);
  });

  it("tells only the conversation's members that someone is typing", async () => {
    const { subscribe } = await import("@/server/platform/realtime");
    const g = await chat.startChat(ben, { userIds: [cat], name: "Typing" });
    const seen: { type: string; conversationId?: string; userId?: string; name?: string; userIds?: string[] }[] = [];
    const stop = await subscribe((ev) => { if (ev.type === "chat.typing") seen.push(ev); });
    try {
      await chat.typing(ben, g.id);
      expect(await err(chat.typing(dan, g.id))).toBe("not_found");
      for (let i = 0; i < 40 && !seen.length; i++) await new Promise((r) => setTimeout(r, 50));
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ conversationId: g.id, userId: ben, name: "Ben Ito" });
      expect([...seen[0]!.userIds!].sort()).toEqual([ben, cat].sort());
    } finally { stop(); }
    // Nothing is stored for it.
    expect((await chat.listMessages(cat, g.id)).messages).toEqual([]);
  });
});
