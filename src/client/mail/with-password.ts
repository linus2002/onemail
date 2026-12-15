"use client";
import { ApiError } from "../api";
import { askPassword } from "../apps/dialogs";
import { t } from "../i18n";

/**
 * Runs a request the server may want the password for (creating app passwords and API tokens when the sign-in
 * wasn't recent): first without one; if the server asks for it, the person is asked and it is tried again.
 * Resolves null when they cancel. Accounts without a password get the server's own error (sign in again).
 */
export async function withPassword<T>(send: (password?: string) => Promise<T>): Promise<T | null> {
  try { return await send(); }
  catch (e) {
    if (!(e instanceof ApiError && e.status === 400 && e.message === "Password is incorrect")) throw e;
    const password = await askPassword(t("Your password"), { title: "Confirm it's you", ok: "Continue" });
    if (password === null) return null;
    return send(password); // a wrong password is shown by the caller like any other error
  }
}
