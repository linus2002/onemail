import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { linkStatus, revoke, sendCode, verifyCode, viewSecure } from "@/server/mail/confidential";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext;
const outgoing: { raw: string; to: string[] }[] = [];
const compose = (over: Partial<ComposeInput>): ComposeInput => ({ from: "ann@conf.test", to: "bob@far.example", cc: "", bcc: "", subject: "Salary review", html: "<p>Your new salary is 123,456.</p>",
  plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over } as ComposeInput);
// The notice is quoted-printable: long lines are soft-wrapped with "=" at the end.
const tokenIn = (raw: string) => /\/secure\/([A-Za-z0-9_-]{20,})/.exec(raw.replace(/=\r?\n/g, ""))?.[1] ?? "";

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Conf", domain: "conf.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  setTransport({ async send(raw, env) { outgoing.push({ raw: raw.toString("latin1"), to: env.to }); return { accepted: env.to, rejected: [] }; } });
});

describe("confidential mail", () => {
  it("sends a notice with a link instead of the message, and the link shows it", async () => {
    await sendMessage(ctx, compose({ confidential: { expiresDays: 7, passcode: false } }), { undoSeconds: 0 });
    await drainJobs();
    const notice = outgoing.find((o) => o.to.includes("bob@far.example"))!;
    expect(notice.raw).toContain("Confidential: Salary review");
    expect(notice.raw).not.toContain("123,456");
    const view = await viewSecure(tokenIn(notice.raw), null);
    expect(view).toMatchObject({ state: "ok", subject: "Salary review", recipient: "bob@far.example" });
    expect((view as { html: string }).html).toContain("123,456");
    const sent = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, "Salary review")) }))!;
    expect(sent.confidential?.expiresAt).toBeTruthy();
    expect((await linkStatus(sent.id))[0]!.viewedAt).toBeTruthy();
    // No delivery of the real message was queued.
    expect(await getDb().select().from(schema.deliveries).where(eq(schema.deliveries.messageId, sent.id))).toHaveLength(0);
  });

  it("asks for a one-time code by email when a passcode is set", async () => {
    await sendMessage(ctx, compose({ subject: "Board minutes", to: "carol@far.example", confidential: { expiresDays: 1, passcode: true } }), { undoSeconds: 0 });
    await drainJobs();
    const token = tokenIn(outgoing.find((o) => o.raw.includes("Confidential: Board minutes"))!.raw);
    expect(await viewSecure(token, null)).toMatchObject({ state: "passcode", subject: "" });
    await sendCode(token);
    await drainJobs();
    const code = /Your code: (\d{6})/.exec(outgoing.at(-1)!.raw)?.[1]!;
    await expect(verifyCode(token, "000000")).rejects.toThrow(/isn't right/);
    const { access } = await verifyCode(token, code);
    expect(await viewSecure(token, access)).toMatchObject({ state: "ok", subject: "Board minutes" });
    expect(await viewSecure(token, "123.forged")).toMatchObject({ state: "passcode" });
    await expect(verifyCode(token, code)).rejects.toThrow(/expired/); // a code works once
  });

  it("stops working when revoked or expired", async () => {
    const sent = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, "Salary review")) }))!;
    const token = tokenIn(outgoing.find((o) => o.raw.includes("Confidential: Salary review"))!.raw);
    await revoke(ctx.mailboxId, sent.id);
    expect(await viewSecure(token, null)).toMatchObject({ state: "revoked", subject: "" });
    const minutes = (await getDb().query.messages.findFirst({ where: like(schema.messages.subject, "Board minutes") }))!;
    await getDb().update(schema.messages).set({ confidential: { ...minutes.confidential!, expiresAt: new Date(Date.now() - 1000).toISOString() } }).where(eq(schema.messages.id, minutes.id));
    const token2 = tokenIn(outgoing.find((o) => o.raw.includes("Confidential: Board minutes"))!.raw);
    expect(await viewSecure(token2, null)).toMatchObject({ state: "expired" });
    await expect(viewSecure("not-a-real-token-at-all-xxxx", null)).rejects.toThrow(/not found/i);
  });

  it("can't be combined with S/MIME or OpenPGP", async () => {
    await expect(sendMessage(ctx, compose({ confidential: { expiresDays: 7, passcode: false }, smime: { sign: true, encrypt: false } }), { undoSeconds: 0 })).rejects.toThrow(/can't also be signed or encrypted/);
    await expect(sendMessage(ctx, compose({ confidential: { expiresDays: 7, passcode: false }, pgp: { sign: true, encrypt: false } }), { undoSeconds: 0 })).rejects.toThrow(/can't also be signed or encrypted/);
  });
});
