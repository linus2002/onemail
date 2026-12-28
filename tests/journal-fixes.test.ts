import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { submitRaw } from "@/server/access/submission";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { buildReport, isReport, journalJob, JOURNAL_QUEUE, setJournalSettings } from "@/server/mail/journal";
import { sendSystemMessage } from "@/server/mail/system-send";
import { PermanentJobError } from "@/server/platform/jobs";
import { blobStore } from "@/server/platform/storage";
import { getDb, schema } from "@/server/db";

let orgId: string, annId: string, annMb: string;
const wire: { raw: string; to: string[] }[] = [];
let failWith: { responseCode: number; message: string } | null = null;
const reports = (subject: string) => wire.filter((w) => w.to.includes("archive@vault.example") && w.raw.includes(`Journal: ${subject}`));
const auth = { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Jfix", domain: "jfix.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id; annId = r.user.id;
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  await acceptInvitation((await createInvitation(ctx, { displayName: "Bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" });
  annMb = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  setTransport({ async send(raw, env) {
    if (failWith) throw Object.assign(new Error(failWith.message), failWith);
    wire.push({ raw: raw.toString("latin1"), to: env.to }); return { accepted: env.to, rejected: [] };
  } });
  await setJournalSettings({ orgId, permissions: new Set(["ediscovery"]) }, { address: "archive@vault.example", scope: "all" });
});

describe("journaling fixes", () => {
  it("journals mail sent from a mail app (SMTP submission / ActiveSync) once, with every recipient", async () => {
    const raw = Buffer.from("From: Ann <ann@jfix.test>\r\nTo: carol@far.example\r\nCc: bob@jfix.test\r\nSubject: From the app\r\n\r\nhello\r\n");
    await submitRaw({ userId: annId, email: "ann@jfix.test", displayName: "Ann", mailboxId: annMb, orgId }, "ann@jfix.test", ["carol@far.example", "bob@jfix.test", "dan@far.example"], raw);
    await drainJobs();
    const r = reports("From the app");
    expect(r).toHaveLength(1); // not again when Bob's local copy arrives
    expect(r[0]!.raw).toMatch(/Direction: sent/);
    expect(r[0]!.raw).toMatch(/Recipients: .*dan@far\.example/);
  });

  it("journals automatic mail (system messages) once", async () => {
    const raw = Buffer.from("From: ann@jfix.test\r\nTo: carol@far.example, bob@jfix.test\r\nSubject: Auto note\r\nMessage-ID: <auto1@jfix.test>\r\n\r\nauto\r\n");
    await sendSystemMessage(annMb, raw, "ann@jfix.test", ["carol@far.example", "bob@jfix.test"], { subject: "Auto note" });
    await drainJobs();
    expect(reports("Auto note")).toHaveLength(1);
  });

  it("ignores an X-Relaymail-Journal header added outside; only the server's keyed marker counts", async () => {
    await ingestRaw(Buffer.from("From: x@far.example\r\nTo: ann@jfix.test\r\nSubject: Sneaky\r\nMessage-ID: <sneaky@far.example>\r\nX-Relaymail-Journal: report\r\n\r\nhide me\r\n"),
      { mailFrom: "x@far.example", rcptTo: ["ann@jfix.test"] }, auth);
    await drainJobs();
    expect(reports("Sneaky")).toHaveLength(1);
    const genuine = await buildReport(Buffer.from("Subject: x\r\n\r\nx"), { sender: "a@b.c", recipients: ["d@e.f"], subject: "x", messageId: null, direction: "sent", from: "postmaster@jfix.test", to: "archive@vault.example" });
    expect(isReport(genuine)).toBe(true);
    expect(isReport(Buffer.from(genuine.toString("latin1").replace(/t=[0-9a-f]{32}/, `t=${"0".repeat(32)}`), "latin1"))).toBe(false);
  });

  it("journals encrypted mail to several recipients once, listing all of them", async () => {
    const raw = Buffer.from("From: x@far.example\r\nTo: ann@jfix.test, bob@jfix.test\r\nSubject: Sealed\r\nMessage-ID: <sealed@far.example>\r\nMIME-Version: 1.0\r\n"
      + "Content-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\"; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: application/pgp-encrypted\r\n\r\nVersion: 1\r\n"
      + "--b\r\nContent-Type: application/octet-stream\r\n\r\n-----BEGIN PGP MESSAGE-----\r\n\r\nbm90IHJlYWxseQ==\r\n-----END PGP MESSAGE-----\r\n--b--\r\n");
    await ingestRaw(raw, { mailFrom: "x@far.example", rcptTo: ["ann@jfix.test", "bob@jfix.test"] }, auth);
    await drainJobs();
    const r = reports("Sealed");
    expect(r).toHaveLength(1);
    expect(r[0]!.raw).toMatch(/Recipients: ann@jfix\.test, bob@jfix\.test/);
  });

  it("keeps retrying a report for the queue's whole allowance, then records the failure for admins", async () => {
    const { key } = await blobStore().put(Buffer.from("Subject: Lost\r\n\r\nx"));
    const p = { orgId, blobKey: key, sender: "ann@jfix.test", recipients: ["carol@far.example"], subject: "Lost", messageId: "<lost@jfix.test>", direction: "sent", to: "archive@vault.example" };
    failWith = { responseCode: 421, message: "421 try later" };
    try {
      // Attempt 7 of 16: an ordinary (retryable) error, not given up after ~15 minutes as before.
      const early = await journalJob(p, { attempt: 7, maxAttempts: 16 }).then(() => null, (e: unknown) => e);
      expect(early).toBeInstanceOf(Error);
      expect(early).not.toBeInstanceOf(PermanentJobError);
      const last = await journalJob(p, { attempt: 16, maxAttempts: 16 }).then(() => null, (e: unknown) => e);
      expect(last).toBeInstanceOf(PermanentJobError);
    } finally { failWith = null; }
    const logged = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.orgId, orgId), eq(schema.auditLogs.action, "mail.journal_failed")) });
    expect(logged?.meta).toMatchObject({ to: "archive@vault.example", subject: "Lost" });
    const job = await getDb().query.jobs.findFirst({ where: eq(schema.jobs.queue, JOURNAL_QUEUE) });
    expect(job?.maxAttempts).toBe(16);
  });
});
