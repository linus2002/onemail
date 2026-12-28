/**
 * Provider sign-in (OAuth 2.0) for mail migration and for people importing their own mailbox from Microsoft 365 /
 * Outlook.com or Google Workspace / Gmail. Mail is then read over IMAP with XOAUTH2
 * (outlook.office365.com:993, imap.gmail.com:993), so the existing migration and sync engines do the copying.
 *
 * - One app per organization and provider (admin console → Migration → Sign-in apps). The client secret and the
 *   Google service account key are encrypted with APP_ENCRYPTION_KEY and never returned by the API.
 * - Three ways to get a token:
 *     consent  authorization code + PKCE; the refresh token is kept (encrypted) on the account and used to get a
 *              new access token before each slice of work, so a long migration never runs on an expired token.
 *     service  Microsoft: application access (client credentials, a specific tenant). Google: a service account
 *              with domain-wide delegation (a signed JWT naming the mailbox as `sub`). Tokens are cached in memory.
 * - The state parameter is random, stored only as a hash with who started the sign-in and for what, used once, and
 *   valid for STATE_TTL_MS. The callback also requires the same signed-in person (session cookie).
 * - Token endpoints are fixed provider addresses (never taken from configuration or a key file), so nothing here
 *   can be pointed at an internal network. Tokens and provider replies are never logged or shown; only the
 *   OAuth error code decides the message.
 */
import { createHash, createSign } from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { env } from "../env";
import { AppError } from "../platform/errors";
import { decryptSecret, encryptSecret, hashToken, randomToken } from "../security/crypto";
import { SourceAuthError, sourceFactory, type MailSource, type SourceConfig } from "./source";

export const OAUTH_PROVIDERS = ["microsoft", "google"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];
export const PROVIDER_NAMES: Record<OAuthProvider, string> = { microsoft: "Microsoft", google: "Google" };
export const isOAuthProvider = (p: unknown): p is OAuthProvider => (OAUTH_PROVIDERS as readonly unknown[]).includes(p);

type ImapEndpoint = { host: string; port: number; secure: boolean };
const PROVIDER_IMAP: Record<OAuthProvider, ImapEndpoint> = {
  microsoft: { host: "outlook.office365.com", port: 993, secure: true },
  google: { host: "imap.gmail.com", port: 993, secure: true },
};
let imapOverride: Partial<Record<OAuthProvider, ImapEndpoint>> = {};
/** Tests: read a provider's mail from a local IMAP server instead. */
export function setProviderImap(p: OAuthProvider, v: ImapEndpoint | null) { if (v) imapOverride[p] = v; else { const { [p]: _gone, ...rest } = imapOverride; imapOverride = rest; } }
export const providerImap = (p: OAuthProvider): ImapEndpoint => imapOverride[p] ?? PROVIDER_IMAP[p];

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const msEndpoint = (tenant: string, what: "authorize" | "token") => `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/${what}`;
/** Delegated scopes (consent): IMAP plus the signed-in address (id_token). */
export const CONSENT_SCOPES: Record<OAuthProvider, string> = {
  microsoft: "https://outlook.office.com/IMAP.AccessAsUser.All offline_access openid email profile",
  google: "https://mail.google.com/ openid email",
};
/** Application access (service). */
export const SERVICE_SCOPES: Record<OAuthProvider, string> = { microsoft: "https://outlook.office365.com/.default", google: "https://mail.google.com/" };
/** Tenants that aren't one directory: application access needs the organization's own tenant. */
const MULTI_TENANTS = new Set(["common", "organizations", "consumers"]);

export const STATE_TTL_MS = 10 * 60_000;
/** An access token this close to expiry is renewed first. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const TOKEN_TIMEOUT_MS = 20_000;

export type TokenSet = { accessToken: string; refreshToken?: string; expiresAt: number };
/** The sign-in was revoked, expired or refused: someone has to sign in again (no point retrying). */
export class OAuthGrantError extends SourceAuthError {}

