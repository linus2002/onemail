"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";

type Info = { state: "valid" | "used" | "expired" | "invalid"; to?: string; from?: { address: string; displayName: string } | null };

// The recipient decides with a click; opening the link alone (for example by a mail scanner) confirms nothing.
// The recipient is usually outside Relaymail, so the page ends here instead of sending them to a sign-in.
export default function ConfirmForwardingPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const [info, setInfo] = useState<Info | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An unknown link is answered with state "invalid"; a failure here (offline, server error, rate limit) isn't the
  // link's fault, so it offers a retry instead of saying the link isn't valid.
  const [failed, setFailed] = useState(false);
  const load = () => { setFailed(false); api<Info>(`auth/forwarding/${encodeURIComponent(token)}`).then(setInfo, (err) => {
    if (err instanceof ApiError && (err.status === 404 || err.status === 410)) setInfo({ state: "invalid" }); else setFailed(true);
  }); };
  useEffect(load, [token]);

  async function confirm() {
    setBusy(true); setError(null);
    try { setDone((await api<{ address: string }>("auth/forwarding/confirm", { body: { token } })).address); }
    catch (err) { setError(err instanceof ApiError ? t(err.message) : t("Could not confirm")); }
    finally { setBusy(false); }
  }
  const closeNote = <div className="muted">{t("You can close this page.")}</div>;

  return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !failed && <div className="muted">{t("Checking the link…")}</div>}
        {!info && failed && (
          <><h1>{t("Something went wrong")}</h1>
            <div className="muted" role="alert">{t("The link couldn't be checked. Check your connection and try again.")}</div>
            <div><button type="button" className="btn" onClick={load}>{t("Try again")}</button></div></>
        )}
        {info && info.state !== "valid" && !done && (
          <><h1>{info.state === "expired" ? t("This link has expired") : info.state === "used" ? t("This link was already used") : t("This link isn't valid")}</h1>
            <div className="muted">{t("Ask the person who wants to forward mail to you to send a new confirmation.")}</div>
            {closeNote}</>
        )}
        {info?.state === "valid" && !done && (
          <>
            <h1>{t("Accept forwarded mail?")}</h1>
            <div className="muted">{info.from
              ? t("{name} ({address}) wants to forward all of their incoming mail to {to}.", { name: info.from.displayName, address: info.from.address, to: info.to ?? "" })
              : t("Someone wants to forward all of their incoming mail to {to}.", { to: info.to ?? "" })}</div>
            <div className="muted">{t("Only accept if you expect this. You can’t stop it from here later; ask them to remove your address.")}</div>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? t("Confirming…") : t("Yes, forward mail to me")}</button>
            <div className="muted" style={{ fontSize: 12 }}>{t("Not expecting this? Close this page; nothing is forwarded to you.")}</div>
          </>
        )}
        {done && <><h1>{t("Forwarding confirmed")}</h1><div className="muted">{t("Mail will be forwarded to {address} once the sender turns forwarding on.", { address: done })}</div>{closeNote}</>}
      </div>
    </main>
  );
}
