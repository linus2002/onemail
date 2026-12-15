"use client";
import { t, useT } from "../i18n";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, loginUrl, onSessionExpired } from "../api";

/** A thrown error as text, translated when the catalog has it (as errText in apps/dialogs, which imports this file). */
const errText = (e: unknown) => t(e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- context menu / dropdown
export interface MenuItem {
  label: string; onClick?: () => void; danger?: boolean; divider?: boolean; disabled?: boolean; /** A submenu: opens in place, with a way back. */ items?: MenuItem[];
  /** A choice that is on or off: shown with a check mark and announced as checked (menuitemcheckbox, or menuitemradio with `radio`). */
  checked?: boolean; radio?: boolean;
}
const ITEM = '[role^="menuitem"]:not(:disabled)';

/** Keyboard: focus moves to the first item on open, arrows/Home/End move between items, Esc closes and returns focus. */
export function Menu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  // Submenus open in place of their parent; the stack is the path down, for "Back".
  const [stack, setStack] = useState<MenuItem[]>([]);
  const shown = stack.length ? stack[stack.length - 1]!.items ?? [] : items;
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  // Where focus was when the menu opened (taken at first render, so a re-run effect doesn't see the menu itself).
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement as HTMLElement | null));
  // Kept on screen: measured again whenever a submenu replaces the items (it can be wider or taller), before painting.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos({ x: Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8)), y: Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8)) });
  }, [x, y, stack]);
  useEffect(() => {
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) onCloseRef.current();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", close); };
  }, []);
  // Focus the first item; give focus back to the opener when the menu goes away (unless focus moved elsewhere meanwhile).
  useEffect(() => {
    // The checked choice (a sort order, a scope) has focus first, else the first item.
    (ref.current?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ?? ref.current?.querySelector<HTMLElement>(ITEM))?.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      if (opener && opener.isConnected && (!now || now === document.body)) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  useEffect(() => {
    if (stack.length) ref.current?.querySelector<HTMLElement>(ITEM)?.focus({ preventScroll: true });
  }, [stack.length]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const list = [...(ref.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (!list.length) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (i + 1) % list.length;
    else if (e.key === "ArrowUp") next = i <= 0 ? list.length - 1 : i - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else if (e.key === "Tab") { e.preventDefault(); onClose(); return; }
    else if (e.key === "ArrowLeft" && stack.length) { e.preventDefault(); e.stopPropagation(); setStack((st) => st.slice(0, -1)); return; }
    else if (e.key === "ArrowRight" && i >= 0) { if (list[i]!.dataset.sub === "1") list[i]!.click(); e.preventDefault(); e.stopPropagation(); return; }
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation(); // not the mail list's j/k / arrow shortcuts
    list[next]!.focus();
  };
  return (
    <div ref={ref} className="menu" role="menu" style={{ left: pos.x, top: pos.y }} onKeyDown={onKeyDown}>
      {stack.length > 0 && <><button role="menuitem" tabIndex={-1} className="menu-back" onClick={() => setStack((st) => st.slice(0, -1))}>‹ {stack[stack.length - 1]!.label}</button><hr /></>}
      {shown.map((it, i) => it.divider ? <hr key={i} /> : it.items ? (
        <button key={`${stack.length}-${i}`} role="menuitem" tabIndex={-1} disabled={it.disabled} data-sub="1" className="menu-sub" aria-haspopup="menu" onClick={() => setStack((st) => [...st, it])}>{it.label}<span aria-hidden>›</span></button>
      ) : (
        <button key={`${stack.length}-${i}`} role={it.checked === undefined ? "menuitem" : it.radio ? "menuitemradio" : "menuitemcheckbox"} aria-checked={it.checked}
          tabIndex={-1} disabled={it.disabled} className={it.danger ? "btn-danger" : undefined} onClick={() => { onClose(); it.onClick?.(); }}>
          {it.checked !== undefined && <span className="menu-check" aria-hidden>{it.checked ? "✓" : ""}</span>}{it.label}
        </button>
      ))}
    </div>
  );
}

export function useMenu() {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const open = useCallback((e: { clientX: number; clientY: number; preventDefault?: () => void }, items: MenuItem[]) => {
    e.preventDefault?.();
    setMenu({ x: e.clientX, y: e.clientY, items });
  }, []);
  const openAt = useCallback((el: HTMLElement, items: MenuItem[]) => {
    const r = el.getBoundingClientRect();
    setMenu({ x: r.left, y: r.bottom + 2, items });
  }, []);
  const node = menu ? <Menu {...menu} onClose={() => setMenu(null)} /> : null;
  return { open, openAt, node };
}

// ---------------------------------------------------------------- modal
/** Open modals, innermost last: only the top one answers Esc. */
const modalStack: object[] = [];
/** True while any modal dialog is on screen (global keyboard shortcuts stay quiet then). */
export const isModalOpen = () => typeof document !== "undefined" && document.querySelector('[aria-modal="true"]') !== null;
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
/**
 * Props that make a row or card that opens something usable from the keyboard: focusable, announced as a
 * button, Enter or Space act like a click (only on the row itself, not on buttons inside it).
 */
export function pressable(onActivate: () => void) {
  return {
    role: "button", tabIndex: 0, onClick: onActivate,
    onKeyDown: (e: React.KeyboardEvent) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); onActivate(); } },
  } as const;
}