let oauthFetch: typeof fetch = (input, init) => fetch(input, init);
/** Tests: answer token requests without the network. */
export function setOAuthFetch(f: typeof fetch | null) { oauthFetch = f ?? ((input, init) => fetch(input, init)); serviceCache.clear(); }

export const redirectUri = () => new URL("/api/oauth/migration/callback", env().APP_ORIGIN).toString();

type App = typeof schema.migrationOauthApps.$inferSelect;
const OA = schema.migrationOauthApps;

export async function orgApp(orgId: string, provider: OAuthProvider): Promise<App | undefined> {
  return getDb().query.migrationOauthApps.findFirst({ where: and(eq(OA.orgId, orgId), eq(OA.provider, provider)) });
}
const secretOf = (app: App) => (app.clientSecretEnc ? decryptSecret(app.clientSecretEnc) : "");
const tenantOf = (app: App) => (app.tenantId || "common").trim();
/** Ready for people (and admins) to sign in: a client id, and a secret. */
export const consentReady = (app: App | undefined): app is App => Boolean(app?.clientId && app.clientSecretEnc);
/** Ready for application access. */
export function serviceReady(app: App | undefined): app is App {
  if (!app) return false;
  return app.provider === "google" ? Boolean(app.serviceAccountEnc) : Boolean(app.clientId && app.clientSecretEnc && !MULTI_TENANTS.has(tenantOf(app).toLowerCase()));
}

// ---------------------------------------------------------------- Google service account key
export const serviceAccountSchema = z.object({
  type: z.literal("service_account", { message: "This isn't a service account key (type must be service_account)" }),
  client_email: z.string().email("The key has no client_email"),
  private_key: z.string().includes("PRIVATE KEY", { message: "The key has no private_key" }),
}).passthrough();
export function parseServiceAccount(json: string) {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new AppError("invalid_input", "The service account key must be the JSON file downloaded from Google Cloud"); }
  const r = serviceAccountSchema.safeParse(raw);
  if (!r.success) throw new AppError("invalid_input", r.error.issues[0]?.message ?? "The service account key isn't valid");
  return { clientEmail: r.data.client_email, privateKey: r.data.private_key };
}

// ---------------------------------------------------------------- token endpoint
type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number | string; id_token?: string; error?: string };

/** Messages by OAuth error code. The provider's description is never shown (it can echo request details). */
function grantError(code: string | undefined): Error {
  switch (code) {
    case "invalid_grant": return new OAuthGrantError("The sign-in has expired or was revoked. Sign in again.");
    case "invalid_client": case "unauthorized_client": return new OAuthGrantError("The provider rejected the organization's sign-in app. Check its client ID and secret.");
    case "invalid_scope": case "access_denied": case "consent_required": case "interaction_required":
      return new OAuthGrantError("The provider didn't allow access to the mailbox. Check the app's permissions and admin consent.");
    default: return new Error("The provider's sign-in service didn't answer. Try again later.");
  }
}

async function tokenRequest(url: string, form: Record<string, string>): Promise<TokenReply & { access_token: string }> {
  let res: Response;
  try {
    res = await oauthFetch(url, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS), redirect: "error",
    });
  } catch {
    throw new Error("The provider's sign-in service didn't answer. Try again later.");
  }
  const body = (await res.json().catch(() => ({}))) as TokenReply;
  if (!res.ok || !body.access_token) {
    // Only the error code goes to the log: the reply can carry request details, and never a token we sent.
    console.warn(`[oauth] token request to ${new URL(url).host} failed: HTTP ${res.status} ${typeof body.error === "string" ? body.error.slice(0, 60) : ""}`);
    throw grantError(typeof body.error === "string" ? body.error : res.status >= 500 ? undefined : "invalid_grant");
  }
  return body as TokenReply & { access_token: string };
}

