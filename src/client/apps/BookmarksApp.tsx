"use client";
import { useCallback, useEffect, useState } from "react";
import { Bookmark, BookmarkPlus, ExternalLink, FolderPlus, Globe, Pencil, Search, Star, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast } from "../mail/ui";

interface Bm { id: string; url: string; title: string; description: string; collection: string; tags: string[]; favorite: boolean; createdAt: string }
type Filter = { kind: "all" } | { kind: "favorite" } | { kind: "collection"; name: string };
const I = { size: 18, strokeWidth: 1.6 } as const;

export function BookmarksApp() {
  const toast = useToast();
  const [all, setAll] = useState<Bm[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<Partial<Bm> | null>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const load = useCallback(() => api<Bm[]>(`bookmarks${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(setAll, (e: Error) => toast({ text: e.message })), [q, toast]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);

  const collections = [...new Set(["Unsorted", ...all.map((b) => b.collection), ...extra])].sort();
  const shown = all.filter((b) => filter.kind === "all" || (filter.kind === "favorite" ? b.favorite : b.collection === filter.name));
  const nav = (f: Filter, label: string, n: number) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => setFilter(f)}><span>{label}</span>{n > 0 && <span className="count">{n}</span>}</button>
  );
  const save = async () => {
    if (!edit) return;
    const body = { url: edit.url ?? "", title: edit.title ?? "", description: edit.description ?? "", collection: edit.collection || "Unsorted", tags: edit.tags ?? [], favorite: Boolean(edit.favorite) };
    try {
      await api(edit.id ? `bookmarks/${edit.id}` : "bookmarks", { method: edit.id ? "PUT" : "POST", body });
      setEdit(null);
      await load();
      toast({ text: "Bookmark saved" });
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); }
  };
  const host = (u: string) => { try { return new URL(u).hostname; } catch { return u; } };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => setEdit({ collection: filter.kind === "collection" ? filter.name : "Unsorted", tags: [] })}><BookmarkPlus size={17} strokeWidth={1.6} />New Bookmark</button>
        <div className="section-title">Bookmarks</div>
        {nav({ kind: "all" }, "All bookmarks", all.length)}
        {nav({ kind: "favorite" }, "Favourites", all.filter((b) => b.favorite).length)}
        <div className="section-title">Collections<button className="icon-btn sm" title="New collection" onClick={() => { const n = prompt("Collection name")?.trim(); if (n) { setExtra((x) => [...x, n.slice(0, 60)]); setFilter({ kind: "collection", name: n.slice(0, 60) }); } }}><FolderPlus size={16} strokeWidth={1.6} /></button></div>
        {collections.map((c) => nav({ kind: "collection", name: c }, c, all.filter((b) => b.collection === c).length))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <h2>{filter.kind === "all" ? "All bookmarks" : filter.kind === "favorite" ? "Favourites" : filter.name}</h2>
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder="Search bookmarks" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        <div className="app-body">
          <div className="card-grid">
            {shown.map((b) => (
              <div key={b.id} className="card" onClick={() => window.open(b.url, "_blank", "noopener,noreferrer")}>
                <div className="row"><Globe size={16} strokeWidth={1.6} className="muted" /><span className="muted ellipsis" style={{ fontSize: 11 }}>{host(b.url)}</span></div>
                <h4 className="ellipsis">{b.title}</h4>
                {b.description && <p>{b.description}</p>}
                <div>{b.tags.map((t) => <span key={t} className="tag-pill">{t}</span>)}</div>
                <div className="row" style={{ marginTop: "auto" }} onClick={(e) => e.stopPropagation()}>
                  <span className="muted" style={{ fontSize: 10.5, flex: 1 }}>{b.collection}</span>
                  <button className="icon-btn sm" title={b.favorite ? "Remove from favourites" : "Add to favourites"} onClick={async () => { await api(`bookmarks/${b.id}`, { method: "PUT", body: { ...b, favorite: !b.favorite } }); await load(); }}>
                    <Star size={17} strokeWidth={1.6} fill={b.favorite ? "#f5b400" : "none"} color={b.favorite ? "#f5b400" : "currentColor"} />
                  </button>
                  <button className="icon-btn sm" title="Open" onClick={() => window.open(b.url, "_blank", "noopener,noreferrer")}><ExternalLink {...I} /></button>
                  <button className="icon-btn sm" title="Edit" onClick={() => setEdit(b)}><Pencil {...I} /></button>
                  <button className="icon-btn sm" title="Delete" onClick={async () => { if (confirm(`Delete "${b.title}"?`)) { await api(`bookmarks/${b.id}`, { method: "DELETE" }); await load(); } }}><Trash2 {...I} /></button>
                </div>
              </div>
            ))}
          </div>
          {shown.length === 0 && <div className="empty"><Bookmark size={34} strokeWidth={1.4} /><div>{q ? "No bookmarks match your search." : "No bookmarks here yet."}</div></div>}
        </div>
      </div>
      {edit && (
        <Modal title={edit.id ? "Edit bookmark" : "New bookmark"} onClose={() => setEdit(null)}>
          <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label className="muted">Link<input className="input" type="url" required placeholder="https://" value={edit.url ?? ""} onChange={(e) => setEdit({ ...edit, url: e.target.value })} autoFocus /></label>
            <label className="muted">Title<input className="input" placeholder="Defaults to the site name" value={edit.title ?? ""} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></label>
            <label className="muted">Description<textarea className="input" rows={3} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
            <label className="muted">Collection
              <input className="input" list="bm-collections" value={edit.collection ?? ""} onChange={(e) => setEdit({ ...edit, collection: e.target.value })} />
              <datalist id="bm-collections">{collections.map((c) => <option key={c} value={c} />)}</datalist>
            </label>
            <label className="muted">Tags (comma separated)<input className="input" value={(edit.tags ?? []).join(", ")} onChange={(e) => setEdit({ ...edit, tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })} /></label>
            <label className="row muted"><input type="checkbox" className="check" checked={Boolean(edit.favorite)} onChange={(e) => setEdit({ ...edit, favorite: e.target.checked })} /> Favourite</label>
            <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn btn-primary">Save</button></div>
          </form>
        </Modal>
      )}
    </div>
  );
}
