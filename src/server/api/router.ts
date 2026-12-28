/**
 * JSON API router. One table of routes = one documented contract (API_DOCUMENTATION.md).
 * Every handler receives an authenticated user (unless `public`), and mailbox-scoped
 * routes resolve authorization via requireMailbox before touching data.
 */
import * as orgSignatures from "../mail/org-signatures";
import { NextResponse, type NextRequest } from "next/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { env, trustProxyHops } from "../env";
import { policyForHost } from "../mail/mta-sts";
import * as push from "../platform/web-push";
import { createApiToken, listApiTokens, revokeApiToken, tokenUser } from "./tokens";
import * as webhooks from "../platform/webhooks";
import * as smime from "../mail/smime";
import * as merge from "../mail/mail-merge";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import * as auth from "../auth/service";
import * as mfa from "../auth/mfa";
import { listAccessibleMailboxes, requireMailbox, type Capability } from "../auth/authz";
import * as mail from "../mail/mailbox-service";
import * as compose from "../mail/compose-service";
import { filterInputSchema } from "../mail/rules";
import { getPreferences, regionFor, updatePreferences } from "../settings/preferences";
import * as autoconfig from "../access/autoconfig";
import * as safeLinks from "../mail/safe-links";
import * as confidential from "../mail/confidential";
import * as pgp from "../mail/pgp";
import * as ai from "../mail/ai";
import * as jmap from "../access/jmap";
import * as bookingPagesApi from "../apps/booking-pages";
import { membershipOf, securityForOrg } from "../auth/security-policy";
import { assertSameOrigin, browserNavigation, clientInfo, readBodyLimited, readFormLimited, sessionUser, setSessionCookie, SESSION_COOKIE, withSessionValidUntil } from "./http";
import type { SessionUser } from "../auth/service";
import { registerAppRoutes } from "../apps/routes";
import { registerStreamRoutes } from "../apps/streams";
import { registerChatRoutes } from "../chat/routes";
import { registerSmartViewRoutes } from "../mail/smart-view-routes";
import { registerDelegationRoutes } from "../mail/delegation";
import { registerAiComposeRoutes } from "../mail/ai-compose-routes";
import { registerAdminRoutes } from "../admin/admin";
import { DEFAULT_SECURITY, passwordRules } from "../auth/security-policy";
import * as recovery from "../auth/recovery";
import * as external from "../mail/external-sync";
import { registerMigrationOAuthRoutes } from "../migration/oauth-routes";
import * as forwarding from "../mail/forwarding";
import * as sendAs from "../mail/send-as";
import { orgDirectory } from "../mail/directory";
import { withDomainAliases } from "../mail/domain-alias";
import { runFilterOnExisting, runFilterSchema } from "../mail/filter-run";
import * as autoArchive from "../mail/auto-archive";
import { repeatInputSchema, repeatRule } from "../mail/send-repeat";
import { printableHtml } from "../mail/print";
import { attachmentText } from "../mail/attachment-text";
import * as share from "../mail/share";
import * as folderShares from "../mail/folder-shares";
import * as accounts from "../auth/accounts";
import * as mailImport from "../mail/mail-import";
import * as pstImport from "../mail/pst-import";
import * as passkeyLogin from "../auth/passkey-login";
import * as largeFiles from "../mail/large-files";
import * as scim from "../directory/scim";
import * as scimGroups from "../directory/scim-groups";
import * as bimiLogos from "../mail/bimi";
import { orgLogo, publicBranding } from "../admin/branding";
import { toVcf } from "../apps/formats";
import * as assignment from "../mail/assignment";
import * as mailApps from "../access/auth";
import * as storage from "../mail/storage";
import * as savedSearches from "../mail/saved-searches";
import { assertDownloadable, scanUpload } from "../security/virus-scan";
import { recallMessage } from "../mail/recall";
import * as replyReminders from "../mail/reply-reminders";
import { unsubscribe } from "../mail/unsubscribe";
import { setMuted } from "../mail/mute";
import { attachmentPreview } from "../mail/attachment-preview";
import { adminContext } from "../admin/admin";
import { assertManagedRoute, managedFor } from "../mail/managed-settings";
import * as groupDelivery from "../mail/group-delivery";
import { SlidingWindow } from "../platform/rate-limit";
import { takeShared } from "../platform/shared-rate-limit";
import { createHash } from "node:crypto";

type Ctx = { req: NextRequest; params: Record<string, string>; user: SessionUser; body: unknown; query: URLSearchParams };
type Handler = (ctx: Ctx) => Promise<unknown>;
interface Route { method: string; pattern: string; handler: Handler; public?: boolean; raw?: boolean; rawBody?: boolean; restricted?: boolean; crossSite?: boolean }

const routes: Route[] = [];
/**
 * restricted: usable while the security policy still requires account actions (two-factor setup, password change).
 * crossSite: skips the same-origin check, for posts other sites make on purpose (the SAML ACS). Such a route must
 * authenticate the request itself and must not act on the session cookie.
 */
const route = (method: string, pattern: string, handler: Handler, opts: { public?: boolean; raw?: boolean; rawBody?: boolean; restricted?: boolean; crossSite?: boolean } = {}) => routes.push({ method, pattern, handler, ...opts });
export type RouteRegistrar = typeof route;

const mb = (ctx: Ctx, cap: Capability) => requireMailbox(ctx.user.userId, ctx.params.mb!, cap);
const uuid = z.string().uuid();
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Allowance for multipart boundaries and the small form fields sent with an upload. */
const MULTIPART_SLACK = 1024 * 1024;
/** A JSON response that keeps the cookies already set on `res`. */
function withBody(res: NextResponse, body: unknown) {
  const out = NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } });
  for (const c of res.cookies.getAll()) out.cookies.set(c);
  return out;
}

// ---------------------------------------------------------------- auth
route("POST", "auth/register", async ({ req, body }) => {
  const client = clientInfo(req);
  // Sign-up switch (ALLOW_PUBLIC_SIGNUP) and a per-address limit; checked before anything else.
  await auth.assertSignupAllowed(client);
  const input = auth.registerSchema.parse(body);
  const r = await auth.register(input, client);
  const res = NextResponse.json({ ok: true, mailboxId: r.mailbox.id });
  setSessionCookie(res, r.session.token);
  return res;
}, { public: true });

route("POST", "auth/login", async ({ req, body }) => {
  const { email, password } = z.object({ email: z.string().min(3).max(320), password: z.string().min(1).max(256) }).parse(body);
  const r = await auth.login(email, password, clientInfo(req));
  const res = NextResponse.json(r.status === "mfa_required" ? { status: r.status, methods: r.methods } : { status: r.status });
  setSessionCookie(res, r.token);
  return res;
}, { public: true });

// Passwordless: sign in with a passkey alone (see auth/passkey-login.ts).
// Each call stores a challenge row: limited per client address (a generous shared allowance when it's unknown),
// counted across app instances (platform/shared-rate-limit.ts).
route("POST", "auth/passkey/options", async ({ req }) => {
  const ip = clientInfo(req).ip;
  if (!(await takeShared("passkey-options", ip ?? "?", ip ? 30 : 600, 60_000))) throw new AppError("rate_limited", "Too many sign-in attempts. Wait a minute and try again.");
  const { options, challengeId } = await passkeyLogin.passkeyLoginOptions();
  const res = NextResponse.json(options, { headers: { "Cache-Control": "private, no-store" } });
  res.cookies.set(passkeyLogin.PASSKEY_CHALLENGE_COOKIE, challengeId, { httpOnly: true, sameSite: "strict", secure: env().NODE_ENV === "production", path: "/api/auth/passkey", maxAge: 300 });
  return res;
}, { public: true });
route("POST", "auth/passkey", async ({ req, body }) => {
  const { response } = z.object({ response: z.object({ id: z.string().max(1024) }).passthrough() }).parse(body);
  const { token } = await passkeyLogin.passkeyLogin(req.cookies.get(passkeyLogin.PASSKEY_CHALLENGE_COOKIE)?.value, response as never, clientInfo(req));
  const res = NextResponse.json({ ok: true });
  setSessionCookie(res, token);
  res.cookies.set(passkeyLogin.PASSKEY_CHALLENGE_COOKIE, "", { httpOnly: true, path: "/api/auth/passkey", maxAge: 0 });
  return res;
}, { public: true });

// The second step of signing in: the session cookie is a sign-in waiting for two-factor.
const pendingToken = (req: NextRequest) => {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) throw new AppError("unauthenticated", "Sign in again");
  return token;
};
// Completing the second step issues a new session token: the cookie is replaced with it.
const signedInWith = (token: string, body: Record<string, unknown> = {}) => {
  const res = NextResponse.json({ ok: true, ...body }, { headers: { "Cache-Control": "private, no-store" } });
  setSessionCookie(res, token);
  return res;
};
route("POST", "auth/mfa", async ({ req, body }) => {
  const v = z.union([z.object({ code: z.string().min(6).max(8) }), z.object({ recoveryCode: z.string().min(1).max(40) })]).parse(body);
  if ("code" in v) return signedInWith(await auth.completeMfa(pendingToken(req), v.code));
  const { token, recoveryCodesLeft } = await mfa.completeWithRecoveryCode(pendingToken(req), v.recoveryCode);
  return signedInWith(token, { recoveryCodesLeft });
}, { public: true });
route("GET", "auth/mfa/methods", async ({ req }) => mfa.pendingMethods(pendingToken(req)), { public: true });
route("POST", "auth/mfa/passkey/options", async ({ req }) => mfa.passkeySignInOptions(pendingToken(req)), { public: true });
route("POST", "auth/mfa/passkey", async ({ req, body }) => {
  const { response } = z.object({ response: z.object({ id: z.string().max(1024) }).passthrough() }).parse(body);
  return signedInWith((await mfa.completeWithPasskey(pendingToken(req), response as never)).token);
}, { public: true });

// Signing out of one account switches to the next account signed in on this browser, if any.
route("POST", "auth/logout", async ({ req }) => {
  const res = NextResponse.json({ ok: true });
  // A single sign-on session with single logout set up: also sign out at the identity provider.
  const idpLogout = await (await import("../sso/saml")).samlLogoutUrl(req.cookies.get(SESSION_COOKIE)?.value).catch(() => null);
  const { next } = await accounts.signOutActive(req, res);
  return withBody(res, { ok: true, next, redirect: idpLogout });
}, { public: true });

// ---------------------------------------------------------------- account switching (see auth/accounts.ts)
route("GET", "auth/accounts", async ({ req }) => {
  const res = NextResponse.json([]);
  return withBody(res, await accounts.listAccounts(req, res));
}, { public: true });
route("POST", "auth/accounts/add", async ({ req }) => {
  const res = NextResponse.json({ ok: true });
  await accounts.beginAddAccount(req, res);
  return res;
}, { public: true });
route("POST", "auth/accounts/switch", async ({ req, body }) => {
  const { userId } = z.object({ userId: uuid.nullable().default(null) }).parse(body ?? {});
  const res = NextResponse.json({ ok: true });
  return withBody(res, await accounts.switchAccount(req, res, userId));
}, { public: true });
route("POST", "auth/logout-all", async ({ req }) => {
  const res = NextResponse.json({ ok: true });
  await accounts.signOutAll(req, res);
  return res;
}, { public: true });

// ---------------------------------------------------------------- recovery (public; the emailed token is the credential)
/**
 * The forgot-password answer comes straight away and the work (looking the account up, sending the link) happens
 * after it: its timing can't tell whether the account exists, and a flood of requests doesn't keep connections open.
 * At most FORGOT_MAX_INFLIGHT run at once in this process; beyond that, requests are answered the same way and
 * dropped (each person is limited to a few links an hour anyway).
 */
