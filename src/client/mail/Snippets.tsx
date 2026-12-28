"use client";
/**
 * Text snippets (server: mail/snippets.ts): reusable text put into a message from the composer's Snippets button or
 * by typing "#" and a snippet's name. Settings → Snippets manages one's own; administrators who may change mail
 * policies also manage the organization's shared ones there.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bold, Italic, List, Pencil, Trash2, Underline } from "lucide-react";
import { api, ApiError } from "../api";
import { askConfirm, errText } from "../apps/dialogs";
import { t } from "../i18n";
import { useToast } from "./ui";

export type Snippet = { id: string; name: string; html: string; text: string; shared: boolean; updatedAt: string };

let cache: Promise<Snippet[]> | null = null;
/** The person's snippets and the shared ones (asked once, again after a change in Settings). */
export function loadSnippets(fresh = false): Promise<Snippet[]> {
  if (fresh || !cache) cache = api<Snippet[]>("snippets").catch((e: unknown) => { cache = null; throw e; });
  return cache;
}
const forget = () => { cache = null; };

/** Snippets whose name starts with (then contains) what was typed after "#", at most 8. */
export function matchSnippets(list: Snippet[], query: string): Snippet[] {
  const q = query.toLowerCase();
  const starts = list.filter((s) => s.name.toLowerCase().startsWith(q));
  const has = list.filter((s) => !starts.includes(s) && s.name.toLowerCase().includes(q));
  return [...starts, ...has].slice(0, 8);
}

/** A line of a snippet's text for lists. */
export const snippetPreview = (s: Snippet) => s.text.replace(/\s+/g, " ").slice(0, 90);

/** The composer's Snippets menu: the snippets by name; choosing one puts it in at the caret. */
export function SnippetMenu({ onPick, onClose }: { onPick: (s: Snippet) => void; onClose: () => void }) {
  const [list, setList] = useState<Snippet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { loadSnippets().then(setList, (e: unknown) => setError(errText(e))); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } };
    const down = (e: MouseEvent) => { if (!box.current?.parentElement?.contains(e.target as Node)) onClose(); };
    window.addEventListener("keydown", key);
    window.addEventListener("mousedown", down);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("mousedown", down); };
  }, [onClose]);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]!.focus();
  };
  return (
    <div ref={box} className="menu" role="menu" aria-label={t("Snippets")} onKeyDown={keys}
      style={{ position: "absolute", bottom: "100%", left: 0, zIndex: 20, minWidth: 260, maxWidth: "min(360px, 90vw)", maxHeight: 320, overflowY: "auto" }}>
      {error ? <div className="muted" role="alert" style={{ padding: "8px 12px", fontSize: 12.5 }}>{error}</div>
        : list === null ? <div className="muted" style={{ padding: "8px 12px", fontSize: 12.5 }}>{t("Loading…")}</div>
        : list.length === 0 ? <div className="muted" style={{ padding: "8px 12px", fontSize: 12.5 }}>{t("No snippets yet. Add them in Settings → Snippets.")}</div>
        : list.map((s, i) => (
          <button key={s.id} role="menuitem" autoFocus={i === 0} style={{ display: "block" }} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(s)}>
            <div>#{s.name}{s.shared && <span className="muted"> · {t("shared")}</span>}</div>
            <div className="muted" style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }}>{snippetPreview(s)}</div>
          </button>
        ))}
    </div>
  );
}

/** A small rich-text box for a snippet's text. */
function SnippetEditor({ initial, onChange, label }: { initial: string; onChange: (html: string) => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // The text it opens with; after that the box keeps its own (re-setting it would move the caret).
  const first = useRef(initial);
  useEffect(() => { if (ref.current) ref.current.innerHTML = first.current; }, []);
  const exec = (cmd: string) => { ref.current?.focus(); document.execCommand(cmd); onChange(ref.current?.innerHTML ?? ""); };
  return (
    <div className="snippet-editor" style={{ border: "1px solid var(--border)", borderRadius: 6 }}>
      <div className="fmtbar" role="toolbar" aria-label={t("Formatting")}>
        <button type="button" title={t("Bold (Ctrl+B)")} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("bold")}><Bold size={16} strokeWidth={1.6} /></button>
        <button type="button" title={t("Italic (Ctrl+I)")} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("italic")}><Italic size={16} strokeWidth={1.6} /></button>
        <button type="button" title={t("Underline (Ctrl+U)")} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("underline")}><Underline size={16} strokeWidth={1.6} /></button>
        <button type="button" title={t("Bulleted list")} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("insertUnorderedList")}><List size={16} strokeWidth={1.6} /></button>
      </div>
      <div ref={ref} className="editor" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={label} dir="auto"
        style={{ minHeight: 120, padding: "8px 10px" }} onInput={(e) => onChange((e.target as HTMLDivElement).innerHTML)} />
    </div>
  );
}

