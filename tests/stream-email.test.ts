import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createGroup, feed } from "@/server/apps/streams";
import { postTextFromMail, setPostByEmail } from "@/server/apps/stream-email";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const ids: Record<string, string> = {};
let groupId = "";

const mail = (from: string, to: string, subject: string, body: string, attachment?: { name: string; data: string }) => {
  const head = `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@se.test>\r\nMIME-Version: 1.0\r\n`;
  if (!attachment) return Buffer.from(`${head}Content-Type: text/plain; charset=utf-8\r\n\r\n${body.replace(/\n/g, "\r\n")}\r\n`);
  return Buffer.from(`${head}Content-Type: multipart/mixed; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body.replace(/\n/g, "\r\n")}\r\n`
    + `--b1\r\nContent-Type: text/plain; name="${attachment.name}"\r\nContent-Disposition: attachment; filename="${attachment.name}"\r\n\r\n${attachment.data}\r\n--b1--\r\n`);
};
const send = (raw: Buffer, from: string, to: string, opts: Parameters<typeof ingestRaw>[2]) => ingestRaw(raw, { mailFrom: from, rcptTo: [to] }, opts);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Se", domain: "se.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ids.ann = r.user.id;
  await verifyDomains();
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const who of ["ben", "cy"]) {
    const inv = await createInvitation(ctx, { displayName: who === "ben" ? "Ben" : "Cy", localPart: who, domainId, role: "user" });
    ids[who] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  groupId = (await createGroup(ids.ann!, { name: "Team", description: "", memberEmails: ["ben@se.test"] })).group.id;
});

describe("post to a Streams group by email", () => {
  it("turns members' mail into posts, refuses everyone else, and stops when turned off", async () => {
    await expect(setPostByEmail(ids.ben!, groupId, true)).rejects.toThrow(/moderators/);
    const { postAddress } = await setPostByEmail(ids.ann!, groupId, true);
    expect(postAddress).toMatch(/^streams\.[a-z0-9]{10}@se\.test$/);

    const body = "Hi @Ann\n\nWe shipped it.\n\nOn Mon, 1 Mar 2027, Ann <ann@se.test> wrote:\n> the old text\n-- \nBen, Engineering";
    const r = await send(mail("Ben <ben@se.test>", postAddress!, "Weekly update", body, { name: "notes.txt", data: "release notes" }), "ben@se.test", postAddress!, { trustedLocal: true });
    expect(r).toEqual([{ address: postAddress, status: "delivered" }]);
    const { posts } = await feed(ids.ann!, { groupId });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.authorName).toBe("Ben");
    expect(posts[0]!.text).toBe("**Weekly update**\n\nHi @Ann\n\nWe shipped it.");
    expect(posts[0]!.files.map((f) => f.filename)).toEqual(["notes.txt"]);
    const notes = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, ids.ann!));
    expect(notes.some((n) => n.title.includes("mentioned you"))).toBe(true);
    // No mailbox got a copy.
    expect((await getDb().select().from(schema.messages).where(eq(schema.messages.subject, "Weekly update"))).length).toBe(0);

    // Not a member, or not proven to be the member: refused.
    const cy = await send(mail("cy@se.test", postAddress!, "Hello", "hi"), "cy@se.test", postAddress!, { trustedLocal: true });
    expect(cy[0]).toMatchObject({ status: "rejected" });
    const forged = await send(mail("ben@se.test", postAddress!, "Forged", "hi"), "x@evil.example", postAddress!, { authenticator: async () => ({ dmarc: "fail" }) });
    expect(forged[0]).toMatchObject({ status: "rejected" });
    // From outside with DMARC passing for the member's address: accepted.
    const outside = await send(mail("ben@se.test", postAddress!, "", "From my phone"), "ben@se.test", postAddress!, { authenticator: async () => ({ dmarc: "pass", spf: "pass", dkim: "pass" }) });
    expect(outside[0]).toMatchObject({ status: "delivered" });
    expect((await feed(ids.ben!, { groupId })).posts.map((p) => p.text)).toEqual(["From my phone", "**Weekly update**\n\nHi @Ann\n\nWe shipped it."]);

    // A new address ends the old one; turning it off ends it too.
    const next = (await setPostByEmail(ids.ann!, groupId, true)).postAddress!;
    expect(next).not.toBe(postAddress);
    expect((await send(mail("ben@se.test", postAddress!, "Old", "x"), "ben@se.test", postAddress!, { trustedLocal: true }))[0]).toMatchObject({ status: "unknown" });
    await setPostByEmail(ids.ann!, groupId, false);
    expect((await send(mail("ben@se.test", next, "Off", "x"), "ben@se.test", next, { trustedLocal: true }))[0]).toMatchObject({ status: "unknown" });
  });

  it("keeps the new text only", () => {
    expect(postTextFromMail("Re: Plan", "Sounds good\n\n> earlier\n> more")).toBe("**Plan**\n\nSounds good");
    expect(postTextFromMail("", "Line one\nOn second thought, yes\n\n-- \nsig")).toBe("Line one\nOn second thought, yes");
    expect(postTextFromMail("Only a subject", "")).toBe("**Only a subject**");
  });
});
