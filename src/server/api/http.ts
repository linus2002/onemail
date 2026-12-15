import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import { AppError } from "../platform/errors";
import { resolveSession, type SessionUser } from "../auth/service";
import { isIP } from "node:net";
import { env, trustProxyHops } from "../env";
import { ipAllowed, ipBlockedError } from "../auth/security-policy";

export const SESSION_COOKIE = "rm_session";

/**
 * The client's address. X-Forwarded-For is only believed for the TRUST_PROXY reverse proxies in
 * front of the app: each appends the address it received the request from, so the client is the
 * TRUST_PROXY-th entry from the right. Entries further left were written by the client and are ignored.
 * With TRUST_PROXY=0 (default) the header is ignored entirely. Next.js route handlers don't expose
 * the socket address, so the address is then unknown (null): put the app behind a proxy and set TRUST_PROXY.
 */
let warnedNoProxy = false;
export function clientIp(headers: Headers, hops = trustProxyHops()): string | null {
  if (hops <= 0) {
    // Without client addresses, sign-in throttling and public-link limits fall back to coarser rules.
    if (!warnedNoProxy && env().NODE_ENV === "production") {
      warnedNoProxy = true;
      console.warn("TRUST_PROXY is 0: client IP addresses are unknown, so per-address rate limits and the allowed-IP list can't use them. Run behind a reverse proxy and set TRUST_PROXY.");
    }
    return null;
  }
  const entries = (headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ip = entries[entries.length - hops];
  if (!ip) return null;
  const plain = ip.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1").replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, "$1");
  return isIP(plain) ? plain : null;
}

/** A browser loading the URL as a page (a clicked link), not an app or a script calling the API. */
export function browserNavigation(req: Request): boolean {
  return req.headers.get("sec-fetch-mode") === "navigate" || /\btext\/html\b/i.test(req.headers.get("accept") ?? "");
}

export function clientInfo(req: NextRequest) {
  return { ip: clientIp(req.headers), userAgent: req.headers.get("user-agent") };
}

/**
 * Reads a request body into memory, refusing it as soon as it passes `maxBytes` (before it is all
 * read), and at once when Content-Length already says it is too big.
 */
export async function readBodyLimited(req: Request, maxBytes: number, message = "This upload is too large"): Promise<Buffer> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new AppError("quota_exceeded", message);
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new AppError("quota_exceeded", message);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** multipart/form-data with a hard size limit (see readBodyLimited). */
export async function readFormLimited(req: Request, maxBytes: number, message?: string): Promise<FormData> {
  const type = req.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) throw new AppError("invalid_input", "Expected a file upload (multipart/form-data)");
  const buf = await readBodyLimited(req, maxBytes, message);
  try {
    return await new Response(new Uint8Array(buf), { headers: { "content-type": type } }).formData();
  } catch {
    throw new AppError("invalid_input", "Malformed upload");
  }
}

/**
 * CSRF defence for cookie-authenticated mutations: SameSite=Lax cookies plus a
 * strict Origin/Referer match against APP_ORIGIN (or the request's own host in dev).
 */
export function assertSameOrigin(req: NextRequest) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  let origin = req.headers.get("origin");
  if (!origin && req.headers.get("referer")) { try { origin = new URL(req.headers.get("referer")!).origin; } catch { origin = "null"; } }
  const allowed = new Set([env().APP_ORIGIN, req.nextUrl.origin]);
  if (!origin || !allowed.has(origin)) throw new AppError("forbidden", "Cross-site request blocked");
}

/**
 * The signed-in user for an API request. Also applies the organization's
 * security policy: the allowed-IP list, and required account actions (set up
 * two-factor, change password), which block everything except the routes that
 * complete them (allowRestricted).
 */
export async function sessionUser(req: NextRequest, opts: { allowRestricted?: boolean } = {}): Promise<SessionUser> {
  const user = await resolveSession(req.cookies.get(SESSION_COOKIE)?.value);
  if (!user) throw new AppError("unauthenticated", "Please sign in");
  const ip = clientInfo(req).ip;
  if (user.security && !ipAllowed(user.security.ipRestriction, ip)) throw ipBlockedError(ip);
  if (!opts.allowRestricted && user.requiredActions?.length) {
    throw new AppError("action_required", "Your organization requires you to secure your account before continuing", { requiredActions: user.requiredActions });
  }
  return user;
}

/**
 * Until when the request's session is good, as a response header: under an idle timeout it moves on while the
 * person is active, and the service worker (public/sw.js) keeps the latest for deciding offline whether the
 * saved mail may still be shown. Only for cookie sessions (a user with validUntil).
 */
export const SESSION_VALID_UNTIL_HEADER = "X-Session-Valid-Until";
export function withSessionValidUntil<R extends NextResponse>(res: R, user: Pick<SessionUser, "validUntil" | "userId"> | undefined): R {
  const until = user?.validUntil;
  if (until && !Number.isNaN(until.getTime()) && !res.headers.has(SESSION_VALID_UNTIL_HEADER)) res.headers.set(SESSION_VALID_UNTIL_HEADER, user?.userId ? `${until.toISOString()}; user=${user.userId}` : until.toISOString());
  return res;
}

export function setSessionCookie(res: NextResponse, token: string) {
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: env().NODE_ENV === "production", path: "/", maxAge: 30 * 24 * 3600,
  });
}

export function clearSessionCookie(res: NextResponse) {
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
}

export function errorResponse(err: unknown): NextResponse {
  if (err instanceof AppError) return NextResponse.json({ error: { code: err.code, message: err.message, details: err.details } }, { status: err.status });
  if (err instanceof ZodError) {
    const first = err.issues[0];
    return NextResponse.json({ error: { code: "invalid_input", message: first ? `${first.path.join(".") || "input"}: ${first.message}` : "Invalid input", details: err.issues } }, { status: 400 });
  }
  console.error("[api] unhandled", err);
  return NextResponse.json({ error: { code: "internal", message: "Something went wrong. Please try again." } }, { status: 500 });
}
