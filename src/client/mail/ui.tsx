"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

// ---------------------------------------------------------------- context menu / dropdown
export interface MenuItem { label: string; onClick?: () => void; danger?: boolean; divider?: boolean; disabled?: boolean }

export function Menu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useEffect(() => {
    const el = ref.current;
    if (el) setPos({ x: Math.min(x, window.innerWidth - el.offsetWidth - 8), y: Math.min(y, window.innerHeight - el.offsetHeight - 8) });
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("keydown", close); };
  }, [x, y, onClose]);
  return (
    <div ref={ref} className="menu" role="menu" style={{ left: pos.x, top: pos.y }}>
      {items.map((it, i) => it.divider ? <hr key={i} /> : (
        <button key={i} role="menuitem" disabled={it.disabled} className={it.danger ? "btn-danger" : undefined} onClick={() => { onClose(); it.onClick?.(); }}>{it.label}</button>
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
export function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Simple prompt dialog returning the entered text. */
export function PromptModal({ title, label, initial = "", confirm = "Save", onSubmit, onClose }: { title: string; label: string; initial?: string; confirm?: string; onSubmit: (v: string) => Promise<void> | void; onClose: () => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={title} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault();
        try { await onSubmit(value); onClose(); } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
      }}>
        <label className="muted">{label}<input className="input" autoFocus value={value} onChange={(e) => setValue(e.target.value)} /></label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" type="submit">{confirm}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- toasts (with undo)
interface Toast { id: number; text: string; action?: { label: string; run: () => void }; ttl: number }
const ToastCtx = createContext<(t: Omit<Toast, "id" | "ttl"> & { ttl?: number }) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((t: Omit<Toast, "id" | "ttl"> & { ttl?: number }) => {
    const id = Date.now() + Math.random();
    const ttl = t.ttl ?? 6000;
    setToasts((cur) => [...cur.slice(-3), { ...t, id, ttl }]);
    setTimeout(() => setToasts((cur) => cur.filter((x) => x.id !== id)), ttl);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div className="toast" key={t.id}>
            <span>{t.text}</span>
            {t.action && <button onClick={() => { t.action!.run(); setToasts((c) => c.filter((x) => x.id !== t.id)); }}>{t.action.label}</button>}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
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
  return (
    <div className="skeleton-list" role="status" aria-live="polite" aria-label="Loading messages">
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
export function LoadingMail({ text = "Loading…", compact = false }: { text?: string; compact?: boolean }) {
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
      {text && <div>{text}</div>}
    </div>
  );
}

/** A thin bar across the top of a pane while it refreshes, so what's shown stays visible. */
export function LoadingBar({ active }: { active: boolean }) {
  return <div className={`loading-bar${active ? " on" : ""}`} aria-hidden="true" />;
}
