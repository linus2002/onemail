"use client";
import { use, useEffect, useState } from "react";
import { Mail } from "lucide-react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";

type Info = { state: "valid" | "used" | "expired" | "invalid"; to?: string; from?: { address: string; displayName: string } | null };

// The recipient decides with a click; opening the link alone (for example by a mail scanner) confirms nothing.
export default function ConfirmForwardingPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [info, setInfo] = useState<Info | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Info>(`auth/forwarding/${encodeURIComponent(token)}`).then(setInfo, () => setInfo({ state: "invalid" })); }, [token]);

  async function confirm() {
    setBusy(true); setError(null);
    try { setDone((await api<{ address: string }>("auth/forwarding/confirm", { body: { token } })).address); }
    catch (err) { setError(err instanceof ApiError ? err.message : "Could not confirm"); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && <div className="muted">Checking the link…</div>}
        {info && info.state !== "valid" && !done && (
          <><h1>{info.state === "expired" ? "This link has expired" : info.state === "used" ? "This link was already used" : "This link isn't valid"}</h1>
            <div className="muted">Ask the person who wants to forward mail to you to send a new confirmation.</div>
            <a className="btn" href="/mail">Go to Relaymail</a></>
        )}
        {info?.state === "valid" && !done && (
          <>
            <h1>Accept forwarded mail?</h1>
            <div className="muted"><strong style={{ color: "var(--fg)" }}>{info.from?.displayName ?? "Someone"}</strong>{info.from ? ` (${info.from.address})` : ""} wants to forward all of their incoming mail to <strong style={{ color: "var(--fg)" }}>{info.to}</strong>.</div>
            <div className="muted">Only accept if you expect this. You can’t stop it from here later; ask them to remove your address.</div>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? "Confirming…" : "Yes, forward mail to me"}</button>
            <a className="btn btn-ghost" href="/mail">Not now, go to Relaymail</a>
          </>
        )}
        {done && <><h1>Forwarding confirmed</h1><div className="muted">Mail will be forwarded to {done} once the sender turns forwarding on.</div><a className="btn" href="/mail">Go to Relaymail</a></>}
      </div>
    </main>
  );
}