const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);

/**
 * Dialog with focus handling: focus moves into it on open (an autoFocus field keeps it), Tab stays inside,
 * and focus returns to where it was on close. Esc and a click on the backdrop close it.
 * `dirty`: the dialog holds unsaved edits, so a backdrop click does nothing and Esc asks before closing
 * (`confirmClose` is the question; a default is used if omitted).
 */
/**
 * Dialog behaviour for any dialog element: focus moves in when it opens and back to what opened it when it
 * closes, Esc calls onEscape (only for the topmost dialog), and Tab stays inside. Returns the Tab handler.
 */
export function useDialogFocus(ref: React.RefObject<HTMLElement | null>, onEscape: () => void) {
  const live = useRef(onEscape);
  useLayoutEffect(() => { live.current = onEscape; }, [onEscape]);
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement as HTMLElement | null));
  useEffect(() => {
    const me = {};
    modalStack.push(me);
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) (focusables(el).find((x) => x.tagName !== "A") ?? el).focus({ preventScroll: true });
    const k = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || modalStack[modalStack.length - 1] !== me) return;
      e.preventDefault();
      live.current();
    };
    window.addEventListener("keydown", k);
    return () => {
      window.removeEventListener("keydown", k);
      const i = modalStack.indexOf(me);
      if (i >= 0) modalStack.splice(i, 1);
      const now = document.activeElement;
      if (opener && opener.isConnected && (!now || now === document.body)) opener.focus({ preventScroll: true });
    };
  }, [opener, ref]);
  return (e: React.KeyboardEvent) => {
    if (e.key !== "Tab" || !ref.current) return;
    const list = focusables(ref.current);
    if (!list.length) { e.preventDefault(); return; }
    const first = list[0]!, last = list[list.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === ref.current)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  };
}

export function Modal({ title, children, onClose, dirty = false, confirmClose }: { title: string; children: React.ReactNode; onClose: () => void; dirty?: boolean; confirmClose?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  const trap = useDialogFocus(ref, () => { if (dirty) setAsking(true); else onClose(); });
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget && !dirty) onClose(); }}>
      <div ref={ref} className="modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onKeyDown={trap}>
        <h3>{title}</h3>
        {children}
      </div>
      {asking && (
        <ConfirmModal title={t("Discard changes?")} message={confirmClose ?? t("You have unsaved changes. Close without saving them?")} confirmLabel={t("Discard changes")} cancelLabel={t("Keep editing")} danger
          onConfirm={() => { setAsking(false); onClose(); }} onClose={() => setAsking(false)} />
      )}
    </div>
  );
}