const FORGOT_MAX_INFLIGHT = 20;
let forgotInflight = 0;
route("POST", "auth/password/forgot", async ({ req, body }) => {
  const email = z.object({ email: z.string().max(320) }).parse(body).email;
  if (forgotInflight < FORGOT_MAX_INFLIGHT) {
    forgotInflight++;
    void recovery.requestPasswordReset(email, clientInfo(req))
      .catch((e: unknown) => console.error("password reset request failed", e))
      .finally(() => { forgotInflight--; });
  }
  return { ok: true }; // same answer whether or not the account exists
}, { public: true });
route("GET", "auth/password/reset/:token", async ({ params }) => recovery.lookupReset(params.token!), { public: true });
route("POST", "auth/password/reset", async ({ req, body }) => {
  const v = z.object({ token: z.string().min(10).max(200), password: z.string().max(256) }).parse(body);
  return recovery.resetPassword(v.token, v.password, clientInfo(req));
}, { public: true });
route("GET", "auth/forwarding/:token", async ({ params }) => forwarding.lookupConfirmation(params.token!), { public: true });
route("POST", "auth/forwarding/confirm", async ({ body }) => forwarding.confirmForwarding(z.object({ token: z.string().min(10).max(200) }).parse(body).token), { public: true });
route("POST", "auth/verify-email", async ({ body }) => recovery.verifyRecoveryEmail(z.object({ token: z.string().min(10).max(200) }).parse(body).token), { public: true });

route("GET", "me", async ({ user }) => {
  const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId) });
  return {
  user: { id: user.userId, email: user.email, displayName: user.displayName },
  /** Until when this sign-in can still be good unused: the offline copy of mail isn't shown after it (public/sw.js). */
  sessionValidUntil: user.validUntil?.toISOString() ?? null,
  requiredActions: user.requiredActions ?? [],
  passwordRules: passwordRules((user.security ?? DEFAULT_SECURITY).password),
  /** Which integrations the organization allows (Admin console → Security policies). */
  integrations: (user.security ?? DEFAULT_SECURITY).integrations,
  orgRole: member?.role ?? "user",
  adminAccess: await adminContext(user.userId).then(() => true, () => false),
  // Organization logo (version for caching) and the current announcement banner.
  branding: member ? await publicBranding(member.orgId) : null,
  // Each mailbox carries its verified Send-mail-as addresses for the composer's From list.
  mailboxes: await Promise.all((await listAccessibleMailboxes(user.userId)).map(async (m) => {
    const own = [m.address, ...m.aliases].map((a) => a.toLowerCase());
    const domainAliasAddresses = (await withDomainAliases(m.orgId, own)).filter((a) => !own.includes(a));
    return { ...m, domainAliasAddresses, sendAs: (await sendAs.verifiedSendAs(m.id)).map((s) => s.address) };
  })),
  preferences: await getPreferences(user.userId),
  /** AI help (mail/ai.ts): set up on the server and allowed by the organization. */
  ai: await ai.aiAvailable(user.userId),
  /** Settings areas locked or hidden and apps turned off by the person's mail policy (mail/managed-settings.ts). */
  managed: await managedFor(user.userId),
  };
}, { restricted: true });
route("PATCH", "me/preferences", async ({ user, body }) => updatePreferences(user.userId, body));
route("GET", "me/sessions", async ({ user }) => ({ current: user.sessionId, sessions: await auth.listSessions(user.userId) }));
route("DELETE", "me/sessions/:id", async ({ user, params }) => { await auth.revokeSession(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("GET", "me/login-history", async ({ user }) => auth.loginHistory(user.userId));
route("POST", "me/password", async ({ user, body }) => {
  const { current, next } = z.object({ current: z.string().max(1024), next: z.string().max(1024) }).parse(body);
  await auth.changePassword(user.userId, current, next, user.sessionId);
  return { ok: true };
}, { restricted: true });
route("GET", "me/recovery-email", async ({ user }) => recovery.recoveryStatus(user.userId), { restricted: true });
route("PUT", "me/recovery-email", async ({ user, body }) => {
  const v = z.object({ email: z.string().max(320), password: z.string().max(256) }).parse(body);
  return recovery.setRecoveryEmail(user.userId, v.email, v.password);
}, { restricted: true });
route("POST", "me/recovery-email/resend", async ({ user }) => { await recovery.resendVerification(user.userId); return { ok: true }; }, { restricted: true });
route("DELETE", "me/recovery-email", async ({ user, body }) => { await recovery.removeRecoveryEmail(user.userId, z.object({ password: z.string().max(256) }).parse(body).password); return { ok: true }; });
// ---------------------------------------------------------------- mail apps (IMAP / POP / SMTP) and app passwords
route("GET", "me/mail-apps", async ({ user }) => mailApps.clientSettings(user.userId));
route("PATCH", "me/mail-apps", async ({ user, body }) => {
  await mailApps.updateClientSettings(user.userId, z.object({ imapEnabled: z.boolean(), popEnabled: z.boolean(), popDeleteAction: z.enum(["keep", "read", "trash"]) }).partial().parse(body));
  return { ok: true };
});
route("POST", "me/app-passwords", async ({ user, body }) => {
  const b = z.object({ name: z.string().max(60), password: z.string().max(1024).optional() }).parse(body);
  return mailApps.createAppPassword(user.userId, b.name, { sessionId: user.sessionId, password: b.password });
});
route("DELETE", "me/app-passwords/:id", async ({ user, params }) => { await mailApps.revokeAppPassword(user.userId, uuid.parse(params.id)); return { ok: true }; });
// Phones and apps syncing with Exchange ActiveSync (access/eas/server.ts): remove, block or wipe one. Wiping erases
// the device, so it needs the password or a fresh sign-in, like creating an app password.
route("GET", "me/devices", async ({ user }) => (await import("../access/eas/server")).listDevices(user.userId));
route("POST", "me/devices/:id", async ({ user, params, body }) => {
  const b = z.object({ action: z.enum(["remove", "block", "wipe"]), password: z.string().max(1024).optional() }).parse(body);
  const deviceId = z.string().min(1).max(64).parse(params.id);
  if (b.action === "wipe") {
    const me = await getDb().query.users.findFirst({ where: eq(schema.users.id, user.userId) });
    if (!me) throw notFound("User");
    const { assertReauthenticated } = await import("../auth/service");
    await assertReauthenticated(me, { sessionId: user.sessionId, password: b.password });
  }
  await (await import("../access/eas/server")).deviceAction(user.userId, deviceId, b.action, user.userId);
  return { ok: true };
});
// ---------------------------------------------------------------- push notifications on this person's devices (platform/web-push.ts)
// The person's own devices only; the browser matches its own endpoint to show "this device".
route("GET", "me/push", async ({ user }) => ({ publicKey: (await push.vapidKeys()).publicKey.toString("base64url"), devices: await push.listSubscriptions(user.userId), allowed: (user.security ?? DEFAULT_SECURITY).integrations.push }));
route("POST", "me/push/subscriptions", async ({ user, body, req }) => {
  const v = z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) }).parse(body);
  return push.addSubscription(user.userId, v, req.headers.get("user-agent"));
});
route("POST", "me/push/remove", async ({ user, body }) => {
  const v = z.union([z.object({ id: uuid }), z.object({ endpoint: z.string().max(2000) })]).parse(body);
  await push.removeSubscription(user.userId, v);
  return { ok: true };
});
route("POST", "me/push/test", async ({ user }) => ({ sent: await push.sendPush([user.userId], { title: "Bishnoi", body: "Notifications are working on this device.", url: "/mail", tag: "test" }) }));
// ---------------------------------------------------------------- S/MIME (mail/smime.ts)
route("GET", "me/smime", async ({ user }) => ({ certificates: await smime.listCertificates(user.userId), people: user.orgId ? await smime.listPublicCertificates(user.orgId) : [] }));
route("POST", "me/smime", async ({ user, req }) => {
  const form = await readFormLimited(req, 200_000, "That file is too large for a certificate");
  const file = form.get("file");
  if (!(file instanceof File)) throw new AppError("invalid_input", "Choose a .p12 or .pfx file");
  return smime.importCertificate(user.userId, Buffer.from(await file.arrayBuffer()), String(form.get("password") ?? ""));
});
route("DELETE", "me/smime/:id", async ({ user, params }) => { await smime.removeCertificate(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/smime/readiness", async (c) => {
  const x = await mb(c, "send");
  const v = z.object({ from: z.string().email(), recipients: z.array(z.string().max(320)).max(500) }).parse(c.body);
  const owners = await getDb().select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.mailboxId, x.mailboxId), eq(schema.mailboxAccess.permission, "owner")));
  return smime.sendReadiness([c.user.userId, ...owners.map((o) => o.userId)], x.orgId, v.from, v.recipients.filter((r) => r.includes("@")));
});
// ---------------------------------------------------------------- OpenPGP (mail/pgp.ts)
route("GET", "me/pgp", async ({ user }) => {
  const admin = user.orgId ? await pgp.isOrgAdmin(user.userId, user.orgId) : false;
  return { keys: await pgp.listKeys(user.userId), people: user.orgId ? await pgp.listPublicKeys(user.orgId, user.userId, admin) : [], admin };
});
route("POST", "me/pgp/generate", async ({ user, body }) => {
  const v = z.object({ emails: z.array(z.string().email()).min(1).max(20), replace: z.boolean().default(false) }).parse(body);
  const u = (await getDb().query.users.findFirst({ where: eq(schema.users.id, user.userId), columns: { displayName: true } }))!;
  return pgp.generateKeyFor(user.userId, u.displayName, v.emails, { replace: v.replace });
});
route("POST", "me/pgp/import", async ({ user, body }) => {
  const v = z.object({ armored: z.string().min(1).max(200_000), passphrase: z.string().max(1000).default("") }).parse(body);
  return pgp.importKey(user.userId, v.armored, v.passphrase);
});
route("GET", "me/pgp/:id/public", async ({ user, params }) => new NextResponse(await pgp.publicKeyArmored(user.userId, uuid.parse(params.id)),
  { headers: { "Content-Type": "application/pgp-keys", "Content-Disposition": `attachment; filename="public-key.asc"` } }), { raw: true });
