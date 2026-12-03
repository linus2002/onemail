/**
 * Single sign-on routes.
 *
 * Public (browser navigations, not JSON calls):
 *   GET  auth/sso/start?email=&returnTo=   → redirect to the identity provider
 *   POST auth/saml/:orgId/acs              ← the IdP posts the SAMLResponse here (cross-site form post)
 *   GET  auth/saml/:orgId/metadata         → service provider metadata XML
 *   GET/POST auth/saml/:orgId/slo          ↔ single logout (requests from the IdP, responses to ours)
 * Admin (registered through registerAdminRoutes; viewing needs a full admin, changes need the super admin):
 *   GET/PUT/DELETE admin/sso, POST admin/sso/metadata (reads IdP metadata XML, saves nothing)
 */
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { adminContext } from "../admin/admin";
import type { RouteRegistrar } from "../api/router";
import { clientInfo, setSessionCookie } from "../api/http";
import { env } from "../env";
import { AppError } from "../platform/errors";
import { completeSso, handleSlo, parseIdpMetadata, removeSsoConfig, saveSsoConfig, spMetadata, ssoOverview, SSO_REQUEST_TTL_MS, startSso } from "./saml";

/** Ties a SAML response to the browser that started sign-in. Sent on the IdP's cross-site POST, so SameSite=None (which requires Secure). */
export const SSO_COOKIE = "rm_sso";
const COOKIE_PATH = "/api/auth/saml";
const MAX_RESPONSE_BYTES = 1024 * 1024;

const appUrl = (path: string) => new URL(path, env().APP_ORIGIN);
const loginWithError = (message: string) => appUrl(`/login?sso_error=${encodeURIComponent(message)}`);
const safeMessage = (e: unknown) => (e instanceof AppError && e.status < 500 ? e.message : "Single sign-on failed. Try again, or contact your administrator.");

export function registerSsoRoutes(route: RouteRegistrar) {
  route("GET", "auth/sso/start", async ({ query }) => {
    try {
      const email = z.string().trim().min(3).max(320).parse(query.get("email") ?? "");
      const { url, binding } = await startSso(email, query.get("returnTo"));
      const res = NextResponse.redirect(url, 302);
      res.cookies.set(SSO_COOKIE, binding, { httpOnly: true, secure: true, sameSite: "none", path: COOKIE_PATH, maxAge: SSO_REQUEST_TTL_MS / 1000 });
      return res;
    } catch (e) {
      if (!(e instanceof AppError) && !(e instanceof z.ZodError)) console.error("[sso] start failed", e);
      return NextResponse.redirect(loginWithError(e instanceof z.ZodError ? "Enter your email address" : safeMessage(e)), 302);
    }
  }, { public: true });

  route("POST", "auth/saml/:orgId/acs", async ({ req, params }) => {
    // 303 so the browser follows with a GET.
    const done = (url: URL) => {
      const res = NextResponse.redirect(url, 303);
      res.cookies.set(SSO_COOKIE, "", { httpOnly: true, secure: true, sameSite: "none", path: COOKIE_PATH, maxAge: 0 });
      return res;
    };
    try {
      const { samlResponse, relayState } = await readSamlResponse(req);
      const r = await completeSso(params.orgId!, samlResponse, req.cookies.get(SSO_COOKIE)?.value, clientInfo(req), relayState);
      const res = done(appUrl(r.mfaPending ? `/login?mfa=1&returnTo=${encodeURIComponent(r.returnTo)}` : r.returnTo));
      setSessionCookie(res, r.token);
      return res;
    } catch (e) {
      if (!(e instanceof AppError)) console.error("[sso] acs failed", e);
      return done(loginWithError(safeMessage(e)));
    }
  }, { public: true, crossSite: true });

  // Single logout: the identity provider's LogoutRequest (end sessions) or LogoutResponse (finish ours).
  route("GET", "auth/saml/:orgId/slo", async ({ req, params }) => {
    try {
      const r = await handleSlo(params.orgId!, { query: req.nextUrl.search.replace(/^\?/, "") });
      return NextResponse.redirect(r.redirect, 302);
    } catch (e) { return NextResponse.redirect(loginWithError(safeMessage(e)), 302); }
  }, { public: true, crossSite: true });
  route("POST", "auth/saml/:orgId/slo", async ({ req, params }) => {
    try {
      if (!req.headers.get("content-type")?.includes("application/x-www-form-urlencoded")) throw new AppError("invalid_input", "Unexpected logout message");
      const text = await req.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new AppError("invalid_input", "The logout message is too large");
      const r = await handleSlo(params.orgId!, { form: Object.fromEntries(new URLSearchParams(text)) });
      return NextResponse.redirect(r.redirect, 303);
    } catch (e) { return NextResponse.redirect(loginWithError(safeMessage(e)), 303); }
  }, { public: true, crossSite: true });

  route("GET", "auth/saml/:orgId/metadata", async ({ params }) => {
    const orgId = z.string().uuid().parse(params.orgId);
    return new NextResponse(await spMetadata(orgId), { headers: { "Content-Type": "application/samlmetadata+xml; charset=utf-8", "Cache-Control": "public, max-age=300" } });
  }, { public: true, raw: true });

  route("GET", "admin/sso", async ({ user }) => { const c = await adminContext(user.userId); return { ...(await ssoOverview(c.orgId)), canEdit: c.role === "super_admin" }; });
  route("PUT", "admin/sso", async ({ user, body }) => { const c = await adminContext(user.userId); return saveSsoConfig(c.orgId, c.userId, body); });
  route("DELETE", "admin/sso", async ({ user }) => { const c = await adminContext(user.userId); return removeSsoConfig(c.orgId, c.userId); });
  route("POST", "admin/sso/metadata", async ({ body }) => parseIdpMetadata(z.object({ xml: z.string().min(1) }).parse(body).xml));
}

async function readSamlResponse(req: NextRequest): Promise<{ samlResponse: string; relayState: string | null }> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_RESPONSE_BYTES) throw new AppError("invalid_input", "The sign-in response is too large");
  if (!req.headers.get("content-type")?.includes("application/x-www-form-urlencoded")) throw new AppError("invalid_input", "Unexpected sign-in response");
  const text = await req.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new AppError("invalid_input", "The sign-in response is too large");
  const form = new URLSearchParams(text);
  const v = form.get("SAMLResponse");
  if (!v) throw new AppError("invalid_input", "The identity provider didn't send a sign-in response");
  return { samlResponse: v, relayState: form.get("RelayState") };
}
