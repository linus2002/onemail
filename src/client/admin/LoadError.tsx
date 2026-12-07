"use client";
import { RefreshCw } from "lucide-react";
import { t } from "../i18n";

/** Shown in place of a page section whose data didn't load, with a way to try again. `what` is English ("the user list"); it is translated here. */
export function LoadError({ error, onRetry, what = "this page" }: { error: string; onRetry: () => void; what?: string }) {
  return (
    <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start", margin: "12px 0" }}>
      <strong>{t("Couldn't load {what}.", { what: t(what) })}</strong>
      <span className="muted">{error}</span>
      <button className="btn" onClick={onRetry}><RefreshCw size={16} strokeWidth={1.6} />{t("Try again")}</button>
    </div>
  );
}
