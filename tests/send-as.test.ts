import "./helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { addSendAs, listSendAs, removeSendAs, resendCode, setUserSmtp, updateSendAs, verifySendAs, type SmtpConfig } from "@/server/mail/send-as";
import { prepareReply, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let me: MailboxContext, userId: string, admin: Awaited<ReturnType<typeof adminContext>>;
let relay: { from: string; to: string[]; raw: string; subject: string; text: string }[] = [];
let viaSmtp: { cfg: SmtpConfig; from: string; to: string[]; raw: string }[] = [];
let smtpMode: "ok" | "reject" = "ok";

const compose = (from: string, over: Partial<ComposeInput> = {}): ComposeInput => ({
  from, to: "friend@far.example", cc: "", bcc: "", subject: "Hello", html: "<p>hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const send = async (from: string, subject: string) => { await sendMessage(me, compose(from, { subject }), { undoSeconds: 0 }); await drainJobs(); };
const codeFor = (address: string) => /code: (\d{6})/.exec([...relay].reverse().find((m) => m.to.includes(address))!.subject)![1]!;

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(raw, env) { const p = await simpleParser(raw); relay.push({ ...env, raw: raw.toString("latin1"), subject: p.subject ?? "", text: p.text ?? "" }); return { accepted: env.to, rejected: [] }; } });
  setUserSmtp({
    async verify(cfg) { if (cfg.password !== "smtp-pass") throw Object.assign(new Error("Invalid login"), { responseCode: 535 }); },
    async send(cfg, raw, env) {
      if (smtpMode === "reject") throw Object.assign(new Error("Auth failed"), { responseCode: 535, response: "535 5.7.8 Username and Password not accepted" });
      viaSmtp.push({ cfg, ...env, raw: raw.toString("latin1") }); return { accepted: env.to, rejected: [] };
    },
  });
  const r = await register({ orgName: "Sa", domain: "sa.test", localPart: "ben", displayName: "Ben Ito", password: PW }, client);
  userId = r.user.id;
  admin = await adminContext(userId);
  me = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
  await register({ orgName: "Other", domain: "other.test", localPart: "boss", displayName: "Boss", password: PW }, client);
});
afterAll(() => setUserSmtp(null));
beforeEach(() => { relay = []; viaSmtp = []; });

