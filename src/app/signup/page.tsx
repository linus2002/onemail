"use client";
import { useState } from "react";
import { Mail } from "lucide-react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";

export default function SignupPage() {
  const [f, setF] = useState({ orgName: "", domain: "", localPart: "", displayName: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("auth/register", { body: f });
      window.location.href = "/mail";
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Sign-up failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Mail</div>
        <h1>Create your organization</h1>
        <label>Organization name<input className="input" required value={f.orgName} onChange={set("orgName")} autoFocus /></label>
        <label>Your domain<input className="input" required placeholder="example.com" value={f.domain} onChange={set("domain")} /></label>
        <label>Your name<input className="input" required value={f.displayName} onChange={set("displayName")} /></label>
        <label>Email address
          <div className="row"><input className="input" required placeholder="you" value={f.localPart} onChange={set("localPart")} /><span className="muted">@{f.domain || "domain"}</span></div>
        </label>
        <label>Password (at least 10 characters)<input className="input" type="password" autoComplete="new-password" minLength={10} required value={f.password} onChange={set("password")} /></label>
        <PasswordStrength password={f.password} personal={[f.localPart, f.displayName, f.orgName].filter(Boolean)} />
        <p className="muted" style={{ margin: 0 }}>Mail between accounts on this server works immediately. External mail arrives once your domain&apos;s MX record points to this server.</p>
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={busy} type="submit">{busy ? "Creating…" : "Create account"}</button>
        <div className="muted">Already have an account? <a href="/login">Sign in</a></div>
      </form>
    </main>
  );
}
