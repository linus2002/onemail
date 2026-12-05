import "./helpers";
// These tests send X-Forwarded-For as a proxy would; trust one proxy hop (the default, 0, ignores the header).
process.env.TRUST_PROXY = "1";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { beginTotpSetup, changePassword, confirmTotpSetup, disableTotp, login, register, resolveSession } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { orgSignIns, requirePasswordChange, securityOverview, updateSecurity } from "@/server/admin/security";
import { ipAllowed, parseSecurity } from "@/server/auth/security-policy";
import { sessionUser, SESSION_COOKIE } from "@/server/api/http";
import { totp } from "@/server/security/crypto";
import { getDb, getPool, schema } from "@/server/db";

const PW = "a-very-strong-password";
const OFFICE = "203.0.113.10";
const client = (ip = OFFICE) => ({ ip, userAgent: "vitest" });
let ctx: Awaited<ReturnType<typeof adminContext>>;
let annId: string, benId: string, domainId: string;
let benPw = PW;

const req = (token: string, ip = OFFICE) => new NextRequest("http://localhost/api/me", { headers: { cookie: `${SESSION_COOKIE}=${token}`, "x-forwarded-for": ip } });
const signIn = async (email: string, password: string, ip = OFFICE) => (await login(email, password, client(ip))).token;
const policy = (raw: unknown) => updateSecurity(ctx, raw, OFFICE);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Safe", domain: "safe.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client());
  annId = r.user.id;
  ctx = await adminContext(annId);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
});

beforeEach(async () => {
  await policy({});
  await getPool().query("update users set must_change_password = false, totp_enabled_at = null, totp_secret_enc = null");
});

describe("password policy", () => {
  it("enforces length and character rules on changes and invitations", async () => {
    await policy({ password: { minLength: 14, requireNumber: true, requireSymbol: true } });
    const tok = await signIn("ben@safe.test", benPw);
    const sid = (await resolveSession(tok))!.sessionId;
    await expect(changePassword(benId, benPw, "short-1!", sid)).rejects.toThrow(/at least 14/);
    await expect(changePassword(benId, benPw, "no-digits-here-at-all!", sid)).rejects.toThrow(/number/);
    await expect(changePassword(benId, benPw, "nosymbols12345678", sid)).rejects.toThrow(/symbol/);
    await changePassword(benId, benPw, "Better-pass-2024!", sid);
    benPw = "Better-pass-2024!";
    const inv = await createInvitation(ctx, { displayName: "Cy", localPart: "cy", domainId, role: "user" });
    await expect(acceptInvitation(inv.url.split("/").pop()!, { password: "weakbutlongenough" })).rejects.toThrow(/number/);
  });

  it("prevents reusing recent passwords", async () => {
    await policy({ password: { preventReuse: 2 } });
    const sid = (await resolveSession(await signIn("ben@safe.test", benPw)))!.sessionId;
    await expect(changePassword(benId, benPw, benPw, sid)).rejects.toThrow(/not used for your last 2/);
    await changePassword(benId, benPw, "third-password-xyz", sid);
    await expect(changePassword(benId, "third-password-xyz", benPw, sid)).rejects.toThrow(/last 2/);
    await changePassword(benId, "third-password-xyz", "fourth-password-xyz", sid);
    benPw = "fourth-password-xyz";
  });

  it("requires a password change after expiry or when an admin asks, and blocks the app until then", async () => {
    const tok = await signIn("ben@safe.test", benPw);
    await requirePasswordChange(ctx, benId);
    expect((await resolveSession(tok))!.requiredActions).toEqual(["password_change"]);
    await expect(sessionUser(req(tok))).rejects.toMatchObject({ code: "action_required" });
    expect((await sessionUser(req(tok), { allowRestricted: true })).userId).toBe(benId);
    await changePassword(benId, benPw, "fifth-password-xyz", (await resolveSession(tok))!.sessionId);
    benPw = "fifth-password-xyz";
    expect((await sessionUser(req(tok))).userId).toBe(benId);

    await policy({ password: { expiryDays: 30 } });
    await getPool().query("update users set password_changed_at = now() - interval '40 days' where id = $1", [benId]);
    expect((await resolveSession(tok))!.requiredActions).toEqual(["password_change"]);
    expect((await securityOverview(ctx, OFFICE)).people.find((p) => p.userId === benId)!.passwordExpired).toBe(true);
    await getPool().query("update users set password_changed_at = now() where id = $1", [benId]);
  });
});

