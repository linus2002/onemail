"use client";
import { use, useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";

// Confirmation needs a click: some mail scanners open links automatically, and that alone must not confirm an address.
export default function VerifyEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const [state, setState] = useState<{ ok: true; email: string } | { ok: false; error: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    try { setState({ ok: true, ...(await api<{ email: string }>("auth/verify-email", { body: { token } })) }); }
    catch (err) { setState({ ok: false, error: err instanceof ApiError ? t(err.message) : t("Could not confirm this address") }); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!state && (
          <>
            <h1>{t("Confirm your recovery email")}</h1>
            <div className="muted">{t("Once confirmed, password reset links can be sent to this address.")}</div>
            <button className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? t("Confirming…") : t("Confirm this address")}</button>
          </>
        )}
        {state?.ok && <><h1>{t("Recovery email confirmed")}</h1><div className="muted">{t("{email} will receive password reset links.", { email: state.email })}</div><a className="btn" href="/mail">{t("Go to Relaymail")}</a></>}
        {state && !state.ok && <><h1>{t("Couldn't confirm")}</h1><div className="error">{state.error}</div><a className="btn" href="/mail">{t("Go to Relaymail")}</a></>}
      </div>
    </main>
  );
}