describe("send mail as", () => {
  it("refuses addresses on domains registered here, and requires the emailed code", async () => {
    await expect(addSendAs(me, userId, { address: "ceo@sa.test", displayName: "CEO" })).rejects.toThrow(/managed by its administrator/);
    await expect(addSendAs(me, userId, { address: "boss@other.test", displayName: "Boss" })).rejects.toThrow(/managed by its administrator/);
    const row = await addSendAs(me, userId, { address: "Ben.Ito@Gmail.com", displayName: "Ben (personal)", replyTo: "ben.replies@gmail.com" });
    expect(row).toMatchObject({ address: "ben.ito@gmail.com", verified: false, via: "relaymail" });
    await expect(sendMessage(me, compose("ben.ito@gmail.com"), { undoSeconds: 0 })).rejects.toThrow(/not allowed to send as/);
    await drainJobs();
    const code = codeFor("ben.ito@gmail.com");
    const wrong = code === "000000" ? "111111" : "000000";
    await expect(verifySendAs(me, userId, row.id, wrong)).rejects.toThrow(/4 tries left/);
    expect(await verifySendAs(me, userId, row.id, code)).toMatchObject({ verified: true });
  });

  it("locks the code after 5 wrong tries; a new code works", async () => {
    const row = await addSendAs(me, userId, { address: "ben@work-old.example", displayName: "Ben" });
    await drainJobs();
    const code = codeFor("ben@work-old.example");
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await expect(verifySendAs(me, userId, row.id, wrong)).rejects.toThrow();
    await expect(verifySendAs(me, userId, row.id, code)).rejects.toThrow(/Too many wrong codes/);
    await resendCode(me, userId, row.id);
    await drainJobs();
    expect(await verifySendAs(me, userId, row.id, codeFor("ben@work-old.example"))).toMatchObject({ verified: true });
  });

  it("sends through Relaymail with an honest Sender and the mailbox as envelope sender", async () => {
    await send("ben.ito@gmail.com", "From my personal address");
    const out = relay.find((m) => m.subject === "From my personal address")!;
    expect(out).toMatchObject({ from: "ben@sa.test", to: ["friend@far.example"] });
    expect(out.raw).toMatch(/^From: "Ben \(personal\)" <ben\.ito@gmail\.com>/m);
    expect(out.raw).toMatch(/^Sender: ben@sa\.test/m);
    expect(out.raw).toMatch(/^Reply-To: ben\.replies@gmail\.com/m);
    const sent = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "From my personal address") });
    expect(sent).toMatchObject({ mailboxId: me.mailboxId, fromAddress: "ben.ito@gmail.com", direction: "outbound" });
  });

  it("can send through the address's own SMTP server (checked before saving)", async () => {
    const [row] = (await listSendAs(me.mailboxId)).addresses.filter((a) => a.address === "ben.ito@gmail.com");
    await expect(updateSendAs(me, userId, row!.id, { smtp: { host: "203.0.113.9", port: 587, security: "starttls", username: "ben.ito@gmail.com", password: "nope" } })).rejects.toThrow(/app password/);
    await updateSendAs(me, userId, row!.id, { smtp: { host: "203.0.113.9", port: 587, security: "starttls", username: "ben.ito@gmail.com", password: "smtp-pass" } });
    await send("ben.ito@gmail.com", "Via Gmail SMTP");
    expect(relay.some((m) => m.subject === "Via Gmail SMTP")).toBe(false);
    const out = viaSmtp.at(-1)!;
    expect(out).toMatchObject({ from: "ben.ito@gmail.com", to: ["friend@far.example"], cfg: { host: "203.0.113.9", username: "ben.ito@gmail.com", password: "smtp-pass" } });
    expect(out.raw).not.toMatch(/^Sender:/m); // the provider really sends it
    expect(JSON.stringify(await listSendAs(me.mailboxId))).not.toContain("smtp-pass");
  });

  it("reports SMTP failures in Settings and bounces the message", async () => {
    smtpMode = "reject";
    await sendMessage(me, compose("ben.ito@gmail.com", { subject: "Will fail" }), { undoSeconds: 0 });
    await drainJobs().catch(() => undefined); // the delivery job fails permanently
    smtpMode = "ok";
    const row = (await listSendAs(me.mailboxId)).addresses.find((a) => a.address === "ben.ito@gmail.com")!;
    expect(row.lastError).toMatch(/Username and Password not accepted/);
    const bounce = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Undelivered Mail Returned to Sender: Will fail") });
    expect(bounce?.mailboxId).toBe(me.mailboxId);
  });

  it("replies to mail sent to that address use it as From", async () => {
    await ingestRaw(Buffer.from(`From: friend@far.example\r\nTo: ben.ito@gmail.com\r\nSubject: Fetched from Gmail\r\nMessage-ID: <f1@far>\r\n\r\nhey\r\n`), { mailFrom: "friend@far.example", rcptTo: ["ben@sa.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Fetched from Gmail") });
    expect((await prepareReply(me, msg!.id, "reply")).from).toBe("ben.ito@gmail.com");
  });

  it("follows the mail policy, and removing an address stops it", async () => {
    const policyId = (await listPolicies(admin)).find((p) => p.isDefault)!.id;
    await updatePolicy(admin, policyId, { rules: { sendMailAs: false } });
    await expect(sendMessage(me, compose("ben.ito@gmail.com"), { undoSeconds: 0 })).rejects.toThrow(/not allowed to send as/);
    await expect(addSendAs(me, userId, { address: "x@far.example", displayName: "X" })).rejects.toThrow(/doesn't allow/);
    await updatePolicy(admin, policyId, { rules: { sendMailAs: true } });
    const row = (await listSendAs(me.mailboxId)).addresses.find((a) => a.address === "ben@work-old.example")!;
    await removeSendAs(me, userId, row.id);
    await expect(sendMessage(me, compose("ben@work-old.example"), { undoSeconds: 0 })).rejects.toThrow(/not allowed to send as/);
  });
});
