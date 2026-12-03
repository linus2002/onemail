/**
 * Passwordless sign-in with a passkey or security key.
 *
 * The browser asks for any passkey saved for this site (a discoverable credential, so no email is typed);
 * the device must verify the person (fingerprint, face or PIN: userVerification "required"), so a passkey
 * sign-in counts as two factors and creates a complete session without a second step.
 * The same rules as a password sign-in apply: suspended accounts, organizations that require single
 * sign-on, and the allowed-IP list. Every attempt goes to the sign-in history.
 *
 * The challenge is stored server-side (single use, 5 minutes); its id travels in an httpOnly cookie.
 */
import { and, eq, gt, lt } from "drizzle-orm";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { passwordSignInBlocked } from "../sso/saml";
import { ipAllowed, ipBlockedError, membershipOf, securityForOrg } from "./security-policy";
import { relyingParty } from "./mfa";
import { createSession, type ClientInfo } from "./service";

export const PASSKEY_CHALLENGE_COOKIE = "rm_pk_challenge";
const TTL_MS = 5 * 60_000;
const LC = schema.webauthnLoginChallenges;
const C = schema.webauthnCredentials;
const FAIL = "This passkey couldn't be used to sign in. Try again, or sign in with your password.";

export async function passkeyLoginOptions() {
  const db = getDb();
  await db.delete(LC).where(lt(LC.expiresAt, new Date())); // tidy up abandoned attempts
  const options = await generateAuthenticationOptions({ rpID: relyingParty().id, userVerification: "required", allowCredentials: [] });
  const [row] = await db.insert(LC).values({ challenge: options.challenge, expiresAt: new Date(Date.now() + TTL_MS) }).returning({ id: LC.id });
  return { options, challengeId: row!.id };
}

export async function passkeyLogin(challengeId: string | undefined, response: AuthenticationResponseJSON, client: ClientInfo): Promise<{ token: string }> {
  const db = getDb();
  // Single use: deleted as it's read.
  const [ch] = challengeId && /^[0-9a-f-]{36}$/i.test(challengeId)
    ? await db.delete(LC).where(and(eq(LC.id, challengeId), gt(LC.expiresAt, new Date()))).returning()
    : [];
  if (!ch) throw new AppError("unauthenticated", "That took too long. Try signing in with your passkey again.");

  const cred = await db.query.webauthnCredentials.findFirst({ where: eq(C.credentialId, String(response?.id ?? "").slice(0, 1024)) });
  const user = cred ? await db.query.users.findFirst({ where: eq(schema.users.id, cred.userId) }) : undefined;
  const record = (success: boolean, reason: string) => db.insert(schema.loginEvents).values({
    userId: user?.id ?? null, email: user?.email ?? "(unknown passkey)", success, reason, ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null,
  });
  if (!cred || !user) { await record(false, "unknown_passkey"); throw new AppError("unauthenticated", "This passkey isn't registered here. Sign in with your password, then add it in Settings → Security & sessions."); }

  const rp = relyingParty();
  let newCounter: number;
  try {
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: ch.challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
      credential: { id: cred.credentialId, publicKey: new Uint8Array(Buffer.from(cred.publicKey, "base64url")), counter: cred.counter, transports: cred.transports as never },
    });
    if (!v.verified) throw new Error("not verified");
    newCounter = v.authenticationInfo.newCounter;
  } catch {
    await record(false, "bad_passkey");
    throw new AppError("unauthenticated", FAIL);
  }
  // Checked after the passkey, like after the password, so nothing is revealed to someone without one.
  if (user.status !== "active") { await record(false, `status_${user.status}`); throw new AppError("forbidden", "This account is suspended. Contact your administrator."); }
  const member = await membershipOf(user.id);
  if (await passwordSignInBlocked(member?.orgId, member?.role)) {
    await record(false, "sso_required");
    throw new AppError("forbidden", "Your organization signs in with single sign-on. Choose “Sign in with single sign-on”.", { sso: true });
  }
  const security = await securityForOrg(member?.orgId);
  if (!ipAllowed(security.ipRestriction, client.ip)) { await record(false, "ip_blocked"); throw ipBlockedError(client.ip); }

  await db.update(C).set({ counter: newCounter, lastUsedAt: new Date() }).where(eq(C.id, cred.id));
  await record(true, "passkey");
  const { token } = await createSession(user.id, client, false);
  return { token };
}
