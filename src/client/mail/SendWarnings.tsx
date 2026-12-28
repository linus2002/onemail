"use client";
/**
 * The checks before sending (lib/send-warnings.ts): one dialog lists every warning, with Send anyway and Go back
 * (which has the focus, so a stray Enter doesn't send). Used by the composer (also in its own window) and quick
 * reply; it runs before the message is handed to the server, so undo send and scheduled sending work as before.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AlertTriangle } from "lucide-react";
import { api } from "../api";
import { t } from "../i18n";
import { Modal } from "./ui";
import { sendWarnings, type SendCheckInput, type SendWarning } from "../../lib/send-warnings";
import type { Preferences } from "./types";

let domains: Promise<string[] | null> | null = null;
/** The organization's domains (asked once per page; null when they couldn't be had: no external warning then). */
export function orgDomains(): Promise<string[] | null> {
  domains ??= api<{ domains: string[] }>("me/org-domains").then((r) => r.domains, () => { domains = null; return null; });
  return domains;
}

/** A warning as shown in the dialog. */
function warningText(w: SendWarning): string {
  switch (w.kind) {
    case "attachment": return t("You mentioned an attachment, but nothing is attached.");
    case "emptySubject": return t("The subject is empty.");
    case "replyAll": return t("You're replying to all {n} people in this conversation.", { n: w.count });
    case "external": return w.addresses.length === 1
      ? t("This message goes outside your organization, to {list}.", { list: w.addresses[0]! })
      : t("This message goes outside your organization, to {n} people: {list}", { n: w.addresses.length, list: w.addresses.slice(0, 20).join(", ") + (w.addresses.length > 20 ? ", …" : "") });
  }
}

function WarningsDialog({ warnings, scheduled, onDone }: { warnings: SendWarning[]; scheduled: boolean; onDone: (send: boolean) => void }) {
  // Enter on a focused button presses it; Go back starts with the focus.
  return (
    <Modal title={t("Check before sending")} onClose={() => onDone(false)}>
      <ul className="send-warnings" style={{ margin: 0, paddingLeft: 0, listStyle: "none", display: "grid", gap: 8 }}>
        {warnings.map((w) => (
          <li key={w.kind} style={{ display: "flex", gap: 8, alignItems: "flex-start", overflowWrap: "anywhere" }}>
            <AlertTriangle size={16} strokeWidth={1.7} aria-hidden style={{ flex: "none", marginTop: 2, color: "#d97706" }} />
            <span>{warningText(w)}</span>
          </li>
        ))}
      </ul>
      <p className="muted" style={{ fontSize: 12.5, margin: "10px 0 0" }}>{t("You can turn these checks off in Settings → Compose.")}</p>
      <div className="row" style={{ justifyContent: "flex-end", marginTop: 14, flexWrap: "wrap" }}>
        <button type="button" className="btn" autoFocus onClick={() => onDone(false)}>{t("Go back")}</button>
        <button type="button" className="btn btn-primary" onClick={() => onDone(true)}>{t(scheduled ? "Schedule anyway" : "Send anyway")}</button>
      </div>
    </Modal>
  );
}

let show: ((r: { warnings: SendWarning[]; scheduled: boolean; resolve: (v: boolean) => void }) => void) | null = null;
function Host() {
  const [req, setReq] = useState<{ warnings: SendWarning[]; scheduled: boolean; resolve: (v: boolean) => void } | null>(null);
  useEffect(() => { show = setReq; return () => { show = null; }; }, []);
  if (!req) return null;
  return <WarningsDialog warnings={req.warnings} scheduled={req.scheduled} onDone={(v) => { setReq(null); req.resolve(v); }} />;
}

/** Shows the warnings; true when the person chose to send anyway. */
export function confirmWarnings(warnings: SendWarning[], scheduled = false): Promise<boolean> {
  if (!warnings.length) return Promise.resolve(true);
  if (typeof document === "undefined") return Promise.resolve(true);
  return new Promise((resolve) => {
    const open = () => show!({ warnings, scheduled, resolve });
    if (show) { open(); return; }
    const el = document.createElement("div");
    el.dataset.sendWarnings = "";
    document.body.appendChild(el);
    createRoot(el).render(<Host />);
    // The host registers itself once it has rendered.
    const wait = () => (show ? open() : requestAnimationFrame(wait));
    wait();
  });
}

/** Runs the checks the person has on; true when the message may go (nothing to say, or Send anyway). */
export async function checkBeforeSend(input: SendCheckInput, prefs: Pick<Preferences, "sendWarnings">, opts: { scheduled?: boolean } = {}): Promise<boolean> {
  const settings = prefs.sendWarnings;
  const needDomains = settings?.external !== false;
  const list = sendWarnings(input, settings, needDomains ? await orgDomains() : null);
  return confirmWarnings(list, opts.scheduled);
}

/** Settings → Compose: which checks run before sending. */
export function SendWarningSettings({ prefs, update, Row }: { prefs: Preferences; update: (patch: Record<string, unknown>) => Promise<void>; Row: React.ComponentType<{ label: string; children: React.ReactNode }> }) {
  const w = { attachment: true, external: true, emptySubject: true, replyAll: true, replyAllThreshold: 10, ...prefs.sendWarnings };
  const [threshold, setThreshold] = useState(String(w.replyAllThreshold));
  // A saved value that changed elsewhere (another tab) replaces what the box shows.
  const [saved, setSaved] = useState(w.replyAllThreshold);
  if (saved !== w.replyAllThreshold) { setSaved(w.replyAllThreshold); setThreshold(String(w.replyAllThreshold)); }
  const set = (patch: Partial<typeof w>) => void update({ sendWarnings: patch });
  const saveThreshold = () => {
    const n = Math.min(500, Math.max(2, Math.round(Number(threshold) || 10)));
    setThreshold(String(n));
    if (n !== w.replyAllThreshold) set({ replyAllThreshold: n });
  };
  return (
    <Row label="Check before sending">
      <div style={{ display: "grid", gap: 6 }}>
        <label className="row"><input type="checkbox" checked={w.attachment} onChange={(e) => set({ attachment: e.target.checked })} /> {t("Warn when the message mentions an attachment but nothing is attached")}</label>
        <label className="row"><input type="checkbox" checked={w.external} onChange={(e) => set({ external: e.target.checked })} /> {t("Warn when a recipient is outside your organization")}</label>
        <label className="row"><input type="checkbox" checked={w.emptySubject} onChange={(e) => set({ emptySubject: e.target.checked })} /> {t("Warn when the subject is empty")}</label>
        <span className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          <label className="row"><input type="checkbox" checked={w.replyAll} onChange={(e) => set({ replyAll: e.target.checked })} /> {t("Warn when replying to all of more than this many people:")}</label>
          <input type="number" className="input" style={{ width: 80 }} min={2} max={500} aria-label={t("Number of people")} disabled={!w.replyAll} value={threshold}
            onChange={(e) => setThreshold(e.target.value)} onBlur={saveThreshold} onKeyDown={(e) => { if (e.key === "Enter") saveThreshold(); }} />
        </span>
      </div>
    </Row>
  );
}
