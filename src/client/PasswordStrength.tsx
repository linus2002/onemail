"use client";
import { passwordStrength } from "../lib/password-strength";

const COLORS = ["#d92d20", "#e8710a", "#d4a106", "#16a34a", "#15803d"];

/** Strength bar and tips under a new-password field. */
export function PasswordStrength({ password, personal = [] }: { password: string; personal?: string[] }) {
  if (!password) return null;
  const s = passwordStrength(password, personal);
  return (
    <div aria-live="polite" style={{ display: "grid", gap: 4, fontSize: 11.5 }}>
      <div style={{ display: "flex", gap: 3 }} aria-hidden>
        {[0, 1, 2, 3, 4].map((i) => <span key={i} style={{ flex: 1, height: 4, borderRadius: 2, background: i <= s.score ? COLORS[s.score] : "var(--border)" }} />)}
      </div>
      <span style={{ color: COLORS[s.score] }}>Password strength: {s.label}</span>
      {s.hints.map((h) => <span key={h} className="muted">{h}</span>)}
    </div>
  );
}