describe("two-factor enforcement", () => {
  it("requires set-up for the chosen people and stops them turning it off", async () => {
    const annTok = await signIn("ann@safe.test", PW);
    const benTok = await signIn("ben@safe.test", benPw);
    await policy({ mfa: { enforce: "admins" } });
    expect((await resolveSession(annTok))!.requiredActions).toEqual(["mfa_setup"]);
    expect((await resolveSession(benTok))!.requiredActions).toEqual([]);
    await policy({ mfa: { enforce: "everyone" } });
    expect((await resolveSession(benTok))!.requiredActions).toEqual(["mfa_setup"]);

    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    expect((await resolveSession(benTok))!.requiredActions).toEqual([]);
    await expect(disableTotp(benId, benPw)).rejects.toThrow(/requires two-factor/);
    await policy({ mfa: { enforce: "off" } });
    await disableTotp(benId, benPw);
  });
});

describe("session limits", () => {
  it("ends idle and over-age sessions", async () => {
    await policy({ sessions: { idleTimeoutMinutes: 30, maxLifetimeHours: 8 } });
    const idle = await signIn("ben@safe.test", benPw);
    const old = await signIn("ben@safe.test", benPw);
    const fresh = await signIn("ben@safe.test", benPw);
    await getPool().query("update sessions set last_seen_at = now() - interval '45 minutes' where id = $1", [(await resolveSession(idle))!.sessionId]);
    await getPool().query("update sessions set created_at = now() - interval '9 hours' where id = $1", [(await resolveSession(old))!.sessionId]);
    expect(await resolveSession(idle)).toBeNull();
    expect(await resolveSession(old)).toBeNull();
    expect(await resolveSession(fresh)).not.toBeNull();
  });
});

describe("allowed IP addresses", () => {
  it("matches addresses and ranges, including IPv4-mapped IPv6", () => {
    const r = parseSecurity({ ipRestriction: { enabled: true, allowed: ["203.0.113.0/24", "2001:db8::/32", "198.51.100.7"] } }).ipRestriction;
    expect(ipAllowed(r, "203.0.113.200")).toBe(true);
    expect(ipAllowed(r, "::ffff:203.0.113.5")).toBe(true);
    expect(ipAllowed(r, "2001:db8:1::5")).toBe(true);
    expect(ipAllowed(r, "198.51.100.8")).toBe(false);
    expect(ipAllowed(r, null)).toBe(false);
    expect(parseSecurity({ ipRestriction: { enabled: true, allowed: ["300.1.1.1"] } }).ipRestriction.enabled).toBe(false); // invalid → defaults
  });

  it("refuses a list that would lock the admin out, then blocks other networks", async () => {
    await expect(policy({ ipRestriction: { enabled: true, allowed: [] } })).rejects.toThrow(/at least one/);
    await expect(policy({ ipRestriction: { enabled: true, allowed: ["198.51.100.0/24"] } })).rejects.toThrow(/203\.0\.113\.10\) is not in the allowed list/);
    await expect(policy({ ipRestriction: { enabled: true, allowed: ["not-an-ip"] } })).rejects.toThrow(/IP address/);
    const tok = await signIn("ben@safe.test", benPw);
    await policy({ ipRestriction: { enabled: true, allowed: ["203.0.113.0/24"] } });

    await expect(signIn("ben@safe.test", benPw, "192.0.2.50")).rejects.toThrow(/does not allow access from this network/);
    await expect(sessionUser(req(tok, "192.0.2.50"))).rejects.toThrow(/this network/);
    expect((await sessionUser(req(tok, "203.0.113.77"))).userId).toBe(benId);

    const failed = await orgSignIns(ctx, { failedOnly: true });
    expect(failed[0]).toMatchObject({ email: "ben@safe.test", reason: "ip_blocked", ip: "192.0.2.50" });
    await policy({});
  });

  it("keeps each organization's settings and activity separate", async () => {
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client("192.0.2.1"));
    await policy({ ipRestriction: { enabled: true, allowed: [OFFICE] }, mfa: { enforce: "everyone" } });
    expect((await resolveSession(other.session.token))!.requiredActions).toEqual([]);
    expect(await signIn("zed@other.test", PW, "192.0.2.1")).toBeTruthy();
    const otherCtx = await adminContext(other.user.id);
    expect((await orgSignIns(otherCtx)).every((e) => e.email === "zed@other.test")).toBe(true);
    await expect(requirePasswordChange(otherCtx, benId)).rejects.toThrow();
    await policy({});
  });
});
