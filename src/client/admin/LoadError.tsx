"use client";
import { RefreshCw } from "lucide-react";

/** Shown in place of a page section whose data didn't load, with a way to try again. */
export function LoadError({ error, onRetry, what = "this page" }: { error: string; onRetry: () => void; what?: string }) {
  return (
    <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start", margin: "12px 0" }}>
      <strong>Couldn&apos;t load {what}.</strong>
      <span className="muted">{error}</span>
      <button className="btn" onClick={onRetry}><RefreshCw size={16} strokeWidth={1.6} />Try again</button>
    </div>
  );
}
