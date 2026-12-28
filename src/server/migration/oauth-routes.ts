/**
 * Provider sign-in routes (migration/oauth.ts).
 *
 *   POST mailboxes/:mb/external-accounts/oauth            → { url }: "Import from Gmail / Outlook.com"
 *   POST mailboxes/:mb/external-accounts/:id/reauthorize  → { url }: "Sign in again"
 *   GET  oauth/migration/callback?code=&state=            ← the provider sends the browser back here
 * (Admin: POST admin/migrations/:id/accounts/:aid/authorize, in admin/migration.ts.)
 *
 * The callback is a browser navigation, so it answers with a redirect, never JSON: back to the admin console or to
 * Settings with ?oauth=ok, or ?oauth_error=<code> (a short code from OAUTH_ERROR_CODES; the page shows its own
 * translated words, so a crafted link can't put text on our pages). It needs the state parameter of a sign-in
 * started here (once, before it expires) and the same signed-in person who started it.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import type { RouteRegistrar } from "../api/router";
import { sessionUser } from "../api/http";
import { requireMailbox } from "../auth/authz";
import { env } from "../env";
import { AppError } from "../platform/errors";
import { completeAccountSignIn } from "../admin/migration";
import { completeProviderImport, reauthorizeAccount, startProviderImport } from "../mail/external-sync";
import { consentReady, exchangeCode, OAuthGrantError, orgApp, takeState } from "./oauth";

export const OAUTH_ERROR_CODES = ["expired", "denied", "provider", "session", "not_configured", "wrong_account", "no_email", "grant", "limit", "duplicate", "forbidden", "refused", "generic"] as const;
type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

function errorCode(e: unknown): OAuthErrorCode {
  const given = e instanceof AppError ? (e.details as { oauthError?: string } | undefined)?.oauthError : undefined;
  if (given && (OAUTH_ERROR_CODES as readonly string[]).includes(given)) return given as OAuthErrorCode;
  if (e instanceof OAuthGrantError) return "grant";
  if (e instanceof AppError && e.status < 500) {
    if (/up to \d+ accounts/.test(e.message)) return "limit";
    if (e.code === "conflict" && /already connected/.test(e.message)) return "duplicate";
    if (e.code === "forbidden") return "forbidden";
    return "refused";
  }
  return "generic";
}

export function registerMigrationOAuthRoutes(route: RouteRegistrar) {
  route("POST", "mailboxes/:mb/external-accounts/oauth", async ({ user, params, body }) => startProviderImport(await requireMailbox(user.userId, params.mb!, "admin"), user.userId, body));
  route("POST", "mailboxes/:mb/external-accounts/:id/reauthorize", async ({ user, params }) =>
    reauthorizeAccount(await requireMailbox(user.userId, params.mb!, "admin"), user.userId, z.string().uuid().parse(params.id)));

  route("GET", "oauth/migration/callback", async ({ req, query }) => {
    let dest: { path: string; params: Record<string, string> } = { path: "/mail", params: { settings: "external" } };
    const back = (result: { ok: true } | { error: OAuthErrorCode }) => {
      const q = new URLSearchParams({ ...dest.params, ...("ok" in result ? { oauth: "ok" } : { oauth_error: result.error }) });
      const res = NextResponse.redirect(new URL(`${dest.path}?${q}`, env().APP_ORIGIN), 303);
      res.headers.set("Cache-Control", "no-store");
      res.headers.set("Referrer-Policy", "no-referrer"); // the code and state stay out of the next page's Referer
      return res;
    };
    try {
      const row = await takeState(query.get("state") ?? "");
      if (!row) return back({ error: "expired" });
      if (row.purpose === "admin_account") dest = { path: "/admin", params: { section: "migration", ...(typeof row.target.migrationId === "string" ? { id: row.target.migrationId } : {}) } };
      const providerError = query.get("error");
      if (providerError) return back({ error: providerError === "access_denied" ? "denied" : "provider" });
      // The same person who started it: the session cookie (SameSite=Lax) comes along on this top-level navigation.
      const user = await sessionUser(req).catch(() => null);
      if (!user || user.userId !== row.userId) return back({ error: "session" });
      const app = await orgApp(row.orgId, row.provider);
      if (!consentReady(app)) return back({ error: "not_configured" });
      const code = query.get("code");
      if (!code || code.length > 4096) return back({ error: "provider" });
      const { tokens, email } = await exchangeCode(app, code, row.verifier);
      if (row.purpose === "admin_account") {
        await completeAccountSignIn(user.userId, row.target, tokens, email);
      } else {
        const ctx = await requireMailbox(user.userId, String(row.target.mailboxId ?? ""), "admin");
        if (ctx.orgId !== row.orgId) return back({ error: "forbidden" });
        await completeProviderImport(ctx, user.userId, row.provider, row.target, tokens, email);
      }
      return back({ ok: true });
    } catch (e) {
      // Never the error object of a token request (it can't hold tokens, but the provider's reply may echo the code).
      if (!(e instanceof AppError) && !(e instanceof OAuthGrantError)) console.error("[oauth] callback failed:", e instanceof Error ? e.message : "unknown error");
      return back({ error: errorCode(e) });
    }
  }, { public: true });
}
