"use client";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { t } from "../i18n";

/**
 * Shown in place of a page section whose data didn't load, with a way to try again. `what` is English ("the user list");
 * it is translated here. `title` instead gives the whole sentence (English, translated here), for languages where
 * "Couldn't load {what}." doesn't read well with the thing slotted in. A detail page gives `onBack` (and its label), so a stale or deleted link isn't a dead end.
 */
export function LoadError({ error, onRetry, what = "this page", title, onBack, backLabel }: { error: string; onRetry: () => void; what?: string; title?: string; onBack?: () => void; backLabel?: string }) {
  return (
    <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start", margin: "12px 0" }}>
      <strong>{title ? t(title) : t("Couldn't load {what}.", { what: t(what) })}</strong>
      <span className="muted">{error}</span>
      <div className="row">
        <button className="btn" onClick={onRetry}><RefreshCw size={16} strokeWidth={1.6} />{t("Try again")}</button>
        {onBack && <button className="btn btn-ghost" onClick={onBack}><ArrowLeft size={16} strokeWidth={1.6} />{backLabel ?? t("Back")}</button>}
      </div>
    </div>
  );
}
