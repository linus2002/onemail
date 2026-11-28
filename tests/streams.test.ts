import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { hashPassword } from "@/server/security/crypto";
import { createMailbox } from "@/server/org/provisioning";
import { ingestRaw } from "@/server/mail/ingest";
import { addComment, createGroup, createPost, feed, membership, renderPostHtml } from "@/server/apps/streams";

let orgId: string;
let ann: string, ben: string, cat: string, outsider: string;
let annMailbox: string;

async function colleague(local: string, name: string) {
  const [u] = await getDb().insert(schema.users).values({ email: `${local}@team.test`, displayName: name, passwordHash: await hashPassword("a-very-strong-password") }).returning();
  await getDb().insert(schema.orgMembers).values({ orgId, userId: u!.id, role: "user" });
  await createMailbox(getDb(), { orgId, domainId: null, address: `${local}@team.test`, displayName: name, quotaBytes: 1e9, ownerUserId: u!.id });
  return u!.id;
}
const notesFor = (userId: string) => getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, userId));

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Team", domain: "team.test", localPart: "ann", displayName: "Ann Lee", password: "a-very-strong-password" }, { ip: null, userAgent: null });
  orgId = r.org.id; ann = r.user.id; annMailbox = r.mailbox.id;
  ben = await colleague("ben", "Ben Ito");
  cat = await colleague("cat", "Cat Roy");
  outsider = (await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: null, userAgent: null })).user.id;
});

describe("streams", () => {
  let groupId: string;

  it("creates a group with org members only and notifies them", async () => {
    const { group, missing } = await createGroup(ann, { name: "Launch", description: "Q1 launch", memberEmails: ["ben@team.test", "zed@other.test", "nobody@team.test"] });
    groupId = group.id;
    expect(missing.sort()).toEqual(["nobody@team.test", "zed@other.test"]); // outsiders are never added
    expect((await membership(ann, groupId)).role).toBe("moderator");
    expect((await membership(ben, groupId)).role).toBe("member");
    await expect(membership(cat, groupId)).rejects.toThrow(/not found/);
    expect((await notesFor(ben)).some((n) => n.title.includes('added you to "Launch"'))).toBe(true);
  });

  it("escapes post text, linkifies and highlights only real member mentions", () => {
    const html = renderPostHtml("Hi @Ben Ito <script>x</script> see https://x.io", [{ displayName: "Ben Ito" }]);
    expect(html).toContain('<span class="mention">@Ben Ito</span>');
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain('href="https://x.io"');
  });

  it("posts with mentions notify members; non-members can neither post nor read", async () => {
    await createPost(ann, { groupId, text: "Kickoff tomorrow @Ben Ito @Cat Roy", mentions: [ben, cat] });
    expect((await notesFor(ben)).some((n) => n.title.includes("mentioned you"))).toBe(true);
    expect((await notesFor(cat)).some((n) => n.title.includes("mentioned you"))).toBe(false); // Cat is not a member
    await expect(createPost(cat, { groupId, text: "hi", mentions: [] })).rejects.toThrow(/not found/);
    await expect(createPost(outsider, { groupId, text: "hi", mentions: [] })).rejects.toThrow(/not found/);
    await expect(feed(cat, { groupId })).rejects.toThrow(/not found/);
    expect((await feed(cat, {})).posts).toHaveLength(0);
  });

  it("comments notify the author; the feed aggregates comments and likes", async () => {
    const post = (await feed(ben, { groupId })).posts[0]!;
    await addComment(ben, post.id, "Count me in", []);
    expect((await notesFor(ann)).some((n) => n.title.includes("commented"))).toBe(true);
    await getDb().insert(schema.streamLikes).values({ postId: post.id, userId: ben });
    const view = (await feed(ann, {})).posts[0]!;
    expect(view.comments.map((c) => c.text)).toEqual(["Count me in"]);
    expect(view.likes).toEqual(["Ben Ito"]);
    expect(view.canModerate).toBe(true);
  });

  it("shares an email as a sanitized snapshot, only from the sharer's own mailbox", async () => {
    const raw = Buffer.from("From: Vendor <v@vendor.example>\r\nTo: ann@team.test\r\nSubject: Quote\r\nMessage-ID: <q1@vendor.example>\r\nContent-Type: text/html\r\n\r\n<p>Price: 10<script>bad()</script><img src=\"https://t.example/p.gif\"></p>");
    const [res] = await ingestRaw(raw, { mailFrom: "v@vendor.example", rcptTo: ["ann@team.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const post = await createPost(ann, { groupId, text: "Thoughts on this quote?", mentions: [], share: { mailboxId: annMailbox, messageId: res!.messageId! } });
    expect(post.sharedEmail).toMatchObject({ subject: "Quote", from: "Vendor <v@vendor.example>" });
    expect(post.sharedEmail!.html).not.toMatch(/<script|\ssrc="https/);
    expect(post.sharedEmail!.html).toContain("data-remote-src"); // tracking pixel neutralised
    await expect(createPost(ben, { groupId, text: "x", mentions: [], share: { mailboxId: annMailbox, messageId: res!.messageId! } })).rejects.toThrow(/not found/i);
  });
});
