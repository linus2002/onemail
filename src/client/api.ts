"use client";
import { t } from "./i18n";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

// ---------------------------------------------------------------- unsaved work and session expiry
/**
 * Places with unsaved edits (an open composer) register a check here. While any of them reports
 * unsaved work, an expired session doesn't navigate to the sign-in page (that would lose the edits):
 * the session-expired listeners are told instead, and the request fails with a 401 ApiError.
 */
/**
 * scope "mail": the composer and Settings, which stay mounted (hidden) while another app is shown, so switching
 * app keeps them; the other apps' editors close when their app is left.
 */
const unsavedWork = new Map<() => boolean, string>();
export function registerUnsavedWork(check: () => boolean, scope = ""): () => void {
  unsavedWork.set(check, scope);
  return () => { unsavedWork.delete(check); };
}
/** Set once the person has agreed to lose unsaved work (e.g. "Leave anyway" before signing out). */
let leaveConfirmed = false;
export function confirmLeave() { leaveConfirmed = true; }
/** The leaving didn't happen after all (e.g. signing out failed): unsaved work is protected again. */
export function cancelLeave() { leaveConfirmed = false; }
/** except: leave out the checks registered with that scope (switching app: "mail" work survives it). */
export function hasUnsavedWork(except?: string): boolean {
  if (leaveConfirmed) return false; // the browser's own "Leave site?" mustn't ask a second time
  for (const [check, scope] of unsavedWork) { if (except !== undefined && scope === except) continue; try { if (check()) return true; } catch { /* ignore a broken check */ } }
  return false;
}
const expiredListeners = new Set<() => void>();
export function onSessionExpired(fn: () => void): () => void {
  expiredListeners.add(fn);
  return () => { expiredListeners.delete(fn); };
}

/** The sign-in page, coming back to where the person is now. */
export function loginUrl(): string {
  if (typeof window === "undefined") return "/login";
  const here = window.location.pathname + window.location.search + window.location.hash;
  return here && here !== "/" && !here.startsWith("/login") ? `/login?returnTo=${encodeURIComponent(here)}` : "/login";
}

/** Offline (public/sw.js): set when an answer came from this device instead of the server, or the network failed. */
let offline = false;
const offlineListeners = new Set<(v: boolean) => void>();
function setOffline(v: boolean) {
  if (offline === v) return;
  offline = v;
  offlineListeners.forEach((l) => l(v));
}
export const isOffline = () => offline || (typeof navigator !== "undefined" && navigator.onLine === false);
export function onOfflineChange(fn: (offline: boolean) => void): () => void {
  offlineListeners.add(fn);
  return () => { offlineListeners.delete(fn); };
}
// The connection is back: stop saying offline now, not only after the next answer (pages refresh on "online").
if (typeof window !== "undefined") window.addEventListener("online", () => setOffline(false));

/** The offline texts, in the person's language (public/sw.js answers with the code "offline" and no wording of its own). */
const offlineText = () => t("You're offline. Check your connection.");
const notSavedOfflineText = () => t("You're offline, and this isn't saved on this device.");

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/${path}`, {
      method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"),
      headers: init.form ? undefined : init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      credentials: "same-origin",
    });
  } catch {
    // No connection at all (fetch failed before any answer).
    setOffline(true);
    throw new ApiError(0, "offline", offlineText());
  }
  setOffline(res.headers.get("X-Relaymail-Offline") === "1");
  if (res.status === 401 && !path.startsWith("auth/")) {
    if (hasUnsavedWork() && expiredListeners.size > 0) {
      for (const fn of expiredListeners) fn();
      throw new ApiError(401, "unauthenticated", t("Your session expired — sign in again in a new tab, then click Retry"));
    }
    window.location.href = loginUrl();
    throw new ApiError(401, "unauthenticated", t("Please sign in"));
  }
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  // Security policy requires account steps first; the Mail page shows them.
  if (res.status === 403 && data?.error?.code === "action_required" && window.location.pathname !== "/mail") window.location.href = "/mail";
  if (!res.ok && data?.error?.code === "offline" && res.headers.get("X-Relaymail-Offline") === "1") throw new ApiError(res.status, "offline", notSavedOfflineText());
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "error", data?.error?.message ?? t("Request failed ({status})", { status: res.status }), data?.error?.details);
  return data as T;
}
