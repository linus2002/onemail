import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { createShare, listShares, revokeShare, shareAttachment, viewShare } from "@/server/mail/share";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: MailboxContext, annId: string, benId: string, zedId: string, messageId: string, admin: Awaited<ReturnType<typeof adminContext>>;
const tokenOf = (url: string) => url.split("/share/")[1]!;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Shr", domain: "shr.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  annId = r.user.id;
  admin = await adminContext(annId);
  ann = await requireMailbox(annId, (await listAccessibleMailboxes(annId))[0]!.id, "send");
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  benId = (await acceptInvitation((await createInvitation(admin, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  zedId = (await register({ orgName: "Z", domain: "z-shr.test", localPart: "zed", displayName: "Zed", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" })).user.id;
  const raw = ["From: x@far.example", "To: ann@shr.test", "Subject: Contract draft", "Message-ID: <c1@far>", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b"', "",
    "--b", "Content-Type: text/plain", "", "Please review.", "--b", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="terms.txt"', "", "Net 30.", "--b--", ""].join("\r\n");
  await ingestRaw(Buffer.from(raw), { mailFrom: "x@far.example", rcptTo: ["ann@shr.test"] }, { authenticator: async () => ({}) });
  messageId = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann.mailboxId), eq(schema.messages.subject, "Contract draft")) }))!.id;
});

describe("message links", () => {
  it("organization links open only for signed-in people of the organization", async () => {
    const { url } = await createShare(ann, annId, messageId, { access: "org" });
    const t = tokenOf(url);
    expect(await viewShare(t, { userId: benId })).toContain("Please review.");
    await expect(viewShare(t, null)).rejects.toThrow(/Sign in/);
    await expect(viewShare(t, { userId: zedId })).rejects.toThrow(/not found/i);
    await expect(viewShare("not-a-real-token", { userId: benId })).rejects.toThrow(/not found/i);
  });

  it("public links work without signing in, offer attachments only when chosen, and follow the mail policy", async () => {
    const plain = tokenOf((await createShare(ann, annId, messageId, { access: "anyone" })).url);
    expect(await viewShare(plain, null)).not.toContain("terms.txt</a>");
    const withFiles = tokenOf((await createShare(ann, annId, messageId, { access: "anyone", includeAttachments: true })).url);
    const html = await viewShare(withFiles, null);
    const attId = /attachments\/([0-9a-f-]{36})/.exec(html)![1]!;
    expect((await shareAttachment(withFiles, attId, null)).filename).toBe("terms.txt");
    await expect(shareAttachment(plain, attId, null)).rejects.toThrow(/not found/i);

    const policyId = (await listPolicies(admin)).find((p) => p.isDefault)!.id;
    await updatePolicy(admin, policyId, { rules: { publicLinks: false } });
    await expect(createShare(ann, annId, messageId, { access: "anyone" })).rejects.toThrow(/only allows links for people in the organization/);
    await expect(viewShare(plain, null)).rejects.toThrow(/not found/i); // existing public links stop working too
    await updatePolicy(admin, policyId, { rules: { publicLinks: true } });
  });

  it("stops working when revoked or expired, and counts views", async () => {
    const { id, url } = await createShare(ann, annId, messageId, { access: "anyone", expiresInDays: 1 });
    const t = tokenOf(url);
    await viewShare(t, null);
    expect((await listShares(ann, messageId)).find((l) => l.id === id)?.viewCount).toBe(1);
    await getDb().update(schema.messageShares).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.messageShares.id, id));
    await expect(viewShare(t, null)).rejects.toThrow(/not found/i);
    const other = await createShare(ann, annId, messageId, { access: "org" });
    await revokeShare(ann, annId, other.id);
    await expect(viewShare(tokenOf(other.url), { userId: benId })).rejects.toThrow(/not found/i);
    await expect(revokeShare(ann, annId, other.id)).rejects.toThrow(/not found/i);
  });

  it("stores only a hash of the token", async () => {
    const { url } = await createShare(ann, annId, messageId, { access: "org" });
    const rows = await getDb().select({ h: schema.messageShares.tokenHash }).from(schema.messageShares);
    expect(rows.some((r) => r.h === tokenOf(url))).toBe(false);
  });
});