type Draft = { id?: string; name: string; html: string };

/** One list of snippets with add, edit and delete: the person's own (`snippets`) or the organization's (`org-snippets`). */
function SnippetList({ base, items, onChanged, empty }: { base: "snippets" | "org-snippets"; items: Snippet[]; onChanged: () => void; empty: string }) {
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await api(draft.id ? `${base}/${draft.id}` : base, { method: draft.id ? "PATCH" : "POST", body: { name: draft.name.trim().replace(/^#/, ""), html: draft.html } });
      setDraft(null);
      forget();
      onChanged();
      toast({ text: t("Snippet saved") });
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : t("Couldn't save the snippet"), kind: "error" }); }
    finally { setSaving(false); }
  };
  const remove = async (s: Snippet) => {
    if (!(await askConfirm(t("Delete the snippet #{name}?", { name: s.name }), { ok: "Delete", danger: true }))) return;
    try { await api(`${base}/${s.id}`, { method: "DELETE" }); forget(); onChanged(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <>
      {items.length === 0 && !draft && <p className="muted">{empty}</p>}
      {items.length > 0 && (
        <ul className="snippet-list" style={{ listStyle: "none", padding: 0, margin: "0 0 10px", display: "grid", gap: 6 }}>
          {items.map((s) => (
            <li key={s.id} className="row" style={{ gap: 8, alignItems: "flex-start", borderBottom: "1px solid var(--border)", paddingBottom: 6 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong>#{s.name}</strong>
                <div className="muted" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{snippetPreview(s)}</div>
              </div>
              <button type="button" className="icon-btn" title={t("Edit #{name}", { name: s.name })} aria-label={t("Edit #{name}", { name: s.name })} onClick={() => setDraft({ id: s.id, name: s.name, html: s.html })}><Pencil size={15} /></button>
              <button type="button" className="icon-btn" title={t("Delete #{name}", { name: s.name })} aria-label={t("Delete #{name}", { name: s.name })} onClick={() => void remove(s)}><Trash2 size={15} /></button>
            </li>
          ))}
        </ul>
      )}
      {draft ? (
        <div style={{ display: "grid", gap: 8, maxWidth: 640 }}>
          <label style={{ display: "grid", gap: 4 }}>
            <span>{t("Name (typed after # in a message)")}</span>
            <input className="input" value={draft.name} maxLength={41} autoFocus onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder={t("for example thanks")} />
          </label>
          <SnippetEditor key={draft.id ?? "new"} initial={draft.html} label={t("Snippet text")} onChange={(html) => setDraft((d) => (d ? { ...d, html } : d))} />
          <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="btn" onClick={() => setDraft(null)} disabled={saving}>{t("Cancel")}</button>
            <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || !draft.name.trim()}>{saving ? t("Saving…") : t("Save")}</button>
          </div>
        </div>
      ) : <button type="button" className="btn" onClick={() => setDraft({ name: "", html: "" })}>{t("New snippet")}</button>}
    </>
  );
}

/** Settings → Snippets. */
export function SnippetSettings() {
  const [mine, setMine] = useState<Snippet[] | null>(null);
  const [shared, setShared] = useState<Snippet[] | null>(null);
  /** The organization's shared snippets, when this person may manage them (else null). */
  const [orgList, setOrgList] = useState<Snippet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    loadSnippets(true).then((l) => { setMine(l.filter((s) => !s.shared)); setShared(l.filter((s) => s.shared)); setError(null); }, (e: unknown) => setError(errText(e)));
    api<Snippet[]>("org-snippets").then(setOrgList, () => setOrgList(null));
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <section className="snippet-settings">
      <h2>{t("Snippets")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{t("Text you use often. In a message, type # and the snippet's name, or use Snippets at the bottom of the composer.")}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {mine === null && !error ? <p className="muted">{t("Loading…")}</p> : mine && <SnippetList base="snippets" items={mine} onChanged={load} empty={t("No snippets yet.")} />}
      {orgList ? (
        <>
          <h3 style={{ marginTop: 24 }}>{t("Shared with your organization")}</h3>
          <p className="muted" style={{ marginTop: 0 }}>{t("Everyone in your organization can use these. As an administrator you can change them.")}</p>
          <SnippetList base="org-snippets" items={orgList} onChanged={load} empty={t("No shared snippets yet.")} />
        </>
      ) : shared && shared.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("Shared with your organization")}</h3>
          <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: 6 }}>
            {shared.map((s) => <li key={s.id}><strong>#{s.name}</strong> <span className="muted">{snippetPreview(s)}</span></li>)}
          </ul>
        </>
      )}
    </section>
  );
}