const toTokens = (r: TokenReply & { access_token: string }, keepRefresh?: string): TokenSet => ({
  accessToken: r.access_token,
  refreshToken: r.refresh_token || keepRefresh,
  expiresAt: Date.now() + Math.max(60, Number(r.expires_in) || 3600) * 1000,
});

const tokenUrl = (app: App) => (app.provider === "google" ? GOOGLE_TOKEN : msEndpoint(tenantOf(app), "token"));

export const sealTokens = (t: TokenSet) => encryptSecret(JSON.stringify(t));
export function openTokens(enc: string | null | undefined): TokenSet | null {
  if (!enc) return null;
  try { const t = JSON.parse(decryptSecret(enc)) as TokenSet; return typeof t.accessToken === "string" ? t : null; } catch { return null; }
}

export async function refreshTokens(app: App, t: TokenSet): Promise<TokenSet> {
  if (!t.refreshToken) throw new OAuthGrantError("The sign-in has expired or was revoked. Sign in again.");
  const r = await tokenRequest(tokenUrl(app), {
    grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: app.clientId, client_secret: secretOf(app),
    ...(app.provider === "microsoft" ? { scope: CONSENT_SCOPES.microsoft } : {}),
  });
  return toTokens(r, t.refreshToken); // Microsoft rotates refresh tokens; Google usually keeps the old one
}

/** The address in an id_token from the token endpoint (received directly over TLS, so its signature isn't needed). */
export function idTokenEmail(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const v = [claims.email, claims.preferred_username, claims.upn].find((x) => typeof x === "string" && x.includes("@")) as string | undefined;
    return v ? v.trim().toLowerCase() : null;
  } catch { return null; }
}

export async function exchangeCode(app: App, code: string, verifier: string): Promise<{ tokens: TokenSet; email: string | null }> {
  const r = await tokenRequest(tokenUrl(app), {
    grant_type: "authorization_code", code, redirect_uri: redirectUri(), client_id: app.clientId, client_secret: secretOf(app), code_verifier: verifier,
    ...(app.provider === "microsoft" ? { scope: CONSENT_SCOPES.microsoft } : {}),
  });
  if (!r.refresh_token) throw new OAuthGrantError("The provider didn't allow lasting access. Sign in again and accept all the requested permissions.");
  return { tokens: toTokens(r), email: idTokenEmail(r.id_token) };
}

