"use client";
/**
 * In-app replacements for window.confirm / prompt / alert, usable from any
 * client code (event handlers, menu items) without wiring a provider: the
 * first call mounts a small host next to <body>'s other content. Each helper
 * returns a promise, so `if (!confirm(x)) return` becomes
 * `if (!await askConfirm(x)) return`.
 */
import { t } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { hasUnsavedWork, registerUnsavedWork } from "../api";
import { createRoot } from "react-dom/client";
import { Modal } from "../mail/ui";
import { translateServerMessage } from "./server-messages";

type Choice = { value: string; label: string; primary?: boolean; danger?: boolean };
type Req =
  | { kind: "confirm"; title: string; message: string; ok: string; danger: boolean; resolve: (v: boolean) => void }
  | { kind: "prompt"; title: string; label: string; initial: string; ok: string; password: boolean; autoComplete?: string; required: boolean; resolve: (v: string | null) => void }
  | { kind: "choice"; title: string; message: string; choices: Choice[]; resolve: (v: string | null) => void }
  | { kind: "alert"; title: string; message: string; resolve: () => void };

let push: ((r: Req) => void) | null = null;
const queue: Req[] = [];

function ensureHost() {
  if (push || typeof document === "undefined") return;
  const el = document.createElement("div");
  el.dataset.dialogHost = "";
  document.body.appendChild(el);
  createRoot(el).render(<DialogHost />);
}

/** A stable key per request, so a dialog queued behind the visible one doesn't remount it (and lose half-typed input). */
const ids = new WeakMap<Req, number>();
let nextId = 0;

function open(r: Req) {
  ids.set(r, ++nextId);
  if (push) push(r);
  else { queue.push(r); ensureHost(); }
}

const VERBS = ["Delete", "Move", "Make", "Remove", "Permanently delete", "Empty", "Revoke", "Disconnect", "Stop", "Turn off", "Turn the", "Suspend", "Close", "Reset", "Release", "Leave", "Cancel the", "Clear", "Sign out", "Run"];
const DANGER = /^(Delete|Remove|Permanently|Empty|Revoke|Disconnect|Suspend|Reset|Clear)\b/;

/**
 * Ask a yes/no question. The OK button is named after the leading verb ("Delete …?" → "Delete") unless `ok` is given.
 * The verb is only recognised in an English message: callers that pass a translated message should give `ok` and,
 * for anything destructive, `danger: true` (a danger confirm is red and starts with Cancel focused).
 */
export function askConfirm(message: string, opts: { title?: string; ok?: string; danger?: boolean } = {}): Promise<boolean> {
  const verb = VERBS.find((v) => message.startsWith(v + " "));
  const ok = t(opts.ok ?? (verb && !verb.endsWith(" the") ? verb : "OK"));
  return new Promise((resolve) => open({ kind: "confirm", title: t(opts.title ?? "Please confirm"), message, ok, danger: opts.danger ?? DANGER.test(message), resolve }));
}

/** Ask for a line of text; resolves null when cancelled. */
export function askPrompt(label: string, initial = "", opts: { title?: string; ok?: string; required?: boolean } = {}): Promise<string | null> {
  return new Promise((resolve) => open({ kind: "prompt", title: t(opts.title ?? label), label: opts.title ? label : "", initial, ok: t(opts.ok ?? "OK"), password: false, required: opts.required ?? true, resolve }));
}

/** Ask for the user's password in a masked field; resolves null when cancelled. */
export function askPassword(label: string, opts: { title?: string; ok?: string; autoComplete?: "current-password" | "new-password" | "off" } = {}): Promise<string | null> {
  return new Promise((resolve) => open({ kind: "prompt", title: t(opts.title ?? "Enter password"), label, initial: "", ok: t(opts.ok ?? "Continue"), password: true, autoComplete: opts.autoComplete ?? "current-password", required: true, resolve }));
}

/** Pick one of several explicit buttons; resolves null when cancelled (Esc, backdrop or Cancel). */
export function askChoice(message: string, choices: Choice[], opts: { title?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => open({ kind: "choice", title: t(opts.title ?? "Choose"), message, choices: choices.map((c) => ({ ...c, label: t(c.label) })), resolve }));
}

