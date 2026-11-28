import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb } from "./helpers";
import { createSession, login, register, resolveSession } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { adminResetLink, lookupReset, recoveryStatus, removeRecoveryEmail, requestPasswordReset, resendVerification, resetPassword, setRecoveryEmail, verifyRecoveryEmail } from "@/server/auth/recovery";
import { setTransport } from "@/server/mail/delivery";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
const NEW_PW = "another-strong-passw0rd";
let outbox: { to: string; subject: string; text: string }[] = [];
let ctx: Awaited<ReturnType<typeof adminContext>>;
let annId: string, benId: string, domainId: string;

const sent = () => drainJobs().then(() => outbox);
const linkIn = (text: string, path: string) => new RegExp(`${path}/([A-Za-z0-9_-]+)`).exec(text)?.[1];
const lastTo = (to: string) => [...outbox].reverse().find((m) => m.to === to);

beforeAll(async () => {
  await resetDb();
  setTransport({
    async send(raw, env) {
      const p = await simpleParser(raw);
      for (const to of env.to) outbox.push({ to, subject: p.subject ?? "", text: p.text ?? "" });
      return { accepted: env.to, rejected: [] };
    },
  });
  const r = await register({ orgName: "Rec", domain: "rec.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  annId = r.user.id;
  ctx = await adminContext(annId);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
});
beforeEach(() => { outbox = []; });

describe("recovery email", () => {
  it("needs the current password, refuses the account's own address, and must be confirmed", async () => {
    await expect(setRecoveryEmail(benId, "ben@personal.example", "wrong")).rejects.toThrow(/incorrect/);
    await expect(setRecoveryEmail(benId, "ben@rec.test", PW)).rejects.toThrow(/outside this account/);
    expect(await setRecoveryEmail(benId, "Ben@Personal.example", PW)).toMatchObject({ email: "ben@personal.example", verified: false });
    const mail = lastTo("ben@personal.example") ?? (await sent(), lastTo("ben@personal.example"));
    const token = linkIn(mail!.text, "/verify-email")!;
    expect(token).toBeTruthy();
    // Unconfirmed addresses don't get reset links.
    outbox = [];
    await requestPasswordReset("ben@rec.test", client);
    expect((await sent()).length).toBe(0);

    expect(await verifyRecoveryEmail(token)).toEqual({ email: "ben@personal.example" });
    await expect(verifyRecoveryEmail(token)).rejects.toThrow(/no longer valid/);
    expect((await recoveryStatus(benId)).verified).toBe(true);
    await expect(resendVerification(benId)).rejects.toThrow(/already verified/);
  });

  it("changing it tells the old address, and an old link can't confirm the new one", async () => {
    await setRecoveryEmail(benId, "ben2@personal.example", PW);
    await sent();
    expect(lastTo("ben@personal.example")?.subject).toBe("Your recovery email was changed");
    const first = linkIn(lastTo("ben2@personal.example")!.text, "/verify-email")!;
    await resendVerification(benId);
    await sent();
    await expect(verifyRecoveryEmail(first)).rejects.toThrow(/no longer valid/); // superseded by the resend
    await verifyRecoveryEmail(linkIn(lastTo("ben2@personal.example")!.text, "/verify-email")!);
    expect(await recoveryStatus(benId)).toMatchObject({ email: "ben2@personal.example", verified: true });
  });
});

describe("password reset", () => {
  it("gives the same answer for unknown accounts and sends nothing", async () => {
    await expect(requestPasswordReset("nobody@rec.test", client)).resolves.toBeUndefined();
    await expect(requestPasswordReset("not-an-email", client)).resolves.toBeUndefined();
    expect((await sent()).length).toBe(0);
  });

  it("resets with a single-use link, signs out everywhere, keeps the policy, and notifies", async () => {
    const before = await createSession(benId, client, false);
    await requestPasswordReset("BEN@rec.test", client);
    await sent();
    const mail = lastTo("ben2@personal.example")!;
    expect(mail.subject).toBe("Reset your Relaymail password");
    const token = linkIn(mail.text, "/reset-password")!;
    expect(await lookupReset(token)).toMatchObject({ state: "valid", email: "ben@rec.test" });

    // A rejected password doesn't use up the link.
    await expect(resetPassword(token, "short", client)).rejects.toThrow();
    expect((await lookupReset(token)).state).toBe("valid");

    outbox = [];
    await resetPassword(token, NEW_PW, client);
    expect((await lookupReset(token)).state).toBe("used");
    await expect(resetPassword(token, "yet-another-passw0rd!", client)).rejects.toThrow(/no longer valid/);
    expect(await resolveSession(before.token)).toBeNull();
    await expect(login("ben@rec.test", PW, client)).rejects.toThrow(/Incorrect/);
    expect((await login("ben@rec.test", NEW_PW, client)).status).toBe("ok");
    await sent();
    expect(outbox.filter((m) => m.subject === "Your password was reset").map((m) => m.to)).toContain("ben2@personal.example");
    // The notice to the account itself is delivered locally into its inbox.
    const inbox = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Your password was reset") });
    expect(inbox).toBeTruthy();
    // The reset link was never stored in plain text.
    const { rows } = await getPool().query("select payload::text as p from jobs where queue = 'account.email'");
    expect(rows.some((r: { p: string }) => r.p.includes(token))).toBe(false);
  });

  it("only the newest link works, and requests are rate limited", async () => {
    await getPool().query("delete from auth_tokens where kind = 'password_reset'");
    await requestPasswordReset("ben@rec.test", client);
    await sent();
    const first = linkIn(lastTo("ben2@personal.example")!.text, "/reset-password")!;
    await requestPasswordReset("ben@rec.test", client);
    await requestPasswordReset("ben@rec.test", client);
    await requestPasswordReset("ben@rec.test", client); // 4th within the hour: ignored
    await sent();
    expect(outbox.filter((m) => m.subject === "Reset your Relaymail password")).toHaveLength(3);
    expect((await lookupReset(first)).state).toBe("used");
  });

  it("a completed reset clears the failed sign-in lockout", async () => {
    for (let i = 0; i < 8; i++) await login("ben@rec.test", "wrong-password", client).catch(() => undefined);
    await expect(login("ben@rec.test", NEW_PW, client)).rejects.toThrow(/Too many/);
    await getPool().query("delete from auth_tokens where kind = 'password_reset'");
    await requestPasswordReset("ben@rec.test", client);
    await sent();
    await resetPassword(linkIn(lastTo("ben2@personal.example")!.text, "/reset-password")!, "fresh-strong-passw0rd", client);
    expect((await login("ben@rec.test", "fresh-strong-passw0rd", client)).status).toBe("ok");
  }, 120_000);

  it("removing the recovery email stops reset emails", async () => {
    await sent(); outbox = []; // notices queued by the previous test
    await removeRecoveryEmail(benId, "fresh-strong-passw0rd");
    await getPool().query("delete from auth_tokens where kind = 'password_reset'");
    await requestPasswordReset("ben@rec.test", client);
    expect(await sent()).toEqual([]);
  });
});

describe("admin reset link and invitations", () => {
  it("lets admins create a link, with guards for admins and the super admin", async () => {
    const r = await adminResetLink(ctx, benId);
    expect(r.emailedTo).toBeNull();
    expect((await lookupReset(r.url.split("/").pop()!)).state).toBe("valid");
    await expect(adminResetLink(ctx, annId)).rejects.toThrow(/own password/);

    const inv = await createInvitation(ctx, { displayName: "Cy Admin", localPart: "cy", domainId, role: "admin" });
    const cyId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
    const cyCtx = await adminContext(cyId);
    await expect(adminResetLink(cyCtx, annId)).rejects.toThrow(/super administrator/);
    const inv2 = await createInvitation(ctx, { displayName: "Di Admin", localPart: "di", domainId, role: "admin" });
    const diId = (await acceptInvitation(inv2.url.split("/").pop()!, { password: PW })).user.id;
    await expect(adminResetLink(cyCtx, diId)).rejects.toThrow(/Only the super administrator/);
    await expect(adminResetLink(ctx, diId)).resolves.toHaveProperty("url");
    const logged = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.user.password_reset_link"));
    expect(logged.length).toBe(2);
  });

  it("an invitation's delivery address becomes the recovery email, pending confirmation", async () => {
    const inv = await createInvitation(ctx, { displayName: "Eve Ng", localPart: "eve", domainId, role: "user", notifyEmail: "eve@home.example" });
    const eveId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
    expect(await recoveryStatus(eveId)).toMatchObject({ email: "eve@home.example", verified: false });
    await sent();
    expect(outbox.some((m) => m.to === "eve@home.example" && m.subject === "Confirm your recovery email")).toBe(true);
    const pending = await getDb().select().from(schema.authTokens).where(and(eq(schema.authTokens.kind, "email_verify"), eq(schema.authTokens.userId, eveId), isNull(schema.authTokens.usedAt)));
    expect(pending).toHaveLength(1);
  });
});
