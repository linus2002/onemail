import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import { AppError } from "../platform/errors";
import { resolveSession, type SessionUser } from "../auth/service";
import { env } from "../env";
import { ipAllowed, ipBlockedError } from "../auth/security-policy";

export const SESSION_COOKIE = "rm_session";

export function clientInfo(req: NextRequest) {
  return {
    ip: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? req.headers.get("x-real-ip") ?? null,
    userAgent: req.headers.get("user-agent"),
  };
}

/**
 * CSRF defence for cookie-authenticated mutations: SameSite=Lax cookies plus a
 * strict Origin/Referer match against APP_ORIGIN (or the request's own host in dev).
 */
export function assertSameOrigin(req: NextRequest) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.get("origin") ?? (req.headers.get("referer") ? new URL(req.headers.get("referer")!).origin : null);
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