/** Show a message with a single OK button. */
export function showAlert(message: string, opts: { title?: string } = {}): Promise<void> {
  return new Promise((resolve) => open({ kind: "alert", title: t(opts.title ?? "Notice"), message, resolve }));
}

function DialogHost() {
  const [items, setItems] = useState<Req[]>(() => queue.splice(0));
  useEffect(() => {
    push = (r) => setItems((cur) => [...cur, r]);
    return () => { push = null; };
  }, []);
  const cur = items[0];
  if (!cur) return null;
  const done = () => setItems((c) => c.slice(1));
  return <Dialog key={ids.get(cur) ?? 0} req={cur} done={done} />;
}

function Dialog({ req, done }: { req: Req; done: () => void }) {
  const [value, setValue] = useState(req.kind === "prompt" ? req.initial : "");
  const settled = useRef(false);
  const finish = (v: unknown) => {
    if (settled.current) return;
    settled.current = true;
    (req.resolve as (x: unknown) => void)(v);
    done();
  };
  const cancel = () => finish(req.kind === "confirm" ? false : req.kind === "alert" ? undefined : null);
  // Esc closes only this dialog, not a modal underneath it.
  const cancelRef = useRef(cancel);
  useEffect(() => { cancelRef.current = cancel; });
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); cancelRef.current(); } };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, []);
  const msg = (m: string) => <div style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>{m}</div>;

  if (req.kind === "confirm" || req.kind === "alert") return (
    <Modal title={req.title} onClose={cancel}>
      <div style={{ display: "grid", gap: 14 }}>
        {msg(req.message)}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          {/* A destructive confirm starts on Cancel, so a stray Enter doesn't delete anything. */}
          {req.kind === "confirm" && <button type="button" className="btn" autoFocus={req.danger} onClick={cancel}>{t("Cancel")}</button>}
          <button type="button" autoFocus={!(req.kind === "confirm" && req.danger)} className={req.kind === "confirm" && req.danger ? "btn btn-danger-solid" : "btn btn-primary"} onClick={() => finish(req.kind === "confirm" ? true : undefined)}>{req.kind === "confirm" ? req.ok : t("OK")}</button>
        </div>
      </div>
    </Modal>
  );

  if (req.kind === "choice") return (
    <Modal title={req.title} onClose={cancel}>
      <div style={{ display: "grid", gap: 14 }}>
        {msg(req.message)}
        <div className="row" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={cancel}>{t("Cancel")}</button>
          {req.choices.map((c, i) => (
            <button key={c.value} type="button" autoFocus={i === 0} className={c.danger ? "btn btn-danger" : c.primary ? "btn btn-primary" : "btn"} onClick={() => finish(c.value)}>{c.label}</button>
          ))}
        </div>
      </div>
    </Modal>
  );

  const id = "dlg-input";
  return (
    <Modal title={req.title} onClose={cancel}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); if (req.required && !value.trim()) return; finish(value); }}>
        {req.label && <label htmlFor={id} className="muted" style={{ whiteSpace: "pre-wrap" }}>{req.label}</label>}
        <input id={id} className="input" autoFocus type={req.password ? "password" : "text"} autoComplete={req.password ? req.autoComplete ?? "current-password" : "off"}
          value={value} onChange={(e) => setValue(e.target.value)} onFocus={(e) => !req.password && e.target.select()} />
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={cancel}>{t("Cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={req.required && !value.trim()}>{req.ok}</button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * While `dirty` reports true, the edits count as unsaved work: signing out or switching account asks first, and
 * reloading or closing the tab makes the browser ask. `dirty` is read when asked, so it can be a ref-backed check.
 */
export function useUnsavedGuard(dirty: () => boolean) {
  const live = useRef(dirty);
  useEffect(() => { live.current = dirty; });
  useEffect(() => {
    const off = registerUnsavedWork(() => live.current());
    const warn = (e: BeforeUnloadEvent) => { if (live.current() && hasUnsavedWork()) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => { off(); window.removeEventListener("beforeunload", warn); };
  }, []);
}

/** Message from an unknown thrown value. */
export const errText = (e: unknown) => translateServerMessage(e instanceof Error ? e.message : String(e)); // server messages, in the interface language
