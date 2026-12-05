"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";

type Info = { orgName: string; address: string; displayName: string; state: "valid" | "used" | "expired"; expiresAt: string };

export default function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<Info>(`invite/${encodeURIComponent(token)}`).then((r) => { setInfo(r); setName(r.displayName); }, () => setError("This invitation link is not valid."));
  }, [token]);

  async function accept(e: React.FormEvent) {
    e.preventDefault();
    if (pw !== pw2) return setError("The passwords do not match");
    setBusy(true); setError(null);
    try {
      await api(`invite/${encodeURIComponent(token)}/accept`, { body: { password: pw, displayName: name } });
      window.location.href = "/mail";
    } catch (err) { setError(err instanceof ApiError ? err.message : "Could not accept the invitation"); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={accept}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !error && <div className="muted">Loading invitation…</div>}
        {!info && error && <><h1>Invitation not found</h1><div className="muted">{error} Ask your administrator to send a new one.</div><div className="muted">Already have an account? <a href="/login">Sign in</a></div></>}
        {info && info.state !== "valid" && <><h1>Invitation {info.state === "used" ? "already used" : "expired"}</h1>
          <div className="muted">{info.state === "used" ? "This account has already been set up. " : "Ask your administrator for a new invitation. "}<a href="/login">Go to sign in</a></div></>}
        {info && info.state === "valid" && (
          <>
            <h1>Join {info.orgName}</h1>
            <div className="muted">Your email address will be <strong style={{ color: "var(--fg)" }}>{info.address}</strong></div>
            <label>Your name<input className="input" required value={name} onChange={(e) => setName(e.target.value)} /></label>
            <label>Choose a password (at least 10 characters)<input className="input" type="password" autoComplete="new-password" minLength={10} required value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
            <PasswordStrength password={pw} />
            <label>Confirm password<input className="input" type="password" autoComplete="new-password" minLength={10} required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? "Setting up…" : "Accept invitation"}</button>
            <div className="muted" style={{ fontSize: 11.5 }}>This link expires {new Date(info.expiresAt).toLocaleDateString()}.</div>
          </>
        )}
      </form>
    </main>
  );
}
