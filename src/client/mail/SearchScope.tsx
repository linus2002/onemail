"use client";
/**
 * The search bar's scope ("Mail ▾": where a search looks) and what it suggests while typing.
 * Mail and Attachments search the mail list; the other scopes, and "Search across apps", show a results
 * panel built from each app's own list endpoints (so every result is one the person may already see).
 */
import { useEffect, useRef, useState } from "react";
import { Bookmark, CalendarDays, ListTodo, Mail, MessageSquareText, NotebookPen, Paperclip, ScanSearch, Users, X } from "lucide-react";
import { api } from "../api";
import { t as tr } from "../i18n";
import { fmt as fmtDate } from "../time";
import type { ListItem } from "./types";
import { errText } from "../apps/dialogs";

export type ScopeKey = "mail" | "streams" | "calendar" | "todo" | "notes" | "attachments" | "bookmarks" | "contacts" | "all";
export const SCOPES: { key: Exclude<ScopeKey, "all">; label: string; Icon: typeof Mail; letter: string }[] = [
  { key: "mail", label: "Mail", Icon: Mail, letter: "m" },
  { key: "streams", label: "Streams", Icon: MessageSquareText, letter: "s" },
  { key: "calendar", label: "Calendar", Icon: CalendarDays, letter: "c" },
  { key: "todo", label: "ToDo", Icon: ListTodo, letter: "t" },
  { key: "notes", label: "Notes", Icon: NotebookPen, letter: "n" },
  { key: "attachments", label: "Attachments", Icon: Paperclip, letter: "a" },
  { key: "bookmarks", label: "Bookmarks", Icon: Bookmark, letter: "b" },
  { key: "contacts", label: "Contacts", Icon: Users, letter: "i" },
];
export const scopeLabel = (s: ScopeKey) => (s === "all" ? tr("All apps") : tr(SCOPES.find((x) => x.key === s)!.label));
/** "/m", "/c" … typed into an empty search box: the scope it switches to. */
export const scopeFromSlash = (v: string): ScopeKey | null => { const m = /^\/([a-z])$/i.exec(v); return m ? SCOPES.find((s) => s.letter === m[1]!.toLowerCase())?.key ?? null : null; };

/**
 * The scope dropdown: each app with its "/ letter" shortcut, then Search across apps (Ctrl + /).
 * Keyboard: arrows / Home / End move between the choices, Enter picks, Esc closes (onClose returns focus), Tab leaves.
 * focusOnOpen: opened from the keyboard, so the current choice takes focus.
 */
export function ScopeMenu({ scope, onPick, onAdvanced, onClose, focusOnOpen = false }: { scope: ScopeKey; onPick: (s: ScopeKey) => void; onAdvanced: () => void; onClose?: () => void; focusOnOpen?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusOnOpen) (ref.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? ref.current?.querySelector<HTMLElement>("[role^='menuitem']"))?.focus();
  }, [focusOnOpen]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target === document.getElementById("rm-search")) return; // keys typed in the box belong to it
    const list = [...(ref.current?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];
    const i = list.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (i + 1) % list.length;
    else if (e.key === "ArrowUp") next = i <= 0 ? list.length - 1 : i - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose?.(); return; }
    else if (e.key === "Tab") { onClose?.(); return; }
    if (next === null || !list.length) return;
    e.preventDefault();
    e.stopPropagation(); // not the mail shortcuts
    list[next]!.focus();
  };
  return (
    <div ref={ref} className="search-pop scope-menu" role="menu" aria-label={tr("Search in")} onMouseDown={(e) => e.preventDefault()} onKeyDown={onKeyDown}>
      {SCOPES.map(({ key, label, Icon, letter }) => (
        <button key={key} type="button" role="menuitemradio" aria-checked={scope === key} tabIndex={-1} className={`sp-row${scope === key ? " on" : ""}`} onClick={() => onPick(key)}>
          <Icon size={17} strokeWidth={1.6} /><span className="sp-label">{tr(label)}</span><span className="kbd-pair" aria-hidden><kbd>/</kbd><kbd>{letter}</kbd></span>
        </button>
      ))}
      <hr />
      <button type="button" role="menuitemradio" aria-checked={scope === "all"} tabIndex={-1} className={`sp-row accent${scope === "all" ? " on" : ""}`} onClick={() => onPick("all")}>
        <ScanSearch size={17} strokeWidth={1.6} /><span className="sp-label">{tr("Search across apps")}</span><span className="kbd-pair" aria-hidden><kbd>Ctrl</kbd><kbd>/</kbd></span>
      </button>
      {scope === "mail" && <button type="button" role="menuitem" tabIndex={-1} className="sp-row sp-advanced" onClick={onAdvanced}><span className="sp-label">{tr("Advanced search")}</span></button>}
    </div>
  );
}

// ---------------------------------------------------------------- suggestions while typing (mail)
export type Suggestion = { prefix: string; value: string; query: string };
const quote = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, "")}"` : s);

