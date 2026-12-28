"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bookmark, BookmarkPlus, Download, ExternalLink, FolderPlus, Globe, Pencil, Search, Share2, Star, Trash2, Upload, Users, X } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, pressable } from "../mail/ui";
import { askConfirm, askPrompt, errText } from "./dialogs";
import { useEmptyNames } from "./emptyNames";
import { fetchPages } from "./paging";
import { num } from "../time";
import { t as tr } from "../i18n";

interface Bm { id: string; url: string; title: string; description: string; collection: string; tags: string[]; favorite: boolean; createdAt: string }
type Filter = { kind: "all" } | { kind: "favorite" } | { kind: "collection"; name: string } | { kind: "shared"; id: string };
interface SharedCollection { id: string; collection: string; canEdit: boolean; ownerName: string; ownerEmail: string }
const I = { size: 18, strokeWidth: 1.6 } as const;
/** Bookmarks per page from the server (apps/routes.ts). */
const BOOKMARKS_PAGE = 2000;
/** The default collection is named "Unsorted" on the server; show it in the interface language. */
const collName = (c: string) => (c === "Unsorted" ? tr("Unsorted") : c);

export function BookmarksApp() {
  const toast = useToast();
  const [all, setAll] = useState<Bm[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [q, setQ] = useState("");
  const [edit, setEditRaw] = useState<Partial<Bm> | null>(null);
  // The editor's values when it opened: a stray click outside it (or Esc) asks before dropping what was typed.
  const [editStart, setEditStart] = useState("");
  const openEditor = (b: Partial<Bm> | null) => { setEditRaw(b); setEditStart(b ? JSON.stringify(b) : ""); };
  const setEdit = (b: Partial<Bm>) => setEditRaw(b);
  const editDirty = edit !== null && JSON.stringify(edit) !== editStart;
  const [extra, setExtra] = useEmptyNames("bookmark-collections");
  const [saving, setSaving] = useState(false);
  const [sharedList, setSharedList] = useState<SharedCollection[]>([]);
  const [sharedItems, setSharedItems] = useState<Bm[]>([]);
  const [mine, setMine] = useState<string[]>([]);
  const [sharing, setSharing] = useState<string | null>(null);
  const share = filter.kind === "shared" ? sharedList.find((x) => x.id === filter.id) ?? null : null;
  const loadShared = useCallback(async () => {
    const [list, my] = await Promise.all([api<SharedCollection[]>("bookmarks/shared"), api<string[]>("bookmarks/my-shared-collections")]);
    setSharedList(list); setMine(my);
  }, []);
  // Only the latest load may fill the list: a slow answer for another collection or search is dropped.
  const version = useRef(0);
  /** More bookmarks than the app reads at once: only the first ones are listed. */
  const [truncated, setTruncated] = useState(false);
  const load = useCallback(async () => {
    const v = ++version.current;
    try {
      if (filter.kind === "shared") {
        const items = await api<Bm[]>(`bookmarks/shared/${filter.id}`);
        if (v !== version.current) return;
        const needle = q.trim().toLowerCase();
        setSharedItems(needle ? items.filter((b) => `${b.title} ${b.url} ${b.description} ${b.tags.join(" ")}`.toLowerCase().includes(needle)) : items);
      } else {
        // A page at a time (2,000 per page), up to 20,000.
        const r = await fetchPages<Bm>(`bookmarks${q ? `?q=${encodeURIComponent(q)}` : ""}`, BOOKMARKS_PAGE, 10);
        if (v === version.current) { setAll(r.items); setTruncated(r.truncated); }
      }
    } catch (e) { if (v === version.current) toast({ text: errText(e), kind: "error" }); }
  }, [q, toast, filter]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { void loadShared().catch((e: Error) => toast({ text: e.message, kind: "error" })); }, [loadShared, toast]);
  // A remembered empty collection that now holds bookmarks (or a sub-collection with some) is on the server now.
  useEffect(() => { if (!q && all.length) setExtra((x) => x.filter((c) => !all.some((b) => b.collection === c || b.collection.startsWith(`${c}/`)))); }, [all, q, setExtra]);

  // Collections are paths ("Work/Clients"); every parent shows in the tree too.
  const withParents = (c: string) => c.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const collections = [...new Set(["Unsorted", ...all.flatMap((b) => withParents(b.collection)), ...extra.flatMap(withParents)])].sort((a, b) => a.localeCompare(b));
  const inside = (b: Bm, c: string) => b.collection === c || b.collection.startsWith(`${c}/`);
  const shown = filter.kind === "shared" ? sharedItems : all.filter((b) => filter.kind === "all" || (filter.kind === "favorite" ? b.favorite : inside(b, filter.name)));
  const canChange = filter.kind !== "shared" || Boolean(share?.canEdit);
  const bmUrl = (id?: string) => (filter.kind === "shared" ? `bookmarks/shared/${filter.id}${id ? `/${id}` : ""}` : id ? `bookmarks/${id}` : "bookmarks");
  const fileRef = useRef<HTMLInputElement>(null);
  const importFile = async (f: File) => {
    try {
      const r = await api<{ imported: number; skipped: number }>("bookmarks/import", { body: { html: await f.text() } });
      toast({ text: r.skipped ? tr("Imported {n} bookmarks ({skipped} already here or skipped)", { n: r.imported, skipped: r.skipped }) : tr(r.imported === 1 ? "Imported {n} bookmark" : "Imported {n} bookmarks", { n: r.imported }) });
      await load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const renameCollection = async (from: string) => {
    const to = (await askPrompt(tr("Rename or move \"{name}\" (use / for nesting, e.g. Work/Clients)", { name: from }), from))?.trim();
    if (!to || to === from) return;
    try { if (all.some((b) => b.collection === from || b.collection.startsWith(`${from}/`))) await api("bookmarks/collections/rename", { body: { from, to } }); setExtra((x) => x.map((c) => (c === from || c.startsWith(`${from}/`) ? to + c.slice(from.length) : c))); setFilter({ kind: "collection", name: to }); await load(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const nav = (f: Filter, label: string, n: number) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => { if (JSON.stringify(f) !== JSON.stringify(filter)) setSharedItems([]); setFilter(f); }}><span>{label}</span>{n > 0 && <span className="count">{n}</span>}</button>
  );
  const save = async () => {
    if (!edit || saving) return;
    const body = { url: edit.url ?? "", title: edit.title ?? "", description: edit.description ?? "", collection: edit.collection || "Unsorted", tags: edit.tags ?? [], favorite: Boolean(edit.favorite) };
    setSaving(true);
    try {
      await api(bmUrl(edit.id), { method: edit.id ? "PUT" : "POST", body });
      openEditor(null);
      await load();
      toast({ text: tr("Bookmark saved") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSaving(false); }
  };
  const host = (u: string) => { try { return new URL(u).hostname; } catch { return u; } };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" disabled={!canChange} onClick={() => openEditor({ collection: filter.kind === "collection" ? filter.name : share ? share.collection : "Unsorted", tags: [] })}><BookmarkPlus size={17} strokeWidth={1.6} />{tr("New Bookmark")}</button>
        <div className="section-title">{tr("Bookmarks")}</div>
        {nav({ kind: "all" }, tr("All bookmarks"), all.length)}
        {nav({ kind: "favorite" }, tr("Favourites"), all.filter((b) => b.favorite).length)}
        <div className="section-title">{tr("Collections")}<button className="icon-btn sm" title={filter.kind === "collection" ? tr("New collection inside {name}", { name: collName(filter.name) }) : tr("New collection")} onClick={async () => {
          const parent = filter.kind === "collection" && filter.name !== "Unsorted" ? `${filter.name}/` : "";
          const n = (await askPrompt(parent ? tr("New collection inside \"{name}\"", { name: parent.slice(0, -1) }) : tr("Collection name")))?.trim().replace(/\//g, "-").slice(0, 60);
          if (n) { setExtra((x) => [...x, parent + n]); setFilter({ kind: "collection", name: parent + n }); }
        }}><FolderPlus size={16} strokeWidth={1.6} /></button></div>
        {collections.map((c) => {
          const depth = c.split("/").length - 1;
          const label = collName(c.split("/").pop()!);
          const active = filter.kind === "collection" && filter.name === c;
          return (
            <div key={c} className="row" style={{ gap: 0 }}>
              <button className={`navitem${active ? " active" : ""}`} style={{ paddingLeft: 22 + depth * 14, flex: 1, minWidth: 0 }} title={c} onClick={() => setFilter({ kind: "collection", name: c })}
                onDoubleClick={() => { if (c !== "Unsorted") void renameCollection(c); }}>
                <span className="ellipsis">{label}{mine.includes(c) && <Users size={12} strokeWidth={1.8} style={{ marginLeft: 5, verticalAlign: -1 }} aria-label={tr("shared")} />}</span>{all.filter((b) => inside(b, c)).length > 0 && <span className="count">{all.filter((b) => inside(b, c)).length}</span>}
              </button>
              {extra.includes(c) && !all.some((b) => inside(b, c)) && <button className="icon-btn sm" title={tr("Remove empty collection \"{name}\"", { name: c })} aria-label={tr("Remove empty collection {name}", { name: c })} onClick={() => { setExtra((x) => x.filter((y) => y !== c && !y.startsWith(`${c}/`))); if (active) setFilter({ kind: "all" }); }}><X size={14} strokeWidth={1.6} /></button>}
            </div>
          );
        })}
        {sharedList.length > 0 && <div className="section-title">{tr("Shared with me")}</div>}
        {sharedList.map((x) => (
          <button key={x.id} className={`navitem${filter.kind === "shared" && filter.id === x.id ? " active" : ""}`} title={`${x.ownerName} <${x.ownerEmail}> · ${x.canEdit ? tr("can edit") : tr("can view")}`} onClick={() => { if (!(filter.kind === "shared" && filter.id === x.id)) setSharedItems([]); setFilter({ kind: "shared", id: x.id }); }}>
            <span className="ellipsis">{x.ownerName}: {x.collection.split("/").pop()}</span>
          </button>
        ))}
        <div className="section-title">{tr("Tools")}</div>
        <button className="navitem" onClick={() => fileRef.current?.click()}><Upload {...I} />{tr("Import from a browser")}</button>
        <button className="navitem" onClick={() => { window.location.href = "/api/bookmarks/export"; }}><Download {...I} />{tr("Export (bookmarks.html)")}</button>
        <input ref={fileRef} type="file" accept=".html,.htm,text/html" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <h2>{filter.kind === "all" ? tr("All bookmarks") : filter.kind === "favorite" ? tr("Favourites") : filter.kind === "shared" ? `${share?.ownerName ?? ""}: ${(share?.collection ?? "").split("/").join(" › ")}` : collName(filter.name).split("/").join(" › ")}</h2>
          {filter.kind === "collection" && filter.name !== "Unsorted" && <button className="btn btn-ghost" onClick={() => void renameCollection(filter.name)}><Pencil {...I} />{tr("Rename or move")}</button>}
          {filter.kind === "collection" && <button className="btn btn-ghost" onClick={() => setSharing(filter.name)}><Share2 {...I} />{tr("Share")}</button>}
          {share && <span className="muted" style={{ fontSize: 12 }}>{share.canEdit ? tr("You can add and change bookmarks here") : tr("View only")}</span>}
          {share && <button className="btn btn-ghost" onClick={async () => { if (!await askConfirm(tr("Remove \"{name}\" from your list? {owner} can share it again.", { name: share.collection, owner: share.ownerName }), { ok: "Remove", danger: true })) return; try { await api(`bookmarks/collection-shares/${share.id}`, { method: "DELETE" }); setFilter({ kind: "all" }); await loadShared(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}><X {...I} />{tr("Remove from my list")}</button>}
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder={tr("Search bookmarks")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        <div className="app-body">
          <div className="card-grid">
            {shown.map((b) => (
              <div key={b.id} className="card" {...pressable(() => window.open(b.url, "_blank", "noopener,noreferrer"))}>
                <div className="row"><Globe size={16} strokeWidth={1.6} className="muted" /><span className="muted ellipsis" style={{ fontSize: 11 }}>{host(b.url)}</span></div>
                <h4 className="ellipsis">{b.title}</h4>
                {b.description && <p>{b.description}</p>}
                <div>{b.tags.map((t) => <span key={t} className="tag-pill">{t}</span>)}</div>
                <div className="row" style={{ marginTop: "auto" }} onClick={(e) => e.stopPropagation()}>
                  <span className="muted" style={{ fontSize: 10.5, flex: 1 }}>{collName(b.collection)}</span>
                  {filter.kind !== "shared" && <button className="icon-btn sm" title={b.favorite ? tr("Remove from favourites") : tr("Add to favourites")} onClick={async () => { try { await api(`bookmarks/${b.id}`, { method: "PUT", body: { ...b, favorite: !b.favorite } }); await load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}>
                    <Star size={17} strokeWidth={1.6} fill={b.favorite ? "#f5b400" : "none"} color={b.favorite ? "#f5b400" : "currentColor"} />
                  </button>}
                  <button className="icon-btn sm" title={tr("Open")} onClick={() => window.open(b.url, "_blank", "noopener,noreferrer")}><ExternalLink {...I} /></button>
                  {canChange && <button className="icon-btn sm" title={tr("Edit")} onClick={() => openEditor(b)}><Pencil {...I} /></button>}
                  {canChange && <button className="icon-btn sm" title={tr("Delete")} onClick={async () => { if (await askConfirm(tr("Delete \"{name}\"?", { name: b.title }), { ok: "Delete", danger: true })) { try { await api(bmUrl(b.id), { method: "DELETE" }); await load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } } }}><Trash2 {...I} /></button>}
                </div>
              </div>
            ))}
          </div>
          {truncated && filter.kind !== "shared" && shown.length > 0 && <div className="muted" style={{ padding: 10, fontSize: 12 }}>{tr("Showing the first {n} bookmarks. Search to find the others.", { n: num(BOOKMARKS_PAGE * 10) })}</div>}
          {shown.length === 0 && <div className="empty"><Bookmark size={34} strokeWidth={1.4} /><div>{q ? tr("No bookmarks match your search.") : tr("No bookmarks here yet.")}</div></div>}
        </div>
      </div>
      {edit && (
        <Modal title={edit.id ? tr("Edit bookmark") : tr("New bookmark")} onClose={() => openEditor(null)} dirty={editDirty}>
          <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label className="muted">{tr("Link")}<input className="input" type="url" required placeholder="https://" value={edit.url ?? ""} onChange={(e) => setEdit({ ...edit, url: e.target.value })} autoFocus /></label>
            <label className="muted">{tr("Title")}<input className="input" placeholder={tr("Defaults to the site name")} value={edit.title ?? ""} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></label>
            <label className="muted">{tr("Description")}<textarea className="input" rows={3} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
            <label className="muted">{tr("Collection")}
              <input className="input" list="bm-collections" value={edit.collection ?? ""} onChange={(e) => setEdit({ ...edit, collection: e.target.value })} />
              <datalist id="bm-collections">{collections.map((c) => <option key={c} value={c} />)}</datalist>
            </label>
            <label className="muted">{tr("Tags (comma separated)")}<input className="input" value={(edit.tags ?? []).join(", ")} onChange={(e) => setEdit({ ...edit, tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })} /></label>
            {filter.kind !== "shared" && <label className="row muted"><input type="checkbox" className="check" checked={Boolean(edit.favorite)} onChange={(e) => setEdit({ ...edit, favorite: e.target.checked })} /> {tr("Favourite")}</label>}
            <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={async () => { if (!editDirty || await askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: tr("Discard changes?"), ok: "Discard changes", danger: true })) openEditor(null); }}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={saving}>{saving ? tr("Saving…") : tr("Save")}</button></div>
          </form>
        </Modal>
      )}
      {sharing && <ShareCollection collection={sharing} onClose={() => { setSharing(null); void loadShared(); }} />}
    </div>
  );
}

/** Who a collection (and the collections inside it) is shared with. */
function ShareCollection({ collection, onClose }: { collection: string; onClose: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<{ id: string; name: string; email: string; canEdit: boolean }[]>([]);
  const [email, setEmail] = useState("");
  const [canEdit, setCanEdit] = useState(false);
  const load = useCallback(() => api<typeof list>(`bookmarks/collection-shares?collection=${encodeURIComponent(collection)}`).then(setList, (e: Error) => toast({ text: e.message, kind: "error" })), [collection, toast]);
  useEffect(() => { void load(); }, [load]);
  const [busy, setBusy] = useState(false);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try { await api("bookmarks/collection-shares", { body: { collection, email, canEdit } }); setEmail(""); await load(); toast({ text: tr("Shared") }); }
    catch (err) { toast({ text: errText(err), kind: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={tr("Share \"{name}\"", { name: collName(collection) })} onClose={onClose}>
      <div style={{ display: "grid", gap: 10 }}>
        <div className="muted" style={{ fontSize: 12 }}>{tr("People in your organization see this collection and the collections inside it under Bookmarks → Shared with me. Your favourites stay your own.")}</div>
        <form className="row" onSubmit={add} style={{ flexWrap: "wrap" }}>
          <input className="input" type="email" required placeholder="colleague@example.com" value={email} onChange={(e) => setEmail(e.target.value)} style={{ flex: 1, minWidth: 200 }} />
          <select className="input" style={{ width: "auto" }} value={canEdit ? "edit" : "view"} onChange={(e) => setCanEdit(e.target.value === "edit")}><option value="view">{tr("Can view")}</option><option value="edit">{tr("Can add and change")}</option></select>
          <button className="btn btn-primary" disabled={busy}>{busy ? tr("Sharing now…") : tr("Share")}</button>
        </form>
        {list.length === 0 ? <div className="muted">{tr("Not shared with anyone.")}</div> : list.map((x) => (
          <div key={x.id} className="row" style={{ justifyContent: "space-between" }}>
            <span>{x.name} <span className="muted">{x.email} · {x.canEdit ? tr("can add and change") : tr("can view")}</span></span>
            <button className="btn btn-ghost" onClick={async () => { if (!(await askConfirm(tr("Stop sharing this collection with them?"), { title: "Remove", ok: "Remove", danger: true }))) return; try { await api(`bookmarks/collection-shares/${x.id}`, { method: "DELETE" }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }}>{tr("Remove")}</button>
          </div>
        ))}
      </div>
    </Modal>
  );
}
