"use client";
import { use, useState } from "react";
import { Mail } from "lucide-react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";

// Confirmation needs a click: some mail scanners open links automatically, and that alone must not confirm an address.
export default function VerifyEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [state, setState] = useState<{ ok: true; email: string } | { ok: false; error: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    try { setState({ ok: true, ...(await api<{ email: string }>("auth/verify-email", { body: { token } })) }); }
    catch (err) { setState({ ok: false, error: err instanceof ApiError ? err.message : "Could not confirm this address" }); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!state && (
          <>
            <h1>Confirm your recovery email</h1>
            <div className="muted">Once confirmed, password reset links can be sent to this address.</div>
            <button className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? "Confirming…" : "Confirm this address"}</button>
          </>
        )}
        {state?.ok && <><h1>Recovery email confirmed</h1><div className="muted"><strong style={{ color: "var(--fg)" }}>{state.email}</strong> will receive password reset links.</div><a className="btn" href="/mail">Go to Relaymail</a></>}
        {state && !state.ok && <><h1>Couldn&apos;t confirm</h1><div className="error">{state.error}</div><a className="btn" href="/mail">Go to Relaymail</a></>}
      </div>
    </main>
  );
}