route("DELETE", "me/pgp/:id", async ({ user, params }) => { await pgp.deleteKey(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("POST", "me/pgp/people", async ({ user, body }) => {
  if (!user.orgId) throw new AppError("forbidden", "Not a member of an organization");
  const armored = z.object({ armored: z.string().min(1).max(200_000) }).parse(body).armored;
  // Only an administrator's import is used by everyone in the organization; anyone else's is theirs alone.
  return pgp.importPublicKey(user.orgId, armored, { userId: user.userId, shared: await pgp.isOrgAdmin(user.userId, user.orgId) });
});
route("DELETE", "me/pgp/people/:id", async ({ user, params }) => {
  if (!user.orgId) throw new AppError("forbidden", "Not a member of an organization");
  await pgp.removePublicKey(user.orgId, user.userId, uuid.parse(params.id), await pgp.isOrgAdmin(user.userId, user.orgId));
  return { ok: true };
});
route("POST", "mailboxes/:mb/pgp/readiness", async (c) => {
  const x = await mb(c, "send");
  const v = z.object({ from: z.string().email(), recipients: z.array(z.string().max(320)).max(500) }).parse(c.body);
  const owners = await getDb().select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.mailboxId, x.mailboxId), eq(schema.mailboxAccess.permission, "owner")));
  return pgp.pgpReadiness([c.user.userId, ...owners.map((o) => o.userId)], x.orgId, v.from, v.recipients.filter((r) => r.includes("@")));
});
/** Web Key Directory: our users' public keys, at /.well-known/openpgpkey/hu/<hash> (next.config.ts rewrites it here). */
route("GET", "wkd/:hash", async ({ req, params }) => {
  const host = (trustProxyHops() > 0 ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : null) || req.headers.get("host") || "";
  const domain = req.nextUrl.searchParams.get("d") || host.split(":")[0]!;
  const key = await pgp.wkdServe(domain, params.hash!, clientInfo(req).ip);
  if (!key) return new NextResponse("", { status: 404 });
  return new NextResponse(new Uint8Array(key), { headers: { "Content-Type": "application/octet-stream", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" } });
}, { public: true, raw: true });
route("GET", "wkd-policy", async () => new NextResponse("", { headers: { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" } }), { public: true, raw: true });

// ---------------------------------------------------------------- API tokens and webhooks (api/tokens.ts, platform/webhooks.ts)
route("GET", "me/api-tokens", async ({ user }) => listApiTokens(user.userId));
route("POST", "me/api-tokens", async ({ user, body }) => {
  const { password, ...input } = z.object({
    name: z.string().max(60), access: z.enum(["read", "write"]), expiresInDays: z.number().int().min(1).max(730).nullable().default(null),
    password: z.string().max(1024).optional(),
  }).parse(body);
  return createApiToken(user.userId, input, { sessionId: user.sessionId, password });
});
route("DELETE", "me/api-tokens/:id", async ({ user, params }) => { await revokeApiToken(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("GET", "webhooks", async ({ user }) => webhooks.listWebhooks(user.userId));
route("POST", "webhooks", async ({ user, body }) => webhooks.createWebhook(user.userId, body));
route("PATCH", "webhooks/:id", async ({ user, params, body }) => webhooks.updateWebhook(user.userId, uuid.parse(params.id), body));
route("DELETE", "webhooks/:id", async ({ user, params }) => { await webhooks.deleteWebhook(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("POST", "webhooks/:id/secret", async ({ user, params }) => webhooks.rotateSecret(user.userId, uuid.parse(params.id)));
route("POST", "webhooks/:id/test", async ({ user, params }) => webhooks.testWebhook(user.userId, uuid.parse(params.id)));
route("GET", "webhooks/:id/deliveries", async ({ user, params }) => webhooks.listDeliveries(user.userId, uuid.parse(params.id)));
route("POST", "me/mfa/setup", async ({ user, body }) => auth.beginTotpSetup(user.userId, { sessionId: user.sessionId, password: z.object({ password: z.string().max(1024).optional() }).optional().parse(body)?.password }), { restricted: true });
route("POST", "me/mfa/confirm", async ({ user, body }) => ({ ok: true, ...(await auth.confirmTotpSetup(user.userId, z.object({ code: z.string() }).parse(body).code)) }), { restricted: true });
// ---------------------------------------------------------------- two-factor: overview, passkeys, recovery codes
route("GET", "me/security", async ({ user }) => mfa.mfaStatus(user.userId), { restricted: true });
route("POST", "me/passkeys/options", async ({ user, body }) => mfa.passkeyRegistrationOptions(user.userId, user.sessionId, z.object({ password: z.string().max(1024).optional() }).optional().parse(body)?.password), { restricted: true });
route("POST", "me/passkeys", async ({ user, body }) => {
  const v = z.object({ name: z.string(), response: z.object({ id: z.string().max(1024) }).passthrough() }).parse(body);
  return mfa.addPasskey(user.userId, user.sessionId, v.name, v.response as never);
}, { restricted: true });
route("PATCH", "me/passkeys/:id", async ({ user, params, body }) => { await mfa.renamePasskey(user.userId, uuid.parse(params.id), z.object({ name: z.string() }).parse(body).name); return { ok: true }; });
route("DELETE", "me/passkeys/:id", async ({ user, params, body }) => {
  await mfa.removePasskey(user.userId, uuid.parse(params.id), z.object({ password: z.string().max(256).optional() }).parse(body ?? {}).password, user.sessionId);
  return { ok: true };
});
route("POST", "me/recovery-codes", async ({ user, body }) => ({ recoveryCodes: await mfa.regenerateRecoveryCodes(user.userId, z.object({ password: z.string().max(256).optional() }).parse(body ?? {}).password, user.sessionId) }));
route("POST", "me/sessions/sign-out-others", async ({ user }) => ({ signedOut: await auth.revokeOtherSessions(user.userId, user.sessionId) }));
route("POST", "me/mfa/disable", async ({ user, body }) => { await auth.disableTotp(user.userId, z.object({ password: z.string().max(256).optional() }).parse(body ?? {}).password ?? "", user.sessionId); return { ok: true }; });

// ---------------------------------------------------------------- folders & tags
route("GET", "mailboxes/:mb/folders", async (c) => {
  const x = await mb(c, "read");
  return { folders: await mail.listFolders(x.mailboxId), tags: await mail.listTags(x.mailboxId), savedSearches: await savedSearches.listSavedSearches(x.mailboxId) };
});
route("GET", "mailboxes/:mb/folders/sizes", async (c) => ({ sizes: await mail.folderSizesCached((await mb(c, "read")).mailboxId) }));
route("POST", "mailboxes/:mb/folders", async (c) => {
  const x = await mb(c, "write");
  const { name, parentId } = z.object({ name: z.string(), parentId: uuid.nullable().default(null) }).parse(c.body);
  return mail.createFolder(x.mailboxId, name, parentId);
});
route("PATCH", "mailboxes/:mb/folders/:id", async (c) => {
  const x = await mb(c, "write");
  const patch = z.object({ name: z.string().optional(), parentId: uuid.nullable().optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Choose a colour").nullable().optional(), position: z.number().int().min(0).max(100000).optional() }).parse(c.body);
  await mail.updateFolder(x.mailboxId, uuid.parse(c.params.id), patch);
  return { ok: true };
});
/** Manual order of sibling custom folders: ids in the new order. */
route("POST", "mailboxes/:mb/folders/reorder", async (c) => {
  const x = await mb(c, "write");
  const { ids } = z.object({ ids: z.array(uuid).min(1).max(500) }).parse(c.body);
  await getDb().transaction(async (tx) => {
    for (const [i, id] of ids.entries()) await tx.update(schema.folders).set({ position: i + 1 }).where(and(eq(schema.folders.id, id), eq(schema.folders.mailboxId, x.mailboxId), eq(schema.folders.kind, "custom")));
  });
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/folders/:id", async (c) => { const x = await mb(c, "write"); await mail.deleteFolder(x.mailboxId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/folders/:id/empty", async (c) => { const x = await mb(c, "write"); await mail.emptyFolder(x.mailboxId, uuid.parse(c.params.id), c.user); return { ok: true }; });
route("POST", "mailboxes/:mb/folders/:id/mark-read", async (c) => { const x = await mb(c, "write"); return { ok: true, ...await mail.markFolderRead(x.mailboxId, uuid.parse(c.params.id)) }; });
route("POST", "mailboxes/:mb/tags", async (c) => { const x = await mb(c, "write"); return mail.createTag(x.mailboxId, z.object({ name: z.string(), color: z.string() }).parse(c.body)); });
route("PATCH", "mailboxes/:mb/tags/:id", async (c) => { const x = await mb(c, "write"); await mail.updateTag(x.mailboxId, uuid.parse(c.params.id), z.object({ position: z.number().int().min(0).max(100000).optional() }).passthrough().parse(c.body) as never); return { ok: true }; });
route("DELETE", "mailboxes/:mb/tags/:id", async (c) => { const x = await mb(c, "write"); await mail.deleteTag(x.mailboxId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- saved searches (shared by everyone with access to the mailbox)
route("GET", "mailboxes/:mb/saved-searches", async (c) => savedSearches.listSavedSearches((await mb(c, "read")).mailboxId));
route("POST", "mailboxes/:mb/saved-searches", async (c) => savedSearches.createSavedSearch((await mb(c, "write")).mailboxId, c.body));
route("PATCH", "mailboxes/:mb/saved-searches/:id", async (c) => savedSearches.updateSavedSearch((await mb(c, "write")).mailboxId, uuid.parse(c.params.id), c.body));
route("DELETE", "mailboxes/:mb/saved-searches/:id", async (c) => { await savedSearches.deleteSavedSearch((await mb(c, "write")).mailboxId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- external accounts (owner only: they bring outside credentials)
route("GET", "mailboxes/:mb/external-accounts", async (c) => external.listAccounts((await mb(c, "admin")).mailboxId));
route("POST", "mailboxes/:mb/external-accounts/test", async (c) => external.testAccount((await mb(c, "admin")).mailboxId, c.body));
route("POST", "mailboxes/:mb/external-accounts", async (c) => external.addAccount(await mb(c, "admin"), c.user.userId, c.body));
route("PATCH", "mailboxes/:mb/external-accounts/:id", async (c) => { await external.updateAccount(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id), c.body); return { ok: true }; });
route("DELETE", "mailboxes/:mb/external-accounts/:id", async (c) => { await external.removeAccount(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/external-accounts/:id/sync", async (c) => { await external.syncNow((await mb(c, "admin")).mailboxId, uuid.parse(c.params.id)); return { ok: true }; });
// Import from Gmail / Outlook.com (provider sign-in) and its callback.
registerMigrationOAuthRoutes(route);

// ---------------------------------------------------------------- account forwarding (changing it needs "send": it sends mail out of the mailbox)
route("GET", "mailboxes/:mb/forwarding", async (c) => forwarding.forwardingOverview(await mb(c, "read")));
route("PUT", "mailboxes/:mb/forwarding", async (c) => { await forwarding.updateForwarding(await mb(c, "send"), c.user.userId, c.body); return { ok: true }; });
route("POST", "mailboxes/:mb/forwarding/addresses", async (c) => {
  const x = await mb(c, "send");
  // addForwardingAddress records who added it (a delegate's forwarding ends with their access).
  return forwarding.addForwardingAddress(x, c.user.userId, z.object({ address: z.string().max(320) }).parse(c.body).address);
});
route("POST", "mailboxes/:mb/forwarding/addresses/:id/resend", async (c) => { await forwarding.resendConfirmation(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("DELETE", "mailboxes/:mb/forwarding/addresses/:id", async (c) => { await forwarding.removeForwardingAddress(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- send mail as (needs "send": it adds From addresses)
route("GET", "mailboxes/:mb/send-as", async (c) => sendAs.listSendAs((await mb(c, "read")).mailboxId));
route("POST", "mailboxes/:mb/send-as", async (c) => sendAs.addSendAs(await mb(c, "send"), c.user.userId, c.body));
route("PATCH", "mailboxes/:mb/send-as/:id", async (c) => sendAs.updateSendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id), c.body));
route("DELETE", "mailboxes/:mb/send-as/:id", async (c) => { await sendAs.removeSendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send-as/:id/resend", async (c) => { await sendAs.resendCode(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send-as/:id/verify", async (c) => sendAs.verifySendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id), z.object({ code: z.string().max(20) }).parse(c.body).code));

// ---------------------------------------------------------------- storage view
route("GET", "mailboxes/:mb/storage", async (c) => storage.storageOverview((await mb(c, "read")).mailboxId));

// ---------------------------------------------------------------- messages
route("GET", "mailboxes/:mb/messages", async (c) => {
  const x = await mb(c, "read");
  return mail.listMessages(x.mailboxId, mail.listQuerySchema.parse(Object.fromEntries(c.query)), c.user.userId);
});
// ---------------------------------------------------------------- moderated groups (for their moderators)
route("GET", "groups/held", async (c) => groupDelivery.heldForModerator(c.user.userId));
route("POST", "groups/held/:id", async (c) => groupDelivery.decideHeld(c.user.userId, uuid.parse(c.params.id), z.object({ decision: z.enum(["approved", "rejected"]) }).parse(c.body).decision));
// ---------------------------------------------------------------- shared mailboxes: assignment
route("GET", "mailboxes/:mb/members", async (c) => assignment.mailboxMembers((await mb(c, "read")).mailboxId));
route("POST", "mailboxes/:mb/messages/:id/assign", async (c) => {
  const { userId } = z.object({ userId: uuid.nullable() }).parse(c.body);
  return assignment.assignMessage(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id), userId);
});
route("POST", "mailboxes/:mb/messages/:id/handled", async (c) => {
  const { handled } = z.object({ handled: z.boolean() }).parse(c.body);
  return assignment.setHandled(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id), handled);
});
// ---------------------------------------------------------------- mail merge (mail/mail-merge.ts)
route("POST", "mailboxes/:mb/merges/preview", async (c) => { await mb(c, "send"); return merge.previewMerge(c.body); });
route("POST", "mailboxes/:mb/merges", async (c) => merge.startMerge(await mb(c, "send"), c.user.userId, c.body));
route("GET", "mailboxes/:mb/merges", async (c) => merge.listMerges(await mb(c, "read")));
route("GET", "mailboxes/:mb/merges/:id", async (c) => merge.mergeReport(await mb(c, "read"), uuid.parse(c.params.id)));
route("POST", "mailboxes/:mb/merges/:id/cancel", async (c) => merge.cancelMerge(await mb(c, "send"), uuid.parse(c.params.id)));
route("GET", "mailboxes/:mb/messages/:id/notes", async (c) => assignment.listNotes(await mb(c, "read"), uuid.parse(c.params.id)));
route("POST", "mailboxes/:mb/messages/:id/notes", async (c) => assignment.addNote(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id), z.object({ body: z.string().max(10_000) }).parse(c.body).body));
route("DELETE", "mailboxes/:mb/notes/:id", async (c) => { await assignment.deleteNote(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("GET", "mailboxes/:mb/team-stats", async (c) => assignment.teamStats((await mb(c, "read")).mailboxId, z.coerce.number().int().min(1).max(365).default(30).parse(c.query.get("days") ?? undefined)));
route("GET", "mailboxes/:mb/messages/:id", async (c) => { const x = await mb(c, "read"); return mail.getMessage(x.mailboxId, uuid.parse(c.params.id)); });
route("GET", "mailboxes/:mb/conversations/:id", async (c) => { const x = await mb(c, "read"); return mail.getConversation(x.mailboxId, uuid.parse(c.params.id)); });
route("POST", "mailboxes/:mb/messages/actions", async (c) => {
  const x = await mb(c, "write");
  const { ids, action } = z.object({ ids: z.array(uuid).min(1).max(1000), action: mail.actionSchema }).parse(c.body);
  return mail.applyAction(x.mailboxId, ids, action, c.user);
});
/** View original (RFC 5322 source) — served as text/plain, never rendered. */
// ---------------------------------------------------------------- message links (permalinks)
route("POST", "mailboxes/:mb/messages/:id/share", async (c) => share.createShare(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id), c.body ?? {}));
route("GET", "mailboxes/:mb/messages/:id/shares", async (c) => share.listShares(await mb(c, "read"), uuid.parse(c.params.id)));
route("DELETE", "mailboxes/:mb/shares/:id", async (c) => { await share.revokeShare(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
/** The viewer may be signed in (needed for organization-only links) or not. */
/** The signed-in viewer of a public link, if any. Same checks as any signed-in request (allowed networks, required
 *  account actions): someone those block counts as not signed in, so links limited to the organization don't open. */
const optionalViewer = async (req: NextRequest) => {
  const u = await sessionUser(req).catch(() => null);
  return u ? { userId: u.userId } : null;
};
/** Small styles shared by the public link pages (light and dark, phone-sized). */
const PUBLIC_PAGE_CSS = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f5f7;font:15px/1.5 system-ui,"Segoe UI",sans-serif;color:#1f2329}main{background:#fff;border:1px solid #e6e8eb;border-radius:12px;padding:28px;max-width:440px;width:calc(100% - 32px);box-sizing:border-box;display:grid;gap:10px}.brand{font-weight:600;font-size:14px;color:#2563eb}h1{font-size:17px;margin:0;word-break:break-word}.m{color:#5b616b;font-size:13px}@media (prefers-color-scheme:dark){body{background:#111318;color:#e6e8eb}main{background:#1a1d23;border-color:#2b2f36}.brand{color:#8ab0ff}.m{color:#a3a9b3}}`;
/** A public link that can't be shown: a short page that says why and what to do next. */
const sharePage = (status: number, title: string, text: string) => new NextResponse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Bishnoi</title><style>${PUBLIC_PAGE_CSS}</style></head>
<body><main><div class="brand">Bishnoi</div><h1>${esc(title)}</h1><div class="m">${esc(text)}</div></main></body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } });
// ---------------------------------------------------------------- SCIM 2.0 provisioning (directory/scim.ts)
// Called by identity providers with a bearer token: no session cookie, no same-origin check.
const scimRoute = (method: string, path: string, fn: (orgId: string, c: Ctx, body: unknown) => Promise<unknown>, status = 200) =>
  route(method, `scim/v2/${path}`, async (c) => {
    try {
      const orgId = await scim.scimOrg(c.req.headers.get("authorization"));
      // rawBody: the dispatcher leaves the body unread, so application/json and application/scim+json both arrive
      // here; read only after the token checks out, with a cap.
      let body: unknown;
      if (["POST", "PUT", "PATCH"].includes(method)) {
        const text = (await readBodyLimited(c.req, SCIM_MAX_BYTES, "This request is too large")).toString("utf8");
        try { body = JSON.parse(text); } catch { throw new scim.ScimError(400, "Malformed JSON", "invalidSyntax"); }
      }
      const out = await fn(orgId, c, body);
      return scim.scimResponse(out, status);
    } catch (e) { return scim.scimErrorResponse(e); }
  }, { public: true, crossSite: true, raw: true, rawBody: true });
const SCIM_MAX_BYTES = 5 * 1024 * 1024;
scimRoute("GET", "ServiceProviderConfig", async () => scim.serviceProviderConfig());
scimRoute("GET", "ResourceTypes", async () => scim.resourceTypes());
scimRoute("GET", "Schemas", async () => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"], totalResults: 0, Resources: [] }));
scimRoute("GET", "Users", async (orgId, c) => scim.listUsers(orgId, c.query));
scimRoute("POST", "Users", async (orgId, _c, body) => scim.createUser(orgId, body), 201);
scimRoute("GET", "Users/:id", async (orgId, c) => scim.getUser(orgId, c.params.id!));
scimRoute("PUT", "Users/:id", async (orgId, c, body) => scim.replaceUser(orgId, c.params.id!, body));
scimRoute("PATCH", "Users/:id", async (orgId, c, body) => scim.patchUser(orgId, c.params.id!, body));
scimRoute("DELETE", "Users/:id", async (orgId, c) => { await scim.deleteUser(orgId, c.params.id!); return null; }, 204);
scimRoute("GET", "Groups", async (orgId, c) => scimGroups.listGroups(orgId, c.query));
scimRoute("POST", "Groups", async (orgId, _c, body) => scimGroups.createGroup(orgId, body), 201);
scimRoute("GET", "Groups/:id", async (orgId, c) => scimGroups.getGroup(orgId, c.params.id!));
scimRoute("PUT", "Groups/:id", async (orgId, c, body) => scimGroups.replaceGroup(orgId, c.params.id!, body));
scimRoute("PATCH", "Groups/:id", async (orgId, c, body) => scimGroups.patchGroup(orgId, c.params.id!, body));
scimRoute("DELETE", "Groups/:id", async (orgId, c) => { await scimGroups.deleteGroup(orgId, c.params.id!); return null; }, 204);

// ---------------------------------------------------------------- large attachments (mail/large-files.ts)
route("GET", "mailboxes/:mb/large-files", async (c) => largeFiles.listLargeFiles(await mb(c, "send")));
route("POST", "mailboxes/:mb/large-files", async (c) => largeFiles.createLargeFile(await mb(c, "send"), c.user.userId, c.body));
route("PUT", "mailboxes/:mb/large-files/:id/chunk", async (c) => {
  const x = await mb(c, "send");
  const offset = z.coerce.number().int().min(0).parse(c.query.get("offset"));
  return largeFiles.appendLargeChunk(x, uuid.parse(c.params.id), offset, await readBodyLimited(c.req, largeFiles.MAX_CHUNK, "Chunk too large"));
});
route("POST", "mailboxes/:mb/large-files/:id/finish", async (c) => largeFiles.finishLargeFile(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)));
route("DELETE", "mailboxes/:mb/large-files/:id", async (c) => { await largeFiles.revokeLargeFile(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
// Public: the download page and the download itself. Anyone with the link; nothing else is reachable through it.
const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[ch]!);
const fmtBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
route("GET", "large/:token", async ({ params }) => {
  const info = await largeFiles.linkInfo(params.token!);
  if (!info) return sharePage(404, "This download link isn't available", "It has expired, the sender removed it, or the address is incomplete. Ask the sender to send you a new link.");
  const r = info.row;
  const left = r.maxDownloads !== null ? ` · ${r.maxDownloads - r.downloadCount} download${r.maxDownloads - r.downloadCount === 1 ? "" : "s"} left` : "";
  const warn = r.scanStatus === "clean" ? "Checked for viruses." : "This file is too large to be checked for viruses. Open it only if you trust the sender.";
  // The expiry is written in UTC; a tiny script (allowed by its nonce only) rewrites it in the visitor's own time zone.
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(r.filename)} · Bishnoi</title>
<style>${PUBLIC_PAGE_CSS}a.b{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:9px 16px;border-radius:7px;font-weight:500;justify-self:start}.w{font-size:12.5px;color:${r.scanStatus === "clean" ? "#15803d" : "#b45309"}}@media (prefers-color-scheme:dark){.w{color:${r.scanStatus === "clean" ? "#4ade80" : "#fbbf24"}}}</style></head>
<body><main><div class="brand">Bishnoi</div><div class="m">${esc(info.sender.name)} &lt;${esc(info.sender.address)}&gt; sent you a file</div><h1>${esc(r.filename)}</h1>
<div class="m">${fmtBytes(r.sizeBytes)} · available until <time datetime="${esc(r.expiresAt.toISOString())}">${esc(r.expiresAt.toUTCString().replace(/:\d\d GMT$/, " UTC"))}</time>${left}</div>
<a class="b" href="/api/large/${esc(params.token!)}/download" rel="nofollow">Download</a><div class="w">${warn}</div><div class="m" style="font-size:12px">After that date the link stops working; ask the sender if you need the file again.</div></main>
<script nonce="${nonce}">for(const t of document.querySelectorAll("time[datetime]")){try{t.textContent=new Date(t.getAttribute("datetime")).toLocaleString(undefined,{year:"numeric",month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"})}catch(e){}}</script></body></html>`;
  return new NextResponse(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'none'; frame-ancestors 'none'`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } });
}, { public: true, raw: true });
route("GET", "large/:token/download", async ({ params }) => {
  const d = await largeFiles.startDownload(params.token!);
  if (!d) return sharePage(404, "This download isn't available", "The link has expired, the sender removed it, or it reached its download limit. Ask the sender to send you a new link.");
  return new NextResponse(d.body, { headers: {
    "Content-Type": "application/octet-stream", "Content-Length": String(d.row.sizeBytes),
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(d.row.filename)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  } });
}, { public: true, raw: true });

// ---------------------------------------------------------------- folder sharing (owner side needs the mailbox's admin capability)
route("GET", "mailboxes/:mb/folder-shares", async (c) => folderShares.sharedFolderIds((await mb(c, "read")).mailboxId));
route("GET", "mailboxes/:mb/folders/:id/shares", async (c) => folderShares.listFolderShares(await mb(c, "admin"), uuid.parse(c.params.id)));
route("POST", "mailboxes/:mb/folders/:id/shares", async (c) => folderShares.shareFolder(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id), c.body));
route("PATCH", "mailboxes/:mb/folder-shares/:id", async (c) => {
  const { permission } = z.object({ permission: folderShares.permissionSchema }).parse(c.body);
  await folderShares.updateFolderShare(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id), permission);
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/folder-shares/:id", async (c) => { await folderShares.removeFolderShare(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
// Recipient side: everything is resolved from the share id, never from a mailbox id.
route("GET", "shared-folders", async ({ user }) => folderShares.foldersSharedWith(user.userId));
route("GET", "shared-folders/search", async ({ user, query }) => folderShares.searchSharedFolders(user.userId, z.string().max(500).parse(query.get("q") ?? "")));
route("DELETE", "shared-folders/:id", async ({ user, params }) => { await folderShares.leaveFolderShare(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("GET", "shared-folders/:id/messages", async ({ user, params, query }) => folderShares.listSharedMessages(await folderShares.requireFolderShare(user.userId, uuid.parse(params.id)), Object.fromEntries(query)));
route("GET", "shared-folders/:id/messages/:msg", async ({ user, params }) => folderShares.getSharedMessage(await folderShares.requireFolderShare(user.userId, uuid.parse(params.id)), uuid.parse(params.msg)));
route("POST", "shared-folders/:id/actions", async ({ user, params, body }) => folderShares.sharedAction(user.userId, uuid.parse(params.id), body));
route("GET", "shared-folders/:id/attachments/:att", async ({ user, params, query }) => {
  const s = await folderShares.requireFolderShare(user.userId, uuid.parse(params.id));
  return serveAttachment(await folderShares.sharedAttachment(s, uuid.parse(params.att)), query);
}, { raw: true });

route("GET", "share/:token", async ({ req, params }) => {
  try {
    const html = await share.viewShare(params.token!, await optionalViewer(req));
    return new NextResponse(html, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Downloads (attachment links) are same-origin GETs; nothing else may load or run.
      "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox allow-downloads allow-same-origin",
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex",
    } });
  } catch (e) {
    // The configured origin, not the request's Host header (a proxy passing Host through would make it a redirect elsewhere).
    if (e instanceof AppError && e.code === "unauthenticated") return NextResponse.redirect(new URL(`/login?returnTo=${encodeURIComponent(`/share/${params.token}`)}`, env().APP_ORIGIN));
    if (e instanceof AppError) return sharePage(404, "This link isn't available", "It has expired or the sender turned it off. Ask the sender to send you a new link.");
    throw e;
  }
}, { public: true, raw: true });
route("GET", "share/:token/attachments/:id", async ({ req, params }) => {
  try {
    const att = await share.shareAttachment(params.token!, uuid.parse(params.id), await optionalViewer(req));
    const data = await blobStore().get(att.blobKey);
    return new NextResponse(new Uint8Array(data), { headers: {
      "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    } });
  } catch (e) {
    if (e instanceof AppError || e instanceof z.ZodError) return sharePage(404, "This file isn't available", "The link has expired or the sender turned it off. Ask the sender to send you a new link.");
    throw e;
  }
}, { public: true, raw: true });

/** A domain's BIMI logo: public, because receivers fetch it from the address in the domain's BIMI record. */
route("GET", "bimi/:id/logo.svg", async ({ params }) => {
  const logo = await bimiLogos.publicBimiLogo(uuid.parse(params.id));
  return new NextResponse(new Uint8Array(logo.bytes), { headers: { ...bimiLogos.svgHeaders("public, max-age=3600"), ETag: `"${logo.sha256.slice(0, 32)}"` } });
}, { public: true, raw: true });

/**
 * MTA-STS policy (mail/mta-sts.ts), served at https://mta-sts.<domain>/.well-known/mta-sts.txt
 * (next.config.ts rewrites that path here). The host name says which domain's policy.
 */
route("GET", "mta-sts/policy", async ({ req }) => {
  const host = (trustProxyHops() > 0 ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : null) || req.headers.get("host");
  const text = await policyForHost(host);
  if (!text) return new NextResponse("No MTA-STS policy is published for this host.\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  return new NextResponse(text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
}, { public: true, raw: true });

/**
 * Booking pages (apps/booking-pages.ts): anyone with the link sees free times and asks for one (the visitor
 * confirms by email). Limited per address and page; when the address isn't known (TRUST_PROXY off behind a
 * proxy) per page instead, with a larger allowance, so one page's visitors can't use up everyone's.
 */
const BOOKING_WINDOW_MS = { view: 600_000, book: 3600_000, confirm: 3600_000 } as const;
/** Counted across app instances (platform/shared-rate-limit.ts). */
async function bookingRateLimit(kind: "view" | "book" | "confirm", ip: string | null, slug: string) {
  const s = slug.toLowerCase().slice(0, 60);
  const [perIp, perPage] = { view: [120, 600], book: [10, 30], confirm: [30, 120] }[kind] as [number, number];
  const key = ip ? `${ip}:${s}` : `?:${s}`, limit = ip ? perIp : perPage;
  if (!(await takeShared(`booking-${kind}`, key, limit, BOOKING_WINDOW_MS[kind]))) throw new AppError("rate_limited", kind === "view" ? "Too many requests. Wait a few minutes." : "Too many bookings from this address. Try again later.");
}
route("GET", "book/:slug", async ({ req, params, query }) => {
  await bookingRateLimit("view", clientInfo(req).ip, params.slug!);
  const from = new Date(query.get("from") ?? Date.now());
  return bookingPagesApi.publicPage(params.slug!, Number.isNaN(from.getTime()) ? new Date() : from, Math.max(1, Math.min(31, Math.trunc(Number(query.get("days") ?? 14)) || 14)));
}, { public: true });
route("POST", "book/:slug", async ({ req, params, body }) => {
  await bookingRateLimit("book", clientInfo(req).ip, params.slug!);
  return bookingPagesApi.requestBooking(params.slug!, body);
}, { public: true });
route("GET", "book/:slug/confirm", async ({ req, params, query }) => {
  await bookingRateLimit("confirm", clientInfo(req).ip, params.slug!);
  return bookingPagesApi.previewBooking(params.slug!, query.get("token") ?? "");
}, { public: true });
route("POST", "book/:slug/confirm", async ({ req, params, body }) => {
  await bookingRateLimit("confirm", clientInfo(req).ip, params.slug!);
  return bookingPagesApi.confirmBooking(params.slug!, z.object({ token: z.string().max(8000) }).parse(body).token);
}, { public: true });

/**
 * Confidential mail (mail/confidential.ts): the recipient's viewer. The link is the key; codes when asked for.
 * Limited per link and client address (so guessing one link's code is slow, and one script can't make every
 * recipient's links unreadable), plus per address across links when the address is known.
 */

const SECURE_LIMITS = { view: 120, code: 20, verify: 30 } as const;
/** Counted across app instances (platform/shared-rate-limit.ts), in 10-minute windows. */
async function secureRateLimit(kind: keyof typeof SECURE_LIMITS, ip: string | null, token: string) {
  const link = createHash("sha256").update(token).digest("base64url").slice(0, 22);
  const ok = (await takeShared(`secure-${kind}`, `${link}:${ip ?? "?"}`, SECURE_LIMITS[kind], 600_000)) && (!ip || (await takeShared("secure-ip", `${kind}:${ip}`, SECURE_LIMITS[kind] * 5, 600_000)));
  if (!ok) throw new AppError("rate_limited", "Too many attempts. Wait a few minutes.");
}
route("GET", "secure/:token", async ({ req, params }) => {
  await secureRateLimit("view", clientInfo(req).ip, params.token!);
  const r = await confidential.viewSecure(params.token!, req.headers.get("x-secure-access"));
  return NextResponse.json(r, { headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}, { public: true, raw: true });
route("POST", "secure/:token/code", async ({ req, params }) => { await secureRateLimit("code", clientInfo(req).ip, params.token!); return confidential.sendCode(params.token!); }, { public: true });
route("POST", "secure/:token/verify", async ({ req, params, body }) => {
  await secureRateLimit("verify", clientInfo(req).ip, params.token!);
  return confidential.verifyCode(params.token!, z.object({ code: z.string().max(20) }).parse(body).code);
}, { public: true });
/** The sender's view: which recipients have opened a confidential message. */
route("GET", "mailboxes/:mb/messages/:id/confidential", async (c) => {
  const x = await mb(c, "read");
  const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(c.params.id)), eq(schema.messages.mailboxId, x.mailboxId)), columns: { id: true } });
  if (!msg) throw notFound("Message");
  return confidential.linkStatus(msg.id);
});
route("POST", "mailboxes/:mb/messages/:id/confidential/revoke", async (c) => confidential.revoke((await mb(c, "write")).mailboxId, uuid.parse(c.params.id)));

/**
 * JMAP (access/jmap.ts). Mail apps sign in with HTTP Basic (an app password) or an API token; the session
 * cookie is never used, so these skip the same-origin check.
 */
const jmapUser = (req: NextRequest) => jmap.jmapAuth(req.headers.get("authorization"), clientInfo(req).ip, req.method);
const jmapUnauthorized = (e: unknown, req: NextRequest) => {
  if (e instanceof AppError && e.code === "unauthenticated") {
    // A browser opening the URL (a link someone sent) gets no Basic challenge: the browser's own password box on
    // this site's address would be a ready-made phishing prompt. Mail apps don't ask for HTML, so they still get it.
    const headers: Record<string, string> = browserNavigation(req) ? {} : { "WWW-Authenticate": 'Basic realm="Relaymail", charset="UTF-8"' /* kept after the rename: saved logins are per realm */ };
    return NextResponse.json({ type: "about:blank", status: 401, detail: e.message }, { status: 401, headers });
  }
  throw e;
};
route("GET", "jmap/session", async ({ req }) => {
  try { return NextResponse.json(await jmap.session(await jmapUser(req)), { headers: { "Cache-Control": "no-cache, no-store" } }); } catch (e) { return jmapUnauthorized(e, req); }
}, { public: true, crossSite: true });
route("POST", "jmap", async ({ req, body }) => {
  let user;
  try { user = await jmapUser(req); } catch (e) { return jmapUnauthorized(e, req); }
  try { return NextResponse.json(await jmap.handleRequest(user, body), { headers: { "Cache-Control": "no-store" } }); }
  catch (e) {
    if (e instanceof jmap.RequestError) return NextResponse.json(e.problem, { status: e.status, headers: { "Content-Type": "application/problem+json" } });
    throw e;
  }
}, { public: true, crossSite: true });
route("GET", "jmap/download/:account/:blob/:name", async ({ req, params, query }) => {
  let user;
  try { user = await jmapUser(req); } catch (e) { return jmapUnauthorized(e, req); }
  const acc = await jmap.accountFor(user, params.account!);
  const blob = await jmap.blobBytes(acc, params.blob!);
  if (!blob) throw notFound("Blob");
  const type = (query.get("type") || blob.type).replace(/[\r\n]/g, "");
  const name = (params.name || blob.name).replace(/[\r\n"\\]/g, "_");
  return new NextResponse(new Uint8Array(blob.body), { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "Cache-Control": "private, immutable, max-age=31536000", "X-Content-Type-Options": "nosniff" } });
}, { public: true, crossSite: true });
route("POST", "jmap/upload/:account", async ({ req, params }) => {
  let user;
  try { user = await jmapUser(req); } catch (e) { return jmapUnauthorized(e, req); }
  // rawBody: the router leaves the body alone (a JSON file stays byte for byte); read here, after sign-in, with the upload limit.
  const bytes = await readBodyLimited(req, jmap.MAX_UPLOAD, "Uploads are limited to 25 MB");
  return NextResponse.json(await jmap.upload(user, params.account!, bytes, req.headers.get("content-type") ?? "application/octet-stream"), { status: 201 });
}, { public: true, crossSite: true, rawBody: true });

/** AI help (mail/ai.ts): only when someone asks, for mail they can read. */
route("POST", "mailboxes/:mb/messages/:id/ai/summary", async (c) => ai.summarize(c.user.userId, (await mb(c, "read")).mailboxId, uuid.parse(c.params.id)));
route("POST", "mailboxes/:mb/messages/:id/ai/translate", async (c) => ai.translate(c.user.userId, (await mb(c, "read")).mailboxId, uuid.parse(c.params.id), z.object({ to: z.string().max(40).optional() }).parse(c.body ?? {}).to));
route("POST", "mailboxes/:mb/messages/:id/ai/replies", async (c) => ai.suggestReplies(c.user.userId, (await mb(c, "read")).mailboxId, uuid.parse(c.params.id)));
route("POST", "ai/write", async ({ user, body }) => ai.assistWriting(user.userId, body));
route("POST", "ai/search", async ({ user, body }) => ai.smartSearch(user.userId, z.object({ question: z.string().max(500) }).parse(body).question));

/** Safe links (mail/safe-links.ts): a link from received mail, checked as it's clicked. Signed, so it can't send anyone elsewhere. */
route("GET", "link", async ({ query }) => {
  const url = query.get("u") ?? "", messageId = query.get("m") ?? "", sig = query.get("s") ?? "";
  if (!/^https?:\/\//i.test(url) || !uuid.safeParse(messageId).success || !safeLinks.validSignature(messageId, url, sig)) {
    return new NextResponse("This link isn't valid.", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const ctx = await safeLinks.linkContext(messageId);
  const verdict = ctx?.enabled ? await safeLinks.checkLink(url, ctx.orgId) : { safe: true };
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  if (verdict.safe) return new NextResponse(null, { status: 302, headers: { ...headers, Location: url } });
  return new NextResponse(safeLinks.warningPage(url, verdict.reason ?? "This link looks dangerous.", ctx?.allowContinue ?? true), { status: 200, headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" } });
}, { public: true, raw: true });

/** Mail-app setup (access/autoconfig.ts): Thunderbird's autoconfig, by address or by the autoconfig.<domain> host. */
route("GET", "autoconfig", async ({ req, query }) => {
  const host = (trustProxyHops() > 0 ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() : null) || req.headers.get("host");
  const domain = await autoconfig.hostedDomain(query.get("emailaddress")) ?? await autoconfig.hostedDomain(host);
  if (!domain) return new NextResponse("This server doesn't host that domain.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  return new NextResponse(autoconfig.thunderbirdConfig(domain), { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}, { public: true, raw: true });

/** Outlook (and phones') Autodiscover: the address in the request says which account. */
const autodiscoverHandler = async ({ req }: { req: NextRequest }) => {
  const body = req.method === "POST" ? (await readBodyLimited(req, 64 * 1024, "Request too large")).toString("utf8") : "";
  const email = autoconfig.autodiscoverAddress(body);
  const answer = email && await autoconfig.hostedDomain(email) ? autoconfig.autodiscoverResponse(email, autoconfig.autodiscoverSchema(body)) : null;
  if (!answer) return new NextResponse("", { status: 404 });
  return new NextResponse(answer, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" } });
};
route("POST", "autodiscover", autodiscoverHandler, { public: true, raw: true, crossSite: true });
route("GET", "autodiscover", autodiscoverHandler, { public: true, raw: true, crossSite: true });

/** Settings → Mail apps: an iPhone / iPad / Mac profile with mail, calendars and contacts for the signed-in person. */
route("GET", "me/mail-apps/apple-profile", async ({ user }) => {
  const u = (await getDb().query.users.findFirst({ where: eq(schema.users.id, user.userId) }))!;
  const { davUrl } = await import("../dav/server");
  const allowed = (await securityForOrg((await membershipOf(user.userId))?.orgId)).integrations.dav;
  const profile = autoconfig.appleProfile({ email: u.email, displayName: u.displayName, davUrl: allowed ? davUrl() : null });
  return new NextResponse(profile, { headers: { "Content-Type": "application/x-apple-aspen-config", "Content-Disposition": `attachment; filename="relaymail.mobileconfig"`, "Cache-Control": "no-store" } });
}, { raw: true });

/** An outside sender's cached BIMI logo, for the reader. */
route("GET", "bimi-logos/:domain", async ({ params }) => {
  const bytes = await bimiLogos.cachedBimiLogo(z.string().min(1).max(253).parse(params.domain));
  return new NextResponse(new Uint8Array(bytes), { headers: bimiLogos.svgHeaders("private, max-age=86400") });
}, { raw: true });

// ---------------------------------------------------------------- organization signatures and work profile
/** The organization signature for mail from this mailbox and address (Admin → Signatures), filled in for the signed-in person. */
route("GET", "mailboxes/:mb/org-signature", async (c) => {
  const x = await mb(c, "read");
  const from = z.string().email().parse(c.query.get("from") ?? x.address);
  const r = await orgSignatures.renderFor(c.user.userId, x.orgId, x.mailboxId, from, c.query.get("reply") === "1");
  return r ? { ...r, html: orgSignatures.forDisplay(r.html) } : null;
});
const assetHeaders = (type: string, cache: string) => ({ "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": cache, "Content-Security-Policy": "default-src 'none'" });
/** A signature image, for members of the organization (composer, admin editor). */
route("GET", "signature-assets/:id", async ({ user, params }) => {
  const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId) });
  if (!m) throw notFound("Image");
  const { bytes, type } = await orgSignatures.assetBytes(uuid.parse(params.id), m.orgId);
  return new NextResponse(new Uint8Array(bytes), { headers: assetHeaders(type, "private, max-age=86400") });
}, { raw: true });
/** The same image for anyone: mail sent from mail apps links to it (the id is random and the picture is meant to be seen). */
route("GET", "public/signature-assets/:id", async ({ params }) => {
  const { bytes, type } = await orgSignatures.assetBytes(uuid.parse(params.id), null);
  return new NextResponse(new Uint8Array(bytes), { headers: assetHeaders(type, "public, max-age=86400") });
}, { raw: true, public: true });
/** The signed-in person's work profile (job title, department, phones), used by signature templates. */
/**
 * The person's active memberships, oldest first: the first names the company shown in signatures, and the
 * details are theirs to edit only when every one of those organizations allows it (they're shared by all).
 */
async function profileOrgs(userId: string) {
  const ms = await getDb().query.orgMembers.findMany({
    where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")),
    orderBy: (m, { asc }) => [asc(m.createdAt), asc(m.orgId)], columns: { orgId: true },
  });
  const allowed = await Promise.all(ms.map((m) => orgSignatures.selfEditAllowed(m.orgId)));
  return { orgId: ms[0]?.orgId ?? null, canEdit: allowed.every(Boolean) };
}
route("GET", "me/profile", async ({ user }) => {
  const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, user.userId), columns: { jobTitle: true, department: true, mobilePhone: true, officePhone: true } });
  const { orgId, canEdit } = await profileOrgs(user.userId);
  const org = orgId ? await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { name: true } }) : null;
  return { ...u, company: org?.name ?? null, canEdit };
});
route("PATCH", "me/profile", async ({ user, body }) => {
  if (!(await profileOrgs(user.userId)).canEdit) throw new AppError("forbidden", "Your organization manages these details; ask an administrator to change them");
  const values = orgSignatures.profileValues(orgSignatures.profileSchema.parse(body));
  if (Object.keys(values).length) await getDb().update(schema.users).set(values).where(eq(schema.users.id, user.userId));
  return { ok: true };
});

/** The organization's logo, for its signed-in members. */
route("GET", "org/logo", async ({ user }) => {
  const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId) });
  if (!m) throw notFound("Logo");
  const { bytes, type } = await orgLogo(m.orgId);
  return new NextResponse(new Uint8Array(bytes), { headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400", "Content-Security-Policy": "default-src 'none'" } });
}, { raw: true });

/** Printable HTML of a message or its conversation; download=1 saves it as an .html file. */
route("GET", "mailboxes/:mb/messages/:id/printable", async (c) => {
  const x = await mb(c, "read");
  const { html, filename } = await printableHtml(x.mailboxId, c.user.userId, uuid.parse(c.params.id), { conversation: c.query.get("conversation") === "1" });
  const download = c.query.get("download") === "1";
  return new NextResponse(html, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    // The subject becomes the file name: only printable ASCII in the plain form (line breaks would break the header).
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename.replace(/["\\\r\n]/g, "").replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    // Opened directly, the page can't run anything or load anything (images are embedded).
    "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox allow-modals",
    "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
  } });
}, { raw: true });
route("GET", "mailboxes/:mb/messages/:id/original", async (c) => {
  const x = await mb(c, "read");
  const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(c.params.id)), eq(schema.messages.mailboxId, x.mailboxId)) });
  if (!msg?.rawBlobKey) throw notFound("Original message");
  const raw = await blobStore().get(msg.rawBlobKey);
  const download = c.query.get("download") === "1";
  return new NextResponse(new Uint8Array(raw), { headers: {
    "Content-Type": download ? "message/rfc822" : "text/plain; charset=utf-8",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="message-${msg.id}.eml"`,
    "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
  } });
}, { raw: true });

// ---------------------------------------------------------------- attachments
route("POST", "mailboxes/:mb/attachments", async (c) => {
  const x = await mb(c, "write");
  // Multipart framing adds a little; the file itself is checked against MAX_UPLOAD_BYTES below.
  const form = await readFormLimited(c.req, MAX_UPLOAD_BYTES + MULTIPART_SLACK, `Attachments are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const file = form.get("file");
  if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
  if (file.size > MAX_UPLOAD_BYTES) throw new AppError("quota_exceeded", `Attachments are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  await (await import("../mail/pending-uploads")).assertUploadRoom(x.mailboxId, file.size); // unsent uploads: at most min(1 GB, free space)
  const buf = Buffer.from(await file.arrayBuffer());
  const filename = (file.name || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 255);
  const scanStatus = await scanUpload(buf, filename, { orgId: x.orgId, mailboxId: x.mailboxId, source: "upload" }); // throws for a virus or an unreachable scanner, before anything is stored
  const { key } = await blobStore().put(buf);
  const inline = form.get("inline") === "1";
  const [row] = await getDb().insert(schema.attachments).values({
    mailboxId: x.mailboxId, filename,
    contentType: file.type || "application/octet-stream", sizeBytes: buf.length, blobKey: key,
    isInline: inline, contentId: inline ? `${crypto.randomUUID()}@relaymail` : null, scanStatus,
    textContent: inline ? null : await attachmentText(buf, file.type || "", filename),
  }).returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentType: schema.attachments.contentType, contentId: schema.attachments.contentId });
  return row;
}, { raw: false });
/** Settings → Import mail: a batch of messages split from an .mbox file (or .eml files) by the browser. */
route("POST", "mailboxes/:mb/import", async (c) => {
  const x = await mb(c, "write");
  const form = await readFormLimited(c.req, Math.max(mailImport.MAX_BATCH_BYTES, mailImport.MAX_MESSAGE_BYTES) + MULTIPART_SLACK);
  const folderId = uuid.parse(form.get("folderId"));
  const files = form.getAll("message").filter((f): f is File => f instanceof File);
  if (!files.length) throw new AppError("invalid_input", "No messages in this upload");
  if (files.length > mailImport.MAX_BATCH_MESSAGES) throw new AppError("invalid_input", `At most ${mailImport.MAX_BATCH_MESSAGES} messages per upload`);
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > Math.max(mailImport.MAX_BATCH_BYTES, mailImport.MAX_MESSAGE_BYTES)) throw new AppError("invalid_input", "This upload is too large");
  const messages = await Promise.all(files.map(async (f) => Buffer.from(await f.arrayBuffer())));
  return mailImport.importBatch(x, c.user.userId, folderId, messages, { final: form.get("final") === "1", fileName: String(form.get("fileName") ?? "") });
}, { raw: false });
/** Settings → Import mail: Outlook .pst files, uploaded in chunks, then imported by the worker (mail/pst-import.ts). */
route("GET", "mailboxes/:mb/imports", async (c) => pstImport.listImports(await mb(c, "write")));
route("POST", "mailboxes/:mb/imports", async (c) => {
  const v = z.object({ fileName: z.string().min(1).max(300), sizeBytes: z.number().int().positive(), folderId: uuid.nullable().default(null) }).parse(c.body);
  return pstImport.createPstImport(await mb(c, "write"), c.user.userId, v);
});
route("PUT", "mailboxes/:mb/imports/:id/chunk", async (c) => {
  const x = await mb(c, "write");
  const offset = z.coerce.number().int().min(0).parse(c.query.get("offset"));
  return pstImport.appendChunk(x, uuid.parse(c.params.id), offset, await readBodyLimited(c.req, pstImport.MAX_CHUNK_BYTES, "Chunk too large"));
});
route("POST", "mailboxes/:mb/imports/:id/finish", async (c) => pstImport.finishUpload(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id)));
route("POST", "mailboxes/:mb/imports/:id/stop", async (c) => pstImport.stopImport(await mb(c, "write"), uuid.parse(c.params.id)));
/** "Attach my vCard": a contact card for the sender (name, the From address, organization). */
route("POST", "mailboxes/:mb/attachments/vcard", async (c) => {
  const x = await mb(c, "send");
  const { from } = z.object({ from: z.string().trim().toLowerCase().email() }).parse(c.body);
  if (!(await compose.allowedFromAddresses(getDb(), x.mailboxId, x.address)).includes(from)) throw new AppError("forbidden", "You can't send as this address");
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, x.orgId) });
  const u = x.permission === "owner" ? await getDb().query.users.findFirst({ where: eq(schema.users.id, c.user.userId) }) : null;
  const name = (u?.displayName ?? x.displayName).trim() || from;
  const [first = "", ...rest] = name.split(/\s+/);
  const vcf = toVcf([{ firstName: first, lastName: rest.join(" "), displayName: name, emails: [from], phones: [], company: org?.name ?? null, jobTitle: null, address: null, birthday: null, notes: null, groups: [] }]);
  const buf = Buffer.from(vcf, "utf8");
  const { key } = await blobStore().put(buf);
  const filename = `${name.replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 80) || "contact"}.vcf`;
  const [row] = await getDb().insert(schema.attachments).values({ mailboxId: x.mailboxId, filename, contentType: "text/vcard", sizeBytes: buf.length, blobKey: key, scanStatus: "clean", textContent: vcf.slice(0, 2000) })
    .returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentType: schema.attachments.contentType });
  return row;
});
/** Sends a stored attachment: preview, inline image, or download. Never serves active content inline. */
async function serveAttachment(att: typeof schema.attachments.$inferSelect, query: URLSearchParams) {
  assertDownloadable(att);
  if (query.get("preview") === "1") return attachmentPreview(att, { lang: query.get("lang") });
  const data = await blobStore().get(att.blobKey);
  // Only images may render inline (needed for cid: images); everything else downloads.
  const safeInline = /^image\/(png|jpe?g|gif|webp)$/i.test(att.contentType) && query.get("download") !== "1";
  return new NextResponse(new Uint8Array(data), { headers: {
    "Content-Type": safeInline ? att.contentType : "application/octet-stream",
    "Content-Disposition": `${safeInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=3600",
  } });
}
route("GET", "mailboxes/:mb/attachments/:id", async (c) => {
  const x = await mb(c, "read");
  const att = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, uuid.parse(c.params.id)), eq(schema.attachments.mailboxId, x.mailboxId)) });
  if (!att) throw notFound("Attachment");
  return serveAttachment(att, c.query);
}, { raw: true });
route("GET", "mailboxes/:mb/attachments", async (c) => {
  const x = await mb(c, "read");
  // % and _ typed in the search box are literal characters, not wildcards.
  const q = (c.query.get("q") ?? "").slice(0, 200).replace(/[%_\\]/g, (ch) => `\\${ch}`);
  return getDb().select({
    id: schema.attachments.id, filename: schema.attachments.filename, contentType: schema.attachments.contentType, sizeBytes: schema.attachments.sizeBytes,
    scanStatus: schema.attachments.scanStatus, messageId: schema.attachments.messageId, createdAt: schema.attachments.createdAt, subject: schema.messages.subject, fromAddress: schema.messages.fromAddress,
  }).from(schema.attachments).innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .where(and(eq(schema.attachments.mailboxId, x.mailboxId), eq(schema.attachments.isInline, false), q ? ilike(schema.attachments.filename, `%${q}%`) : undefined))
    .orderBy(desc(schema.attachments.createdAt)).limit(200);
});

// ---------------------------------------------------------------- compose
route("POST", "mailboxes/:mb/drafts", async (c) => compose.saveDraft(await mb(c, "write"), compose.composeSchema.parse(c.body)));
route("POST", "mailboxes/:mb/templates/:id/use", async (c) => compose.useTemplate(await mb(c, "write"), uuid.parse(c.params.id)));
route("DELETE", "mailboxes/:mb/drafts/:id", async (c) => { await compose.discardDraft(await mb(c, "write"), uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send", async (c) => {
  const x = await mb(c, "send");
  const body = z.object({ message: compose.composeSchema, scheduledAt: z.coerce.date().optional(), repeat: repeatInputSchema.optional(), remindIfNoReplyAt: z.coerce.date().optional(), sendKey: z.string().uuid().optional() }).parse(c.body);
  const prefs = await getPreferences(c.user.userId);
  const repeat = body.repeat && body.scheduledAt ? repeatRule(body.repeat, body.scheduledAt, (await regionFor(c.user.userId)).timeZone) : undefined;
  if (body.remindIfNoReplyAt && body.remindIfNoReplyAt.getTime() < (body.scheduledAt ?? new Date()).getTime() + 60_000) throw new AppError("invalid_input", "The reply reminder must be after the message is sent");
  const sent = await compose.sendMessage(x, body.message, { undoSeconds: body.scheduledAt ? 0 : prefs.compose.undoSendSeconds, scheduledAt: body.scheduledAt, repeat, actorUserId: c.user.userId, sendKey: body.sendKey });
  // A repeated request (same send key) was answered with the first send: its reminder was set then.
  if (body.remindIfNoReplyAt && !sent.repeated) await replyReminders.setReplyReminder(x, c.user.userId, sent.messageId, body.remindIfNoReplyAt);
  return sent;
});
// ---------------------------------------------------------------- reply reminders, unsubscribe, mute
route("PUT", "mailboxes/:mb/messages/:id/reply-reminder", async (c) => replyReminders.setReplyReminder(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id), z.object({ at: z.coerce.date() }).parse(c.body).at));
route("DELETE", "mailboxes/:mb/messages/:id/reply-reminder", async (c) => { await replyReminders.clearReplyReminder(await mb(c, "write"), uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/messages/:id/unsubscribe", async (c) => unsubscribe(await mb(c, "write"), c.user.userId, uuid.parse(c.params.id), { block: z.object({ block: z.boolean().default(false) }).parse(c.body ?? {}).block }));
route("POST", "mailboxes/:mb/conversations/:id/mute", async (c) => setMuted(await mb(c, "write"), uuid.parse(c.params.id), z.object({ muted: z.boolean() }).parse(c.body).muted));
route("POST", "mailboxes/:mb/send/:id/cancel", async (c) => { await compose.cancelSend(await mb(c, "send"), uuid.parse(c.params.id)); return { ok: true }; });
route("GET", "mailboxes/:mb/send/:id/state", async (c) => compose.sendState(await mb(c, "read"), uuid.parse(c.params.id)));
/** For everyone signed in: whether mail can leave right now (Outbox notices); the details are in Admin console → Status. */
route("GET", "sending-status", async (c) => compose.sendingStatus(c.user.orgId));
route("POST", "mailboxes/:mb/messages/:id/recall", async (c) => recallMessage(await mb(c, "send"), uuid.parse(c.params.id), c.user.userId, z.object({ notify: z.boolean().default(false) }).parse(c.body ?? {})));
route("POST", "mailboxes/:mb/prepare/forward-as-attachment", async (c) => {
  const { ids } = z.object({ ids: z.array(uuid).min(1).max(compose.MAX_FORWARD_AS_ATTACHMENT) }).parse(c.body);
  return compose.prepareForwardAsAttachment(await mb(c, "write"), ids); // stores attachment copies for a draft
});
route("GET", "mailboxes/:mb/prepare/:id", async (c) => {
  const mode = z.enum(["reply", "reply_all", "forward"]).parse(c.query.get("mode"));
  return compose.prepareReply(await mb(c, "read"), uuid.parse(c.params.id), mode, c.user.userId);
});

// ---------------------------------------------------------------- filters, sender lists, vacation
route("GET", "mailboxes/:mb/filters", async (c) => {
  const x = await mb(c, "read");
  return getDb().select().from(schema.filters).where(eq(schema.filters.mailboxId, x.mailboxId)).orderBy(schema.filters.direction, schema.filters.position);
});
// Filters and the vacation reply can forward or send mail as the mailbox, so changing them needs "send" (matters for shared mailboxes).
route("POST", "mailboxes/:mb/filters", async (c) => {
  const x = await mb(c, "send");
  const f = filterInputSchema.parse(c.body);
  // Locked per mailbox, so two filters made at once don't get the same place in the order.
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"filters:" + x.mailboxId}))`);
    const [{ max }] = (await tx.execute<{ max: number }>(sql`select coalesce(max(position), -1)::int as max from filters where mailbox_id = ${x.mailboxId} and direction = ${f.direction}`)).rows as [{ max: number }];
    const [row] = await tx.insert(schema.filters).values({ mailboxId: x.mailboxId, ...f, position: max + 1, createdBy: c.user.userId }).returning();
    return row;
  });
});
route("PUT", "mailboxes/:mb/filters/:id", async (c) => {
  const x = await mb(c, "send");
  const f = filterInputSchema.parse(c.body);
  const id = uuid.parse(c.params.id);
  // Who made it stays, unless the edit changes what it sends out (forward, auto reply, auto Cc/Bcc): then the
  // sending is the editor's, and ends with their access (auth/authz.ts dropDelegatedForwarding). A rename by a
  // delegate doesn't put the owner's forwarding filter at risk; a delegate adding a forward can't hide behind the owner.
  const before = await getDb().query.filters.findFirst({ where: and(eq(schema.filters.id, id), eq(schema.filters.mailboxId, x.mailboxId)) });
  if (!before) throw notFound("Filter");
  // Compared with keys sorted: the stored copy (jsonb) doesn't keep the order the request had.
  const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)])) : v);
  const sending = (actions: unknown) => JSON.stringify(canon(((actions ?? []) as { type?: string }[]).filter((a) => ["forward", "auto_reply", "auto_cc", "auto_bcc"].includes(String(a?.type)))));
  const createdBy = sending(before.actions) === sending(f.actions) ? before.createdBy : c.user.userId;
  const res = await getDb().update(schema.filters).set({ ...f, createdBy }).where(and(eq(schema.filters.id, id), eq(schema.filters.mailboxId, x.mailboxId))).returning();
  if (!res.length) throw notFound("Filter");
  return res[0];
});
route("GET", "mailboxes/:mb/auto-archive", async (c) => autoArchive.listAutoArchive((await mb(c, "read")).mailboxId));
route("PUT", "mailboxes/:mb/auto-archive", async (c) => autoArchive.saveAutoArchive(await mb(c, "write"), c.body));
route("DELETE", "mailboxes/:mb/auto-archive/:id", async (c) => { await autoArchive.deleteAutoArchive(await mb(c, "write"), uuid.parse(c.params.id)); return { ok: true }; });
/** Runs an incoming filter on mail already in a folder (Inbox by default). */
route("POST", "mailboxes/:mb/filters/:id/run", async (c) => runFilterOnExisting(await mb(c, "send"), uuid.parse(c.params.id), runFilterSchema.parse(c.body ?? {})));
/** Starts the match count again from zero (the run history is kept). */
route("POST", "mailboxes/:mb/filters/:id/reset-count", async (c) => {
  const x = await mb(c, "send");
  const res = await getDb().update(schema.filters).set({ matchCount: 0 }).where(and(eq(schema.filters.id, uuid.parse(c.params.id)), eq(schema.filters.mailboxId, x.mailboxId))).returning({ id: schema.filters.id });
  if (!res.length) throw notFound("Filter");
  return { ok: true };
});
route("POST", "mailboxes/:mb/filters/reorder", async (c) => {
  const x = await mb(c, "send");
  const { ids } = z.object({ ids: z.array(uuid).max(500) }).parse(c.body);
  await getDb().transaction(async (tx) => {
    for (const [i, id] of ids.entries()) await tx.update(schema.filters).set({ position: i }).where(and(eq(schema.filters.id, id), eq(schema.filters.mailboxId, x.mailboxId)));
  });
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/filters/:id", async (c) => {
  const x = await mb(c, "send");
  await getDb().delete(schema.filters).where(and(eq(schema.filters.id, uuid.parse(c.params.id)), eq(schema.filters.mailboxId, x.mailboxId)));
  return { ok: true };
});
route("GET", "mailboxes/:mb/sender-lists", async (c) => {
  const x = await mb(c, "read");
  return getDb().select().from(schema.senderLists).where(eq(schema.senderLists.mailboxId, x.mailboxId)).orderBy(schema.senderLists.listType, schema.senderLists.value);
});
route("POST", "mailboxes/:mb/sender-lists", async (c) => {
  const x = await mb(c, "write");
  const v = z.object({ listType: z.enum(["allow", "block", "trusted", "reject"]), value: z.string().trim().toLowerCase().regex(/^(@[a-z0-9.-]+\.[a-z]{2,}|[^\s@]+@[a-z0-9.-]+\.[a-z]{2,})$/, "Enter an email address or @domain") }).parse(c.body);
  await getDb().insert(schema.senderLists).values({ mailboxId: x.mailboxId, ...v }).onConflictDoNothing();
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/sender-lists/:id", async (c) => {
  const x = await mb(c, "write");
  await getDb().delete(schema.senderLists).where(and(eq(schema.senderLists.id, uuid.parse(c.params.id)), eq(schema.senderLists.mailboxId, x.mailboxId)));
  return { ok: true };
});
const vacationSchema = z.object({
  enabled: z.boolean(), startsAt: z.coerce.date().nullable(), endsAt: z.coerce.date().nullable(),
  subject: z.string().max(998), body: z.string().max(50000), externalBody: z.string().max(50000).nullable(),
  replyToOrg: z.boolean(), replyToExternal: z.boolean(), externalScope: z.enum(["all", "contacts", "non_contacts"]),
  intervalDays: z.number().int().min(0).max(30), directOnly: z.boolean(),
  activeDays: z.array(z.number().int().min(0).max(6)).min(1, "Choose at least one day").max(7).transform((d) => [...new Set(d)].sort()).nullable().default(null),
  calendarLinked: z.boolean().default(false),
}).refine((v) => !v.startsAt || !v.endsAt || v.startsAt < v.endsAt, "End must be after start");
route("GET", "mailboxes/:mb/vacation", async (c) => {
  const x = await mb(c, "read");
  return (await getDb().query.vacationResponders.findFirst({ where: eq(schema.vacationResponders.mailboxId, x.mailboxId) })) ?? null;
});
route("PUT", "mailboxes/:mb/vacation", async (c) => {
  const x = await mb(c, "send");
  const v = vacationSchema.parse(c.body);
  await getDb().insert(schema.vacationResponders).values({ mailboxId: x.mailboxId, ...v, updatedBy: c.user.userId })
    .onConflictDoUpdate({ target: schema.vacationResponders.mailboxId, set: { ...v, updatedBy: c.user.userId, updatedAt: new Date() } });
  return { ok: true };
});

// ---------------------------------------------------------------- signatures
route("GET", "signatures", async ({ user }) => getDb().select().from(schema.signatures).where(eq(schema.signatures.userId, user.userId)));
const sigSchema = z.object({ name: z.string().trim().min(1).max(100), html: z.string().max(100_000), defaultForNew: z.array(z.string().email()).max(50), defaultForReply: z.array(z.string().email()).max(50) });
/** One default signature per address and kind: a signature taking an address drops it from the person's others. */
/** One person's signature changes, one at a time, all or nothing: two saves can't leave two defaults for an address. */
async function releaseDefaults(userId: string, keepId: string, v: { defaultForNew: string[]; defaultForReply: string[] }) {
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"signatures:" + userId}))`);
    const others = await tx.select().from(schema.signatures).where(and(eq(schema.signatures.userId, userId), sql`${schema.signatures.id} <> ${keepId}`));
    const lower = (l: string[]) => new Set(l.map((a) => a.toLowerCase()));
    const nw = lower(v.defaultForNew), rp = lower(v.defaultForReply);
    for (const o of others) {
      const dn = o.defaultForNew.filter((a) => !nw.has(a.toLowerCase())), dr = o.defaultForReply.filter((a) => !rp.has(a.toLowerCase()));
      if (dn.length !== o.defaultForNew.length || dr.length !== o.defaultForReply.length) await tx.update(schema.signatures).set({ defaultForNew: dn, defaultForReply: dr }).where(eq(schema.signatures.id, o.id));
    }
  });
}
route("POST", "signatures", async ({ user, body }) => {
  const v = sigSchema.parse(body);
  const [row] = await getDb().insert(schema.signatures).values({ userId: user.userId, ...v, html: (await import("../mail/sanitize")).sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html }).returning();
  await releaseDefaults(user.userId, row!.id, v);
  return row;
});
route("PUT", "signatures/:id", async ({ user, body, params }) => {
  const v = sigSchema.parse(body);
  const html = (await import("../mail/sanitize")).sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html;
  const res = await getDb().update(schema.signatures).set({ ...v, html }).where(and(eq(schema.signatures.id, uuid.parse(params.id)), eq(schema.signatures.userId, user.userId))).returning({ id: schema.signatures.id });
  if (!res.length) throw notFound("Signature");
  await releaseDefaults(user.userId, res[0]!.id, v);
  return { ok: true };
});
route("DELETE", "signatures/:id", async ({ user, params }) => {
  await getDb().delete(schema.signatures).where(and(eq(schema.signatures.id, uuid.parse(params.id)), eq(schema.signatures.userId, user.userId)));
  return { ok: true };
});

// ---------------------------------------------------------------- recipient autocomplete
// Asked on every keystroke (debounced) in To, Cc, Bcc and "@" in the body: generous, but bounded per person.
const suggestHits = new SlidingWindow(60_000);
route("GET", "contacts/suggest", async ({ user, query }) => {
  if (!suggestHits.take(user.userId, 300)) throw new AppError("rate_limited", "Too many lookups. Wait a moment and try again.");
  const raw = (query.get("q") ?? "").trim().toLowerCase();
  // "@" first asks for colleagues: "@" alone lists the organization, "@ana" finds Ana there first.
  const mention = raw.startsWith("@");
  const q = raw.replace(/^@+/, "").slice(0, 200);
  type Suggestion = { address: string; name: string | null; kind: "recent" | "contact" | "person" | "group" };
  if (!q) return mention ? (await orgDirectory(user.userId, "", 10)) satisfies Suggestion[] : [];
  const like = `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;
  const db = getDb();
  const [frequent, contacts, directory] = await Promise.all([
    db.select({ address: schema.recipientStats.address, name: schema.recipientStats.name, score: schema.recipientStats.useCount }).from(schema.recipientStats)
      .where(and(eq(schema.recipientStats.userId, user.userId), or(ilike(schema.recipientStats.address, like), ilike(sql`coalesce(${schema.recipientStats.name}, '')`, like))))
      .orderBy(desc(schema.recipientStats.useCount)).limit(8),
    // The organization's shared contacts are a scan over their e-mail lists: only once two characters narrow it.
    q.length < 2 ? Promise.resolve({ rows: [] as { address: string; name: string }[] }) : db.execute<{ address: string; name: string }>(sql`
      select e.value #>> '{}' as address, c.display_name as name from contacts c, jsonb_array_elements(c.emails) e
      where c.deleted_at is null and (c.owner_user_id = ${user.userId} or (c.owner_user_id is null and c.org_id in (select org_id from org_members where user_id = ${user.userId} and status = 'active')))
        and ((e.value #>> '{}') ilike ${like} or c.display_name ilike ${like}) limit 8`),
    orgDirectory(user.userId, q, 8),
  ]);
  const colleagues = new Map(directory.map((d) => [d.address.toLowerCase(), d]));
  const list: Suggestion[] = [
    ...(mention ? directory : []),
    // Someone written to before who is also a colleague is shown as the colleague (with their directory name).
    ...frequent.map((r) => colleagues.get(r.address.toLowerCase()) ?? { address: r.address, name: r.name, kind: "recent" as const }),
    ...(mention ? [] : directory),
    ...contacts.rows.map((r) => colleagues.get(r.address.toLowerCase()) ?? { address: r.address, name: r.name, kind: "contact" as const }),
  ];
  const seen = new Set<string>();
  return list.filter((r) => { const k = r.address.toLowerCase(); return seen.has(k) ? false : (seen.add(k), true); }).slice(0, 10)
    .map(({ address, name, kind }) => ({ address, name, kind }));
});

// ---------------------------------------------------------------- productivity apps (calendar, todo, notes, contacts, bookmarks)
registerAppRoutes(route);
registerStreamRoutes(route);
registerChatRoutes(route);
registerSmartViewRoutes(route);
registerDelegationRoutes(route);
registerAiComposeRoutes(route);
registerAdminRoutes(route);

// ---------------------------------------------------------------- dispatcher
function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/"), s = path.split("/");
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i]!.startsWith(":")) {
      try { params[p[i]!.slice(1)] = decodeURIComponent(s[i]!); } catch { throw new AppError("invalid_input", "Malformed address"); }
    }
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

/**
 * JSON bodies are read with a size cap so a huge body can't exhaust memory: small for routes anyone can call
 * without signing in, larger (imports, mail merges) once signed in.
 */
const MAX_JSON_BYTES = 50 * 1024 * 1024;
const MAX_PUBLIC_JSON_BYTES = 1024 * 1024;
async function readJson(req: NextRequest, limit = MAX_JSON_BYTES): Promise<unknown> {
  const buf = await readBodyLimited(req, limit, "This request is too large");
  // A JSON content type with no body (a bare POST from a script or proxy) means "no body", not an error.
  if (!buf.toString("utf8").trim()) return undefined;
  try { return JSON.parse(buf.toString("utf8")); } catch { throw new AppError("invalid_input", "Malformed JSON"); }
}

export async function dispatch(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const { errorResponse } = await import("./http");
  try {
    const path = segments.join("/");
    let found: { r: Route; params: Record<string, string> } | null = null;
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const params = match(r.pattern, path);
      if (params) { found = { r, params }; break; }
    }
    if (!found) throw new AppError("not_found", "Unknown API endpoint");
    // A personal API token (api/tokens.ts) instead of the session cookie. Not an ambient credential, so no
    // same-origin check; the token decides what may be done.
    const bearer = req.headers.get("authorization");
    const viaToken = !found.r.public && !found.r.crossSite && /^Bearer\s+rm_/i.test(bearer ?? "");
    if (!found.r.crossSite && !viaToken) assertSameOrigin(req);
    const user = found.r.public ? (undefined as unknown as SessionUser)
      : viaToken ? await tokenUser(bearer!, clientInfo(req).ip, { pattern: found.r.pattern, method: req.method })
        : await sessionUser(req, { allowRestricted: found.r.restricted });
    const isJson = req.headers.get("content-type")?.includes("application/json");
    const body = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && isJson && !found.r.rawBody ? await readJson(req, found.r.public ? MAX_PUBLIC_JSON_BYTES : MAX_JSON_BYTES) : undefined;
    // Apps turned off and settings locked by the person's mail policy (mail/managed-settings.ts).
    if (!found.r.public && user) await assertManagedRoute(user.userId, req.method, found.r.pattern);
    const result = await found.r.handler({ req, params: found.params, user, body, query: req.nextUrl.searchParams });
    // Browser sessions: until when this sign-in can still be good (the offline copy of mail follows it, public/sw.js).
    const session = found.r.public || viaToken ? undefined : user;
    if (result instanceof NextResponse) return withSessionValidUntil(result, session);
    return withSessionValidUntil(NextResponse.json(result ?? { ok: true }, { headers: { "Cache-Control": "private, no-store" } }), session);
  } catch (err) {
    return errorResponse(err);
  }
}

