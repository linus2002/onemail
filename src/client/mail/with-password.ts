"use client";
import { api, ApiError } from "../api";
import { askConfirm, askPassword } from "../apps/dialogs";
import { t } from "../i18n";

/**
 * Runs a request the server may want the password for (creating app passwords and API tokens when the sign-in
 * wasn't recent): first without one; if the server asks for it, the person is asked and it is tried again.
 * Resolves null when they cancel. Accounts without a password are offered to sign out and sign in again.
 */
export async function withPassword<T>(send: (password?: string) => Promise<T>): Promise<T | null> {
  try { return await send(); }
  catch (e) {
    if (await offerSignInAgain(e)) return null; // no password: a fresh sign-in is offered instead
    if (!(e instanceof ApiError && e.status === 400 && e.message === "Password is incorrect")) throw e;
    const password = await askPassword(t("Your password"), { title: "Confirm it's you", ok: "Continue" });
    if (password === null) return null;
    return send(password); // a wrong password is shown by the caller like any other error
  }
}

/** The server's answer when an account without a password (single sign-on) needs a fresh sign-in (auth/service SIGN_IN_AGAIN). */
const SIGN_IN_AGAIN = "For your security, sign out and sign in again, then do this within 10 minutes.";

/**
 * When the server asked for a fresh sign-in, offers to sign out now (the sign-in page follows) and returns true;
 * any other error returns false for the caller to show as usual.
 */
export async function offerSignInAgain(e: unknown): Promise<boolean> {
  if (!(e instanceof ApiError && e.message === SIGN_IN_AGAIN)) return false;
  if (await askConfirm(t(SIGN_IN_AGAIN), { title: "Sign in again", ok: "Sign out" })) {
    await api("auth/logout", { method: "POST" }).catch(() => undefined);
    window.location.href = new URL("/login", window.location.href).href; // a full load: the session cookie changed
  }
  return true;
}
