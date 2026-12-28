"use client";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { t } from "../i18n";

/**
 * The heading for each `what`, as a whole sentence so every language can phrase it (agreement, word order) instead
 * of slotting a separately translated noun into "Couldn't load {what}.". Each is a catalog key (areas/r9-mail.ts).
 */
const SENTENCES: Record<string, string> = {
  "this page": "Couldn't load this page.", "the dashboard": "Couldn't load the dashboard.", "the user list": "Couldn't load the user list.",
  "the reports": "Couldn't load the reports.", "the domains": "Couldn't load the domains.", "the audit log": "Couldn't load the audit log.",
  "the organization": "Couldn't load the organization.", "the logo and announcement": "Couldn't load the logo and announcement.",
  "the backups": "Couldn't load the backups.", "the groups": "Couldn't load the groups.", "the migrations": "Couldn't load the migrations.",
  "the preserved mail": "Couldn't load the preserved mail.", "the mail policies": "Couldn't load the mail policies.",
  "the quarantine": "Couldn't load the quarantine.", "the journaling settings": "Couldn't load the journaling settings.",
  "the AI help settings": "Couldn't load the AI help settings.", "the virus detections": "Couldn't load the virus detections.",
  "the sign-in activity": "Couldn't load the sign-in activity.", "the shared mailboxes": "Couldn't load the shared mailboxes.",
  "the signature templates": "Couldn't load the signature templates.", "the status": "Couldn't load the status.",
  "the messages": "Couldn't load the messages.",
};

/**
 * Shown in place of a page section whose data didn't load, with a way to try again. `what` is English ("the user list")
 * and picks the whole translated sentence above (a `what` not listed there falls back to "Couldn't load {what}.").
 * `title` instead gives the whole sentence (English, translated here). A detail page gives `onBack` (and its label),
 * so a stale or deleted link isn't a dead end.
 */
export function LoadError({ error, onRetry, what = "this page", title, onBack, backLabel }: { error: string; onRetry: () => void; what?: string; title?: string; onBack?: () => void; backLabel?: string }) {
  return (
    <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start", margin: "12px 0" }}>
      <strong>{title ? t(title) : SENTENCES[what] ? t(SENTENCES[what]) : t("Couldn't load {what}.", { what: t(what) })}</strong>
      <span className="muted">{error}</span>
      <div className="row">
        <button className="btn" onClick={onRetry}><RefreshCw size={16} strokeWidth={1.6} />{t("Try again")}</button>
        {onBack && <button className="btn btn-ghost" onClick={onBack}><ArrowLeft size={16} strokeWidth={1.6} />{backLabel ?? t("Back")}</button>}
      </div>
    </div>
  );
}
