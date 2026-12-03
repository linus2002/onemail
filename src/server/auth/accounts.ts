/**
 * Account switching: several Relaymail accounts signed in at once in one browser.
 *
 * The active account's session stays in rm_session, exactly as before, so nothing else changes.
 * Other signed-in accounts are kept in rm_accounts: an httpOnly, SameSite=Lax cookie holding
 * their session tokens (at most MAX_EXTRA). The tokens are ordinary sessions, so the organization's
 * idle and lifetime limits, revocation ("sign out everywhere", admin suspension) and two-factor all
 * apply to them unchanged; a token that no longer resolves is dropped the next time the list is read.
 *
 * Adding an account parks the current session in rm_accounts and clears rm_session, then the normal
 * sign-in (password, two-factor, SSO) runs. Cancelling restores the most recent parked account.
 */
import type { NextRequest, NextResponse } from "next/server";
import { env } from "../env";
import { AppError } from "../platform/errors";
import { logout, resolveSession } from "./service";
import { SESSION_COOKIE, setSessionCookie, clearSessionCookie } from "../api/http";

export const ACCOUNTS_COOKIE = "rm_accounts";
export const MAX_EXTRA = 4;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,200}$/;

function readParked(req: NextRequest): string[] {
  const raw = req.cookies.get(ACCOUNTS_COOKIE)?.value ?? "";
  return [...new Set(raw.split(".").filter((t) => TOKEN_RE.test(t)))].slice(0, MAX_EXTRA + 1);
}

function writeParked(res: NextResponse, tokens: string[]) {
  if (!tokens.length) { res.cookies.set(ACCOUNTS_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 }); return; }
  res.cookies.set(ACCOUNTS_COOKIE, tokens.join("."), {
    httpOnly: true, sameSite: "lax", secure: env().NODE_ENV === "production", path: "/", maxAge: 30 * 24 * 3600,
  });
}

export interface AccountEntry { userId: string; email: string; displayName: string; active: boolean }

/**
 * The parked sessions that still work, without the active account and without duplicates
 * (signing in again as a parked account replaces its old session, which is signed out).
 */
async function liveParked(req: NextRequest, activeUserId: string | null) {
  const seen = new Set<string>(activeUserId ? [activeUserId] : []);
  const live: { token: string; userId: string; email: string; displayName: string }[] = [];
  const stale: string[] = [];
  for (const token of readParked(req)) {
    const u = await resolveSession(token, { touch: false }); // parked: listing it isn't activity
    if (!u) continue;
    if (seen.has(u.userId)) { stale.push(token); continue; }
    seen.add(u.userId);
    live.push({ token, userId: u.userId, email: u.email, displayName: u.displayName });
  }
  for (const t of stale) await logout(t);
  return live.slice(0, MAX_EXTRA);
}

/** The accounts signed in on this browser, active one first. Rewrites the cookie when entries were dropped. */
export async function listAccounts(req: NextRequest, res: NextResponse): Promise<AccountEntry[]> {
  const active = await resolveSession(req.cookies.get(SESSION_COOKIE)?.value);
  const parked = await liveParked(req, active?.userId ?? null);
  if (parked.length !== readParked(req).length) writeParked(res, parked.map((p) => p.token));
  return [
    ...(active ? [{ userId: active.userId, email: active.email, displayName: active.displayName, active: true }] : []),
    ...parked.map((p) => ({ userId: p.userId, email: p.email, displayName: p.displayName, active: false })),
  ];
}

/** "Add another account": park the current session and clear it, so the sign-in page can run. */
export async function beginAddAccount(req: NextRequest, res: NextResponse) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const active = await resolveSession(token);
  if (!active || !token) throw new AppError("unauthenticated", "Please sign in");
  const parked = await liveParked(req, active.userId);
  if (parked.length >= MAX_EXTRA) throw new AppError("invalid_input", `You can be signed in to at most ${MAX_EXTRA + 1} accounts at once. Sign out of one first.`);
  writeParked(res, [token, ...parked.map((p) => p.token)]);
  clearSessionCookie(res);
}

/** Make a parked account the active one; the current one (if any) is parked in its place. */
export async function switchAccount(req: NextRequest, res: NextResponse, userId: string | null) {
  const currentToken = req.cookies.get(SESSION_COOKIE)?.value;
  const current = await resolveSession(currentToken);
  const parked = await liveParked(req, current?.userId ?? null);
  // null = the most recently parked account (cancelling "add another account").
  const target = userId ? parked.find((p) => p.userId === userId) : parked[0];
  if (!target) throw new AppError("not_found", "That account is no longer signed in here. Sign in to it again.");
  const rest = parked.filter((p) => p !== target).map((p) => p.token);
  // A sign-in left half-way (waiting for two-factor) is abandoned, not parked.
  if (currentToken && !current) await logout(currentToken);
  writeParked(res, current && currentToken ? [currentToken, ...rest] : rest);
  setSessionCookie(res, target.token);
  return { userId: target.userId, email: target.email, displayName: target.displayName };
}

/** Sign out of the active account; the next signed-in account (if any) becomes active. */
export async function signOutActive(req: NextRequest, res: NextResponse): Promise<{ next: AccountEntry | null }> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  const current = await resolveSession(token);
  if (token) await logout(token);
  // A sign-in waiting for two-factor (e.g. "Cancel and start over") ends only itself; parked accounts stay parked.
  if (!current) { clearSessionCookie(res); return { next: null }; }
  const parked = await liveParked(req, current.userId);
  const [next, ...rest] = parked;
  writeParked(res, rest.map((p) => p.token));
  if (next) { setSessionCookie(res, next.token); return { next: { userId: next.userId, email: next.email, displayName: next.displayName, active: true } }; }
  clearSessionCookie(res);
  return { next: null };
}

/** Sign out of every account on this browser. */
export async function signOutAll(req: NextRequest, res: NextResponse) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  for (const t of [...(token ? [token] : []), ...readParked(req)]) await logout(t);
  writeParked(res, []);
  clearSessionCookie(res);
}