// Application access tokens, per app (and per mailbox for Google), kept until shortly before they expire.
const serviceCache = new Map<string, TokenSet>();
export async function serviceToken(app: App, username: string, force = false): Promise<string> {
  const key = `${app.id}:${app.updatedAt.getTime()}:${app.provider === "google" ? username.toLowerCase() : ""}`;
  const hit = serviceCache.get(key);
  if (hit && !force && hit.expiresAt - Date.now() > REFRESH_MARGIN_MS) return hit.accessToken;
  let t: TokenSet;
  if (app.provider === "google") {
    if (!app.serviceAccountEnc) throw new OAuthGrantError("Add the Google service account key under Migration → Sign-in apps.");
    const sa = parseServiceAccount(decryptSecret(app.serviceAccountEnc));
    const now = Math.floor(Date.now() / 1000);
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: sa.clientEmail, scope: SERVICE_SCOPES.google, aud: GOOGLE_TOKEN, sub: username, iat: now, exp: now + 3600 })}`;
    let signature: string;
    try { signature = createSign("RSA-SHA256").update(unsigned).sign(sa.privateKey).toString("base64url"); } catch { throw new OAuthGrantError("The Google service account key couldn't be used. Upload the key file again."); }
    t = toTokens(await tokenRequest(GOOGLE_TOKEN, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }));
  } else {
    if (!serviceReady(app)) throw new OAuthGrantError("Application access needs the Microsoft tenant ID and a client secret under Migration → Sign-in apps.");
    t = toTokens(await tokenRequest(tokenUrl(app), { grant_type: "client_credentials", client_id: app.clientId, client_secret: secretOf(app), scope: SERVICE_SCOPES.microsoft }));
  }
  if (serviceCache.size > 5000) serviceCache.clear();
  serviceCache.set(key, t);
  return t.accessToken;
}

/**
 * A current access token from a stored consent token set: renewed when it expires within REFRESH_MARGIN_MS (or
 * `force`), and the renewed set handed to `save` (refresh tokens can rotate, so the new one must be kept).
 */
export async function consentToken(app: App, enc: string | null, save: (enc: string) => Promise<unknown>, force = false): Promise<string> {
  const t = openTokens(enc);
  if (!t) throw new OAuthGrantError("This account hasn't signed in yet.");
  if (!force && t.expiresAt - Date.now() > REFRESH_MARGIN_MS) return t.accessToken;
  const next = await refreshTokens(app, t);
  await save(sealTokens(next));
  return next.accessToken;
}

/**
 * Connect with a token, and if the server turns it down, once more with a freshly issued one (a token can be
 * revoked or rotated before its stated expiry).
 */
export async function connectWithToken(base: Omit<SourceConfig, "accessToken" | "password">, token: (force: boolean) => Promise<string>): Promise<MailSource> {
  try {
    return await sourceFactory()({ ...base, password: "", accessToken: await token(false) });
  } catch (e) {
    if (!(e instanceof SourceAuthError) || e instanceof OAuthGrantError) throw e;
    return sourceFactory()({ ...base, password: "", accessToken: await token(true) });
  }
}

// ---------------------------------------------------------------- sign-in state
export type StatePurpose = "admin_account" | "user_import";
const ST = schema.migrationOauthStates;

/** Start a sign-in: returns the provider address to send the browser to. */
export async function beginSignIn(opts: { userId: string; orgId: string; provider: OAuthProvider; purpose: StatePurpose; target: Record<string, unknown>; loginHint?: string }): Promise<{ url: string }> {
  const app = await orgApp(opts.orgId, opts.provider);
  if (!consentReady(app)) throw new AppError("conflict", `The organization's ${PROVIDER_NAMES[opts.provider]} sign-in app isn't set up`);
  const state = randomToken(32), verifier = randomToken(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const db = getDb();
  await db.delete(ST).where(lt(ST.expiresAt, new Date()));
  // A person can't pile up sign-ins: only their latest few stay valid.
  await db.execute(sql`delete from migration_oauth_states where user_id = ${opts.userId} and id not in (select id from migration_oauth_states where user_id = ${opts.userId} order by created_at desc limit 4)`);
  await db.insert(ST).values({ stateHash: hashToken(state), userId: opts.userId, orgId: opts.orgId, provider: opts.provider, purpose: opts.purpose, target: opts.target, verifierEnc: encryptSecret(verifier), expiresAt: new Date(Date.now() + STATE_TTL_MS) });
  const q = new URLSearchParams({
    client_id: app.clientId, redirect_uri: redirectUri(), response_type: "code", scope: CONSENT_SCOPES[opts.provider], state,
    code_challenge: challenge, code_challenge_method: "S256",
    ...(opts.provider === "google" ? { access_type: "offline", prompt: "consent", include_granted_scopes: "false" } : { prompt: "select_account" }),
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
  });
  const base = opts.provider === "google" ? GOOGLE_AUTHORIZE : msEndpoint(tenantOf(app), "authorize");
  return { url: `${base}?${q}` };
}

/** The sign-in a state parameter belongs to, removed so it can't be used again; null when unknown or expired. */
export async function takeState(state: string) {
  if (!state || state.length > 200) return null;
  const [row] = await getDb().delete(ST).where(eq(ST.stateHash, hashToken(state))).returning();
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  return { ...row, verifier: decryptSecret(row.verifierEnc), provider: row.provider as OAuthProvider, purpose: row.purpose as StatePurpose };
}
