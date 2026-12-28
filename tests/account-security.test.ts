import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { b64, SoftKey } from "./softkey";
import { resetDb } from "./helpers";
import { beginTotpSetup, confirmTotpSetup, completeMfa, disableTotp, listSessions, login, register, resolveSession, revokeOtherSessions } from "@/server/auth/service";
import {
  addPasskey, adminResetMfa, completeWithPasskey, completeWithRecoveryCode, generateRecoveryCode, methodsFor, mfaStatus, normalizeRecoveryCode,
  passkeyRegistrationOptions, passkeySignInOptions, regenerateRecoveryCodes, removePasskey, renamePasskey, MAX_MFA_ATTEMPTS,
} from "@/server/auth/mfa";
import { acceptInvitation, adminContext, createInvitation, type AdminCtx } from "@/server/admin/admin";
import { updateSecurity } from "@/server/admin/security";
import { totp } from "@/server/security/crypto";
import { getDb, getPool, schema } from "@/server/db";

const PW = "a-very-strong-password-1!";
const client = { ip: "203.0.113.7", userAgent: "vitest" };
let ctx: AdminCtx;
let annId: string; // super admin
let benId: string; // user
let caraId: string; // admin

const sessionIdOf = async (token: string) => (await resolveSession(token))!.sessionId;
async function signedIn(email: string) {
  const r = await login(email, PW, client);
  expect(r.status).toBe("ok");
  return { token: r.token, sessionId: await sessionIdOf(r.token) };
}
async function enrollPasskey(userId: string, sessionId: string, name = "Laptop") {
  const key = new SoftKey();
  const opts = await passkeyRegistrationOptions(userId, sessionId, PW);
  const r = await addPasskey(userId, sessionId, name, key.register(opts.challenge) as never);
  return { key, ...r };
}
async function pending(email: string) {
  const r = await login(email, PW, client);
  expect(r.status).toBe("mfa_required");
  return r as Extract<typeof r, { status: "mfa_required" }>;
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Vault", domain: "vault.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  annId = r.user.id;
  ctx = await adminContext(annId);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  benId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  caraId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Cara Diaz", localPart: "cara", domainId, role: "admin" })).url.split("/").pop()!, { password: PW })).user.id;
});

beforeEach(async () => {
  await updateSecurity(ctx, {}, client.ip);
  await getPool().query("update users set totp_enabled_at = null, totp_secret_enc = null, recovery_codes_hash = null, totp_last_step = null");
  await getPool().query("delete from login_events where not success"); // each test starts below the per-person two-factor limit
  await getPool().query("delete from webauthn_credentials");
  await getPool().query("update sessions set revoked_at = now() where revoked_at is null");
});