/** Yes/no question with a clearly labelled confirm button (red when it destroys something). */
export function ConfirmModal({ title, message, confirmLabel = t("OK"), cancelLabel = t("Cancel"), danger = false, onConfirm, onClose }: {
  title: string; message: React.ReactNode; confirmLabel?: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={title} onClose={() => { if (!busy) onClose(); }}>
      <div style={{ whiteSpace: "pre-wrap" }}>{message}</div>
      {error && <div className="error" role="alert">{error}</div>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        {/* A question that destroys something starts on Cancel, so Enter doesn't confirm it by accident. */}
        <button type="button" autoFocus={danger} className="btn" onClick={onClose} disabled={busy}>{cancelLabel}</button>
        <button type="button" autoFocus={!danger} className={danger ? "btn btn-danger-solid" : "btn btn-primary"} disabled={busy} onClick={async () => {
          setBusy(true); setError(null);
          try { await onConfirm(); } catch (e) { setError(errText(e)); setBusy(false); }
        }}>{confirmLabel}</button>
      </div>
    </Modal>
  );
}

/**
 * Simple prompt dialog returning the entered text. `onSubmit` may be async: the dialog stays open (button
 * disabled, repeated Enter ignored) until it settles, closes on success and shows the error otherwise.
 */
export function PromptModal({ title, label, initial = "", confirm = t("Save"), onSubmit, onClose }: { title: string; label: string; initial?: string; confirm?: string; onSubmit: (v: string) => Promise<void> | void; onClose: () => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  return (
    <Modal title={title} onClose={() => { if (!pending.current) onClose(); }} dirty={value !== initial}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault();
        if (pending.current) return;
        pending.current = true; setBusy(true); setError(null);
        try { await onSubmit(value); pending.current = false; onClose(); }
        catch (err) { pending.current = false; setBusy(false); setError(errText(err)); }
      }}>
        <label className="muted">{label}<input className="input" autoFocus value={value} onChange={(e) => setValue(e.target.value)} /></label>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
          <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? t("Saving…") : confirm}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- toasts (with undo)
/** kind "error": announced as an alert, stays 12 s (unless a ttl is given) and has a close button like every toast. */
interface Toast { id: number; text: string; action?: { label: string; run: () => void }; ttl: number; kind?: "info" | "error" }
type ToastInput = Omit<Toast, "id" | "ttl"> & { ttl?: number };
const ToastCtx = createContext<(t: ToastInput) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [expired, setExpired] = useState(false);
  const push = useCallback((t: ToastInput) => {
    const id = Date.now() + Math.random();
    const ttl = t.ttl ?? (t.kind === "error" ? 12_000 : 6000);
    setToasts((cur) => [...cur.slice(-3), { ...t, id, ttl }]);
    setTimeout(() => setToasts((cur) => cur.filter((x) => x.id !== id)), ttl);
  }, []);
  const dismiss = (id: number) => setToasts((c) => c.filter((x) => x.id !== id));
  // The session ran out while something was unsaved (see api.ts): ask to sign in elsewhere instead of navigating away.
  useEffect(() => onSessionExpired(() => setExpired(true)), []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((x) => (
          <div className={`toast${x.kind === "error" ? " toast-error" : ""}`} key={x.id} role={x.kind === "error" ? "alert" : undefined}>
            <span>{x.text}</span>
            {x.action && <button onClick={() => { x.action!.run(); dismiss(x.id); }}>{x.action.label}</button>}
            <button className="toast-x" aria-label={t("Dismiss")} title={t("Dismiss")} onClick={() => dismiss(x.id)}><X size={14} /></button>
          </div>
        ))}
      </div>
      {expired && <SessionExpired onRestored={() => { setExpired(false); push({ text: t("You're signed in again. Your draft will be saved") }); }} />}
    </ToastCtx.Provider>
  );
}

function SessionExpired({ onRestored }: { onRestored: () => void }) {
  const [busy, setBusy] = useState(false);
  const [still, setStill] = useState(false);
  return (
    <Modal title={t("Your session expired")} onClose={() => undefined}>
      <div role="alert">{t("Your session expired, but your unsaved message is still here. Sign in again in a new tab, then click Retry.")}</div>
      {still && <div className="error">{t("You're still signed out. Sign in in the other tab first.")}</div>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <a className="btn" href={loginUrl()} target="_blank" rel="noopener">{t("Sign in in a new tab")}</a>
        <button className="btn btn-primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await api("me"); onRestored(); } catch { setStill(true); } finally { setBusy(false); }
        }}>{t("Retry")}</button>
      </div>
    </Modal>
  );
}