/** Ways to search for what was typed: words first, then people (the typed text, or the address of a matching contact). */
export function mailSuggestions(text: string, address: string | null): Suggestion[] {
  const v = text.trim();
  if (!v || /^-?[a-z]+:/i.test(v) || v.startsWith("/")) return []; // already an operator search, or a scope shortcut
  const q = quote(v), who = address ?? v, w = quote(who);
  return [
    { prefix: tr("contains:"), value: v, query: q },
    { prefix: tr("subject:"), value: v, query: `subject:${q}` },
    { prefix: tr("attachment name:"), value: v, query: `filename:${q}` },
    { prefix: tr("attachment content:"), value: v, query: `attachment:${q}` },
    { prefix: tr("subject does not contain:"), value: v, query: `-subject:${q}` },
    { prefix: tr("email does not contain:"), value: v, query: `-${q}` },
    { prefix: tr("from:"), value: who, query: `from:${w}` },
    { prefix: tr("to:"), value: who, query: `to:${w}` },
    { prefix: tr("cc:"), value: who, query: `cc:${w}` },
    { prefix: tr("bcc:"), value: who, query: `bcc:${w}` },
    { prefix: tr("from does not contain:"), value: who, query: `-from:${w}` },
  ];
}

/** The address of the best matching contact for what was typed (so "from:" can use it), after a short pause. */
export function useContactAddress(text: string): string | null {
  const [found, setFound] = useState<{ q: string; address: string | null }>({ q: "", address: null });
  const v = text.trim();
  useEffect(() => {
    if (v.length < 2 || v.includes(":") || v.startsWith("/")) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api<{ email?: string; address?: string }[]>(`contacts/suggest?q=${encodeURIComponent(v)}`).then(
        (r) => { if (!cancelled) setFound({ q: v, address: r[0]?.email ?? r[0]?.address ?? null }); },
        () => undefined);
    }, 180);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [v]);
  return found.q === v ? found.address : null;
}

// ---------------------------------------------------------------- results in other apps
type Hit = { id: string; title: string; detail: string; when?: string; open: () => void };
type Section = { key: Exclude<ScopeKey, "all">; hits: Hit[] | null; error?: string };

export interface ResultActions {
  mailboxId: string;
  openMail: (messageId: string) => void;
  /** itemId: the contact, note or task the hit is about, to open it in its app. */
  openApp: (app: "calendar" | "todo" | "notes" | "contacts" | "bookmarks" | "streams", itemId?: string) => void;
  openEvent: (eventId: string) => void;
  openStream: (groupId: string) => void;
}

const has = (q: string, ...fields: (string | null | undefined)[]) => fields.some((f) => f?.toLowerCase().includes(q));
const MAX = 8;

async function searchIn(key: Exclude<ScopeKey, "all">, q: string, a: ResultActions): Promise<Hit[]> {
  const lq = q.toLowerCase(), enc = encodeURIComponent(q);
  switch (key) {
    case "mail": {
      const r = await api<{ items: ListItem[] }>(`mailboxes/${a.mailboxId}/messages?view=all&q=${enc}&conversation=false&limit=${MAX}`);
      return r.items.map((m) => ({ id: m.id, title: m.subject || tr("(no subject)"), detail: `${m.fromName || m.fromAddress || ""} · ${m.snippet}`, when: m.receivedAt, open: () => a.openMail(m.id) }));
    }
    case "attachments": {
      const r = await api<{ id: string; filename: string; messageId: string; subject: string; fromAddress: string | null; createdAt: string }[]>(`mailboxes/${a.mailboxId}/attachments?q=${enc}`);
      return r.slice(0, MAX).map((x) => ({ id: x.id, title: x.filename, detail: `${x.subject} · ${x.fromAddress ?? ""}`, when: x.createdAt, open: () => a.openMail(x.messageId) }));
    }
    case "contacts": {
      const r = await api<{ id: string; displayName: string; firstName: string; lastName: string; emails: string[]; company: string | null }[]>(`contacts?q=${enc}`);
      return r.slice(0, MAX).map((c) => ({ id: c.id, title: c.displayName || `${c.firstName} ${c.lastName}`.trim() || c.emails[0] || "", detail: [c.emails[0], c.company].filter(Boolean).join(" · "), open: () => a.openApp("contacts", c.id) }));
    }
    case "notes": {
      const r = await api<{ id: string; title: string; text: string; updatedAt: string }[]>(`notes?q=${enc}`);
      return r.slice(0, MAX).map((n) => ({ id: n.id, title: n.title || tr("Untitled note"), detail: n.text.slice(0, 140), when: n.updatedAt, open: () => a.openApp("notes", n.id) }));
    }
    case "bookmarks": {
      const r = await api<{ id: string; url: string; title: string; description: string }[]>(`bookmarks?q=${enc}`);
      return r.slice(0, MAX).map((b) => ({ id: b.id, title: b.title || b.url, detail: b.url, open: () => window.open(b.url, "_blank", "noopener") }));
    }
    case "todo": {
      const r = await api<{ id: string; title: string; notes: string; list: string; status: string; dueAt: string | null }[]>(`tasks?q=${enc}`);
      return r.slice(0, MAX).map((x) => ({ id: x.id, title: x.title, detail: [x.list, x.status === "completed" ? tr("Completed") : ""].filter(Boolean).join(" · "), when: x.dueAt ?? undefined, open: () => a.openApp("todo", x.id) }));
    }
    case "calendar": {
      const from = new Date(Date.now() - 180 * 86_400_000), to = new Date(Date.now() + 365 * 86_400_000);
      const r = await api<{ id: string; title: string; description: string; location: string; startsAt: string }[]>(`calendar/events?from=${from.toISOString()}&to=${to.toISOString()}&q=${enc}`);
      const seen = new Set<string>();
      return r.filter((e) => !seen.has(e.id) && seen.add(e.id)).slice(0, MAX)
        .map((e) => ({ id: e.id, title: e.title || tr("(no title)"), detail: e.location, when: e.startsAt, open: () => a.openEvent(e.id) }));
    }
    case "streams": {
      const r = await api<{ posts: { id: string; groupId: string; groupName: string; text: string; authorName: string | null; createdAt: string }[] }>("streams/feed");
      return r.posts.filter((p) => has(lq, p.text, p.groupName, p.authorName)).slice(0, MAX)
        .map((p) => ({ id: p.id, title: p.text.slice(0, 90) || p.groupName, detail: `${p.groupName}${p.authorName ? ` · ${p.authorName}` : ""}`, when: p.createdAt, open: () => a.openStream(p.groupId) }));
    }
  }
}

