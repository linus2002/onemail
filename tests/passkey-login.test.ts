import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { SoftKey } from "./softkey";
import { login, register, resolveSession } from "@/server/auth/service";
import { addPasskey, passkeyRegistrationOptions } from "@/server/auth/mfa";
import { passkeyLogin, passkeyLoginOptions } from "@/server/auth/passkey-login";
import { updateSecurity } from "@/server/admin/security";
import { adminContext } from "@/server/admin/admin";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password-1!";
const client = { ip: "203.0.113.9", userAgent: "vitest" };
let userId: string, key: SoftKey;

async function signIn(k: SoftKey, opts: { userVerified?: boolean; reuse?: string } = {}) {
  const { options, challengeId } = await passkeyLoginOptions();
  const id = opts.reuse ?? challengeId;
  return passkeyLogin(id, k.assert(options.challenge, undefined, opts.userVerified ?? true) as never, client);
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Pk", domain: "pk.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  userId = r.user.id;
  const s = await login("ann@pk.test", PW, client);
  const sessionId = (await resolveSession(s.token))!.sessionId;
  key = new SoftKey();
  const opts = await passkeyRegistrationOptions(userId, sessionId, PW);
  await addPasskey(userId, sessionId, "Phone", key.register(opts.challenge) as never);
});

describe("passwordless passkey sign-in", () => {
  it("asks for any saved passkey with the person verified, and signs in completely (no second step)", async () => {
    const { options } = await passkeyLoginOptions();
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials ?? []).toEqual([]);
    const { token } = await signIn(key);
    const s = await resolveSession(token);
    expect(s?.userId).toBe(userId); // resolves only when the session isn't waiting for two-factor
    const ev = await getDb().query.loginEvents.findFirst({ where: eq(schema.loginEvents.reason, "passkey") });
    expect(ev).toMatchObject({ userId, success: true, ip: client.ip });
  });

  it("refuses a passkey the device didn't verify, an unknown passkey, and a reused or missing challenge", async () => {
    await expect(signIn(key, { userVerified: false })).rejects.toThrow(/couldn't be used/);
    await expect(signIn(new SoftKey())).rejects.toThrow(/isn't registered here/);
    const { options, challengeId } = await passkeyLoginOptions();
    await passkeyLogin(challengeId, key.assert(options.challenge) as never, client);
    await expect(passkeyLogin(challengeId, key.assert(options.challenge) as never, client)).rejects.toThrow(/took too long/);
    await expect(passkeyLogin(undefined, key.assert(options.challenge) as never, client)).rejects.toThrow(/took too long/);
    // A challenge from one attempt can't sign another assertion.
    const a = await passkeyLoginOptions();
    const b = await passkeyLoginOptions();
    await expect(passkeyLogin(a.challengeId, key.assert(b.options.challenge) as never, client)).rejects.toThrow(/couldn't be used/);
  });

  it("follows the organization's rules: allowed IPs and suspended accounts", async () => {
    const ctx = await adminContext(userId);
    await updateSecurity(ctx, { ipRestriction: { enabled: true, allowed: ["198.51.100.0/24"] } }, "198.51.100.1");
    await expect(signIn(key)).rejects.toThrow(/does not allow access from this network/);
    await updateSecurity(ctx, { ipRestriction: { enabled: false, allowed: [] } }, "198.51.100.1");
    await getDb().update(schema.users).set({ status: "suspended" }).where(eq(schema.users.id, userId));
    await expect(signIn(key)).rejects.toThrow(/suspended/);
    await getDb().update(schema.users).set({ status: "active" }).where(eq(schema.users.id, userId));
    expect((await signIn(key)).token).toBeTruthy();
  });
});