/** Empty state with a small outlined 2D illustration above the message. */
export function EmptyState({ kind, text }: { kind: "inbox" | "reader" | "search"; text: string }) {
  const common = { fill: "none", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <div className="empty-state">
      <svg viewBox="0 0 160 120" aria-hidden="true">
        <ellipse className="ill-soft" cx="80" cy="104" rx="58" ry="8" />
        {kind === "inbox" && (
          <g {...common}>
            <path className="ill-soft" d="M32 62 L48 30 H112 L128 62 V92 a6 6 0 0 1 -6 6 H38 a6 6 0 0 1 -6 -6 Z" />
            <path className="ill-line" d="M32 62 L48 30 H112 L128 62 V92 a6 6 0 0 1 -6 6 H38 a6 6 0 0 1 -6 -6 Z" />
            <path className="ill-line" d="M32 62 H60 a4 4 0 0 1 4 4 a16 8 0 0 0 32 0 a4 4 0 0 1 4 -4 H128" />
            <path className="ill-muted" d="M62 44 H98 M68 52 H92" />
            <path className="ill-muted" d="M24 22 l4 4 M136 20 l-4 5 M80 10 v6" />
          </g>
        )}
        {kind === "reader" && (
          <g {...common}>
            <rect className="ill-soft" x="30" y="38" width="100" height="62" rx="7" />
            <rect className="ill-line" x="30" y="38" width="100" height="62" rx="7" />
            <path className="ill-line" d="M30 44 L80 76 L130 44" />
            <path className="ill-muted" d="M56 18 h48 a5 5 0 0 1 5 5 v14 M51 37 V23 a5 5 0 0 1 5 -5" />
            <path className="ill-muted" d="M62 26 H98" />
            <path className="ill-muted" d="M18 70 l5 -3 M142 66 l-5 -3" />
          </g>
        )}
        {kind === "search" && (
          <g {...common}>
            <circle className="ill-soft" cx="70" cy="56" r="28" />
            <circle className="ill-line" cx="70" cy="56" r="28" />
            <path className="ill-line" d="M90 76 L114 98" strokeWidth={5} />
            <path className="ill-muted" d="M58 50 H82 M58 60 H76" />
          </g>
        )}
      </svg>
      <div>{text}</div>
    </div>
  );
}

/** Placeholder rows that shimmer while a list loads (shaped like message rows). */
export function LoadingList({ rows = 8, rowHeight = 74 }: { rows?: number; rowHeight?: number }) {
  const tt = useT(); // may render on the server: English until hydrated
  return (
    <div className="skeleton-list" role="status" aria-live="polite" aria-label={tt("Loading messages")}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton-row" style={{ height: rowHeight, animationDelay: `${i * 60}ms` }}>
          <span className="sk sk-dot" />
          <span className="sk-lines">
            <span className="sk" style={{ width: `${38 + ((i * 17) % 30)}%` }} />
            {rowHeight > 50 && <span className="sk" style={{ width: `${62 + ((i * 23) % 30)}%` }} />}
          </span>
          <span className="sk sk-date" />
        </div>
      ))}
    </div>
  );
}

/** The logo's envelope in flight: for loads that fill a pane (opening Mail, a message, a settings page). */
export function LoadingMail({ text, compact = false }: { text?: string; compact?: boolean }) {
  const tt = useT(); // rendered on the server too (opening Mail): English until hydrated
  const label = text ?? tt("Loading…");
  return (
    <div className={`loading-mail${compact ? " compact" : ""}`} role="status" aria-live="polite">
      <svg viewBox="0 0 120 64" aria-hidden="true">
        <defs>
          <linearGradient id="lm-env" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stopColor="#0aa6ff" /><stop offset="1" stopColor="#0566f2" /></linearGradient>
        </defs>
        <g className="lm-lines" fill="#1fe6c4">
          <rect x="4" y="18" width="26" height="6" rx="3" />
          <rect x="0" y="29" width="32" height="6" rx="3" />
          <rect x="8" y="40" width="20" height="6" rx="3" />
        </g>
        <g className="lm-env">
          <rect x="38" y="10" width="72" height="46" rx="8" fill="url(#lm-env)" />
          <path d="M40 15 L74 37 L108 15" fill="none" stroke="#5cc4ff" strokeOpacity=".6" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round" />
        </g>
      </svg>
      {label && <div>{label}</div>}
    </div>
  );
}

/** A thin bar across the top of a pane while it refreshes, so what's shown stays visible. */
export function LoadingBar({ active }: { active: boolean }) {
  return <div className={`loading-bar${active ? " on" : ""}`} aria-hidden="true" />;
}