/** Results for one scope, or for every app ("all"). */
export function SearchResults({ scope, query, actions, onClose }: { scope: ScopeKey; query: string; actions: ResultActions; onClose: () => void }) {
  const keys = scope === "all" ? SCOPES.map((s) => s.key) : [scope as Exclude<ScopeKey, "all">];
  const [sections, setSections] = useState<Section[]>(() => keys.map((key) => ({ key, hits: null })));
  const keyList = keys.join(",");
  useEffect(() => {
    let cancelled = false;
    const list = keyList.split(",") as Exclude<ScopeKey, "all">[];
    setSections(list.map((key) => ({ key, hits: null })));
    for (const key of list) {
      searchIn(key, query, actions).then(
        (hits) => { if (!cancelled) setSections((cur) => cur.map((s) => (s.key === key ? { key, hits } : s))); },
        (e: unknown) => {
          // An app turned off by the administrator (mail/managed-settings.ts) simply has no results.
          const off = e instanceof Error && e.message === "This app is turned off for your account by your administrator";
          if (!cancelled) setSections((cur) => cur.map((s) => (s.key === key ? { key, hits: [], error: off ? undefined : errText(e) } : s)));
        });
    }
    return () => { cancelled = true; };
    // actions are fresh closures each render; the search depends only on what and where.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyList, query]);
  const loading = sections.some((s) => s.hits === null);
  const total = sections.reduce((n, s) => n + (s.hits?.length ?? 0), 0);
  const shown = scope === "all" ? sections.filter((s) => s.hits === null || s.hits.length > 0 || s.error) : sections;
  return (
    <div className="search-results" role="region" aria-label={tr("Search results")}>
      <div className="sr-head">
        <div><strong>{tr("Results for “{query}”", { query })}</strong><span className="muted"> · {scopeLabel(scope)}</span></div>
        <button type="button" className="tb" onClick={onClose} title={tr("Close")} aria-label={tr("Close")}><X size={17} strokeWidth={1.6} /></button>
      </div>
      <div className="sr-body">
        {shown.map((s) => {
          const meta = SCOPES.find((x) => x.key === s.key)!;
          return (
            <section key={s.key} className="sr-section">
              <h3><meta.Icon size={15} strokeWidth={1.7} />{tr(meta.label)}{s.hits && s.hits.length > 0 && <span className="muted">{s.hits.length >= MAX ? `${MAX}+` : s.hits.length}</span>}</h3>
              {s.hits === null ? <div className="sr-empty muted">{tr("Searching…")}</div>
                : s.error ? <div className="sr-empty error">{s.error}</div>
                : s.hits.length === 0 ? <div className="sr-empty muted">{tr("No results")}</div>
                : s.hits.map((h) => (
                  <button key={h.id} type="button" className="sr-hit" onClick={h.open}>
                    <span className="sr-title">{h.title}</span>
                    {h.when && <span className="sr-when muted">{fmtDate(h.when)}</span>}
                    {h.detail && <span className="sr-detail muted">{h.detail}</span>}
                  </button>
                ))}
            </section>
          );
        })}
        {!loading && total === 0 && scope === "all" && <div className="sr-empty muted" style={{ padding: 24 }}>{tr("Nothing matches “{query}” in any app.", { query })}</div>}
      </div>
    </div>
  );
}