describe("recovery codes", () => {
  it("look like xxxxx-xxxxx, avoid look-alike characters, and normalize loosely", () => {
    const codes = new Set(Array.from({ length: 200 }, generateRecoveryCode));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
    expect(normalizeRecoveryCode(" ABCDE-fghjk ")).toBe("abcdefghjk");
    expect(normalizeRecoveryCode("abcde fghjk")).toBe("abcdefghjk");
    expect(normalizeRecoveryCode("abcde-fghj0")).toBeNull(); // 0 is not in the alphabet
    expect(normalizeRecoveryCode("123456")).toBeNull();
  });

  it("are issued with the first method only, work once each, and stop working when replaced", async () => {
    const { secret } = await beginTotpSetup(benId);
    const first = await confirmTotpSetup(benId, totp(secret));
    expect(first.recoveryCodes).toHaveLength(10);
    const stored = (await getDb().query.users.findFirst({ where: eq(schema.users.id, benId) }))!.recoveryCodesHash!;
    expect(stored.some((h) => first.recoveryCodes!.some((c) => h.includes(c.replace("-", ""))))).toBe(false); // only keyed hashes

    const { sessionId } = await signedInAfterMfa("ben@vault.test", secret);
    const second = await enrollPasskey(benId, sessionId);
    expect(second.recoveryCodes).toBeUndefined(); // already had a method

    const code = first.recoveryCodes![3]!;
    const p1 = await pending("ben@vault.test");
    expect(p1.methods).toEqual({ totp: true, passkey: true, recoveryCode: true });
    const used = await completeWithRecoveryCode(p1.token, code.toUpperCase());
    expect(used.recoveryCodesLeft).toBe(9);
    expect(await resolveSession(used.token)).not.toBeNull();

    const p2 = await pending("ben@vault.test");
    await expect(completeWithRecoveryCode(p2.token, code)).rejects.toThrow(/incorrect or already used/);

    const fresh = await regenerateRecoveryCodes(benId, PW);
    await expect(regenerateRecoveryCodes(benId, "wrong")).rejects.toThrow(/Password is incorrect/);
    const p3 = await pending("ben@vault.test");
    await expect(completeWithRecoveryCode(p3.token, first.recoveryCodes![0]!)).rejects.toThrow(/incorrect or already used/);
    await completeWithRecoveryCode(p3.token, fresh[0]!);
  });

  it("can't be used twice at the same moment", async () => {
    const { secret } = await beginTotpSetup(benId);
    const { recoveryCodes } = await confirmTotpSetup(benId, totp(secret));
    const tokens = await Promise.all([1, 2, 3, 4].map(async () => (await pending("ben@vault.test")).token));
    const results = await Promise.allSettled(tokens.map((t) => completeWithRecoveryCode(t, recoveryCodes![0]!)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});

async function signedInAfterMfa(email: string, secret: string) {
  const p = await pending(email);
  const token = await completeMfa(p.token, totp(secret));
  return { token, sessionId: await sessionIdOf(token) };
}

describe("the second step of signing in", () => {
  it(`allows ${MAX_MFA_ATTEMPTS} attempts in all, then cancels the sign-in`, async () => {
    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    const p = await pending("ben@vault.test");
    for (let i = 1; i < MAX_MFA_ATTEMPTS; i++) await expect(completeMfa(p.token, "000000")).rejects.toThrow(new RegExp(`${MAX_MFA_ATTEMPTS - i} tr(y|ies) left`));
    await expect(completeWithRecoveryCode(p.token, "abcde-fghjk")).rejects.toThrow(/Too many/);
    await expect(completeMfa(p.token, totp(secret))).rejects.toThrow(/expired|Too many/);
    expect(await resolveSession(p.token)).toBeNull();
  });

  it("refuses even the right code once the attempts are used up", async () => {
    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    const p = await pending("ben@vault.test");
    // As if 5 guesses were checked at the same moment, before any of them could cancel the sign-in.
    await getPool().query("update sessions set mfa_failures = $2 where token_hash = encode(sha256($1::bytea), 'hex')", [p.token, MAX_MFA_ATTEMPTS]);
    await expect(completeMfa(p.token, totp(secret))).rejects.toThrow(/Too many/);
    expect(await resolveSession(p.token)).toBeNull();
  });

  it("does not give parallel guesses extra attempts", async () => {
    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    const p = await pending("ben@vault.test");
    const since = new Date();
    await Promise.allSettled(Array.from({ length: 12 }, () => completeMfa(p.token, "000000")));
    // Only attempts that were actually checked are logged as wrong codes.
    const [{ n }] = (await getPool().query("select count(*)::int as n from login_events where user_id = $1 and reason = 'bad_totp' and created_at >= $2", [benId, since])).rows;
    expect(n).toBe(MAX_MFA_ATTEMPTS);
    await expect(completeMfa(p.token, totp(secret))).rejects.toThrow();
  });
});

describe("passkeys", () => {
  it("adds a passkey as the first method (with recovery codes) and signs in with it", async () => {
    const s = await signedIn("ben@vault.test");
    const { key, recoveryCodes } = await enrollPasskey(benId, s.sessionId, "Ben's laptop");
    expect(recoveryCodes).toHaveLength(10);
    const st = await mfaStatus(benId);
    expect(st).toMatchObject({ enabled: true, totp: false, recoveryCodesLeft: 10 });
    expect(st.passkeys.map((p) => p.name)).toEqual(["Ben's laptop"]);

    const p = await pending("ben@vault.test");
    expect(p.methods).toEqual({ totp: false, passkey: true, recoveryCode: true });
    const opts = await passkeySignInOptions(p.token);
    expect(opts.allowCredentials?.map((c) => c.id)).toEqual([b64(key.id)]);
    const { token } = await completeWithPasskey(p.token, key.assert(opts.challenge) as never);
    expect((await resolveSession(token))?.userId).toBe(benId);
    expect((await mfaStatus(benId)).passkeys[0]!.lastUsedAt).not.toBeNull();
  });

  it("rejects a response for another challenge, a reused challenge, another origin, and someone else's passkey", async () => {
    const s = await signedIn("ben@vault.test");
    const { key } = await enrollPasskey(benId, s.sessionId);
    const ann = await signedIn("ann@vault.test");
    const { key: annKey } = await enrollPasskey(annId, ann.sessionId);

    const p = await pending("ben@vault.test");
    const opts = await passkeySignInOptions(p.token);
    await expect(completeWithPasskey(p.token, key.assert("not-the-challenge") as never)).rejects.toThrow(/couldn't be verified/);
    // That attempt used up the challenge: the right answer to it no longer works either.
    await expect(completeWithPasskey(p.token, key.assert(opts.challenge) as never)).rejects.toThrow(/too long/);
    const o2 = await passkeySignInOptions(p.token);
    await expect(completeWithPasskey(p.token, key.assert(o2.challenge, "https://evil.example") as never)).rejects.toThrow(/couldn't be verified/);
    const o3 = await passkeySignInOptions(p.token);
    await expect(completeWithPasskey(p.token, annKey.assert(o3.challenge) as never)).rejects.toThrow(/isn't registered for this account/);
    expect(await resolveSession(p.token)).toBeNull();
  });

  it("refuses a registration made for another site or replayed", async () => {
    const s = await signedIn("ben@vault.test");
    const key = new SoftKey();
    const opts = await passkeyRegistrationOptions(benId, s.sessionId, PW);
    await expect(addPasskey(benId, s.sessionId, "Phish", key.register(opts.challenge, "https://evil.example") as never)).rejects.toThrow(/couldn't be verified/);
    await expect(addPasskey(benId, s.sessionId, "Replay", key.register(opts.challenge) as never)).rejects.toThrow(/too long/);
    expect((await mfaStatus(benId)).passkeys).toEqual([]);
  });

  it("renames, and removes only with the password; the last method can't go when two-factor is required", async () => {
    const s = await signedIn("ben@vault.test");
    const { id } = await enrollPasskey(benId, s.sessionId);
    await renamePasskey(benId, id, "Work key");
    await expect(renamePasskey(annId, id, "Mine now")).rejects.toThrow(/not found/);
    expect((await mfaStatus(benId)).passkeys[0]!.name).toBe("Work key");

    await updateSecurity(ctx, { mfa: { enforce: "everyone" } }, client.ip);
    await expect(removePasskey(benId, id, "wrong")).rejects.toThrow(/Password is incorrect/);
    await expect(removePasskey(benId, id, PW)).rejects.toThrow(/requires two-factor/);
    await updateSecurity(ctx, {}, client.ip);
    await removePasskey(benId, id, PW);
    expect(await mfaStatus(benId)).toMatchObject({ enabled: false, recoveryCodesLeft: 0, passkeys: [] });
    expect((await login("ben@vault.test", PW, client)).status).toBe("ok");
  });

  it("satisfies a two-factor requirement, and turning the app off keeps two-factor on while a passkey remains", async () => {
    await updateSecurity(ctx, { mfa: { enforce: "everyone" } }, client.ip);
    const r = await login("ben@vault.test", PW, client);
    expect((await resolveSession(r.token))!.requiredActions).toEqual(["mfa_setup"]);
    await enrollPasskey(benId, await sessionIdOf(r.token));
    expect((await resolveSession(r.token))!.requiredActions).toEqual([]);

    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    await disableTotp(benId, PW); // a passkey is still there, so this is allowed
    expect(await methodsFor(benId)).toEqual({ totp: false, passkey: true, recoveryCode: true });
  });
});

describe("devices and sessions", () => {
  it("signs out the least recently used device beyond the organization's limit", async () => {
    await updateSecurity(ctx, { sessions: { maxPerUser: 2 } }, client.ip);
    const a = await signedIn("ben@vault.test");
    await getPool().query("update sessions set last_seen_at = now() - interval '2 hours' where id = $1", [a.sessionId]);
    const b = await signedIn("ben@vault.test");
    await getPool().query("update sessions set last_seen_at = now() - interval '1 hour' where id = $1", [b.sessionId]);
    const c = await signedIn("ben@vault.test");
    expect(await resolveSession(a.token)).toBeNull();
    expect(await resolveSession(b.token)).not.toBeNull();
    expect((await listSessions(benId)).map((x) => x.id).sort()).toEqual([b.sessionId, c.sessionId].sort());
  });

  it("counts a sign-in against the limit only once two-factor is complete", async () => {
    await updateSecurity(ctx, { sessions: { maxPerUser: 1 } }, client.ip);
    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    const first = await signedInAfterMfa("ben@vault.test", secret);
    const p = await pending("ben@vault.test"); // password only: the first device stays signed in
    expect(await resolveSession(first.token)).not.toBeNull();
    const second = await completeMfa(p.token, totp(secret, Date.now() + 30_000)); // the next code: each one works once
    expect(await resolveSession(first.token)).toBeNull();
    expect(await resolveSession(second)).not.toBeNull();
  });

  it("signs out every other device", async () => {
    const a = await signedIn("ben@vault.test");
    const b = await signedIn("ben@vault.test");
    const c = await signedIn("ben@vault.test");
    expect(await revokeOtherSessions(benId, c.sessionId)).toBe(2);
    expect(await resolveSession(a.token)).toBeNull();
    expect(await resolveSession(b.token)).toBeNull();
    expect(await resolveSession(c.token)).not.toBeNull();
  });
});

describe("administrator two-factor reset", () => {
  it("removes every method and signs the person out", async () => {
    const s = await signedIn("ben@vault.test");
    await enrollPasskey(benId, s.sessionId);
    const { secret } = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(secret));
    await adminResetMfa(ctx, benId);
    expect(await mfaStatus(benId)).toMatchObject({ enabled: false, totp: false, passkeys: [], recoveryCodesLeft: 0 });
    expect(await resolveSession(s.token)).toBeNull();
    expect((await login("ben@vault.test", PW, client)).status).toBe("ok");
    await expect(adminResetMfa(ctx, benId)).rejects.toThrow(/doesn't have two-factor/);
  });

  it("follows the same rules as password resets", async () => {
    const cara = await adminContext(caraId);
    const { secret } = await beginTotpSetup(annId);
    await confirmTotpSetup(annId, totp(secret));
    await expect(adminResetMfa(cara, annId)).rejects.toThrow(/super administrator/);
    await expect(adminResetMfa(ctx, annId)).rejects.toThrow(/your own/);
    const { secret: s2 } = await beginTotpSetup(caraId);
    await confirmTotpSetup(caraId, totp(s2));
    await expect(adminResetMfa(cara, caraId)).rejects.toThrow(/your own/);
    await adminResetMfa(ctx, caraId);
  });
});

describe("authenticator app setup from a signed-in session", () => {
  it("needs the password unless the session signed in just now, so a stolen session can't plant its own", async () => {
    const { sessionId } = await signedIn("ben@vault.test");
    // Just signed in: the sign-in stands in for the password.
    expect((await beginTotpSetup(benId, { sessionId })).secret).toBeTruthy();
    // An older session must type the password.
    await getPool().query("update sessions set created_at = now() - interval '1 hour' where id = $1", [sessionId]);
    await expect(beginTotpSetup(benId, { sessionId })).rejects.toThrow(/Password is incorrect/);
    await expect(beginTotpSetup(benId, { sessionId, password: "wrong" })).rejects.toThrow(/Password is incorrect/);
    expect((await beginTotpSetup(benId, { sessionId, password: PW })).secret).toBeTruthy();
    // API tokens never count as a recent sign-in.
    await expect(beginTotpSetup(benId, { sessionId: "token:00000000-0000-0000-0000-000000000000" })).rejects.toThrow(/Password is incorrect/);
  });
});
