"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Mail, Merge, Search, Star, Trash2, Upload, UserPlus, Users, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail, pressable } from "../mail/ui";
import { askConfirm, errText } from "./dialogs";

interface Contact {
  id: string; firstName: string; lastName: string; displayName: string; emails: string[]; phones: string[]; company: string | null; jobTitle: string | null;
  address: string | null; birthday: string | null; notes: string | null; groups: string[]; favorite: boolean;
  photoKey?: string | null; deletedAt?: string | null;
}
type Filter = { kind: "all" } | { kind: "favorite" } | { kind: "group"; group: string } | { kind: "trash" } | { kind: "directory" };
type DirEntry = { id: string; name: string; email: string };
/** Photo if there is one, otherwise initials. */
function Avatar({ c }: { c: { id?: string; displayName: string; photoKey?: string | null } }) {
  return c.id && c.photoKey
    ? <img className="initials" src={`/api/contacts/${c.id}/photo?v=${c.photoKey.slice(0, 12)}`} alt="" style={{ objectFit: "cover", padding: 0 }} />
    : <div className="initials">{initials(c)}</div>;
}
const I = { size: 18, strokeWidth: 1.6 } as const;
const blank = (): Omit<Contact, "id"> => ({ firstName: "", lastName: "", displayName: "", emails: [""], phones: [""], company: "", jobTitle: "", address: "", birthday: "", notes: "", groups: [], favorite: false });
const initials = (c: { displayName: string }) => c.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";

export function ContactsApp({ onCompose }: { onCompose: (to: string) => void }) {
  const toast = useToast();
  const menu = useMenu();
  const [all, setAll] = useState<Contact[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [edit, setEdit] = useState<(Omit<Contact, "id"> & { id?: string }) | null>(null);
  const [dupes, setDupes] = useState<Contact[][] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [trash, setTrash] = useState<Contact[]>([]);
  const load = useCallback(() => Promise.all([
    api<Contact[]>(`contacts${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(setAll),
    api<Contact[]>(`contacts?trash=1${q ? `&q=${encodeURIComponent(q)}` : ""}`).then(setTrash),
  ]).catch((e: Error) => toast({ text: e.message, kind: "error" })), [q, toast]);
  const inTrash = filter.kind === "trash";
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);

  const groups = [...new Set(all.flatMap((c) => c.groups))].sort();
  const shown = inTrash ? trash : all.filter((c) => filter.kind === "all" || (filter.kind === "favorite" ? c.favorite : filter.kind === "group" && c.groups.includes(filter.group)));
  const current = edit?.id ? all.find((c) => c.id === edit.id) : null;
  const [saving, setSaving] = useState(false);
  /** Runs an action, showing a toast if it fails. */
  const attempt = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };

  async function save() {
    if (!edit || saving) return;
    const body = { ...edit, emails: edit.emails.map((e) => e.trim()).filter(Boolean), phones: edit.phones.map((p) => p.trim()).filter(Boolean),
      company: edit.company || null, jobTitle: edit.jobTitle || null, address: edit.address || null, birthday: edit.birthday || null, notes: edit.notes || null };
    setSaving(true);
    try {
      const saved = await api<Contact>(edit.id ? `contacts/${edit.id}` : "contacts", { method: edit.id ? "PUT" : "POST", body });
      setEdit({ ...saved, emails: saved.emails.length ? saved.emails : [""], phones: saved.phones.length ? saved.phones : [""] });
      toast({ text: "Contact saved" });
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); }
    finally { setSaving(false); }
  }
  async function importFile(file: File) {
    try {
      const format = /\.csv$/i.test(file.name) ? "csv" : /\.ldif?$/i.test(file.name) ? "ldif" : "vcf";
      const r = await api<{ imported: number; skipped: number }>("contacts/import", { body: { text: await file.text(), format } });
      toast({ text: `Imported ${r.imported} contacts${r.skipped ? ` (${r.skipped} skipped)` : ""}` });
      await load();
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  }
  const nav = (f: Filter, label: string, n: number) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => setFilter(f)}><span>{label}</span>{n > 0 && <span className="count">{n}</span>}</button>
  );

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => setEdit(blank())}><UserPlus size={17} strokeWidth={1.6} />New Contact</button>
        <div className="section-title">Contacts</div>
        {nav({ kind: "all" }, "All contacts", all.length)}
        {nav({ kind: "favorite" }, "Favourites", all.filter((c) => c.favorite).length)}
        <div className="section-title">Groups</div>
        {groups.map((g) => nav({ kind: "group", group: g }, g, all.filter((c) => c.groups.includes(g)).length))}
        {groups.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>Add a group on any contact</div>}
        {nav({ kind: "trash" }, "Trash", trash.length)}
        <div className="section-title">Organization</div>
        {nav({ kind: "directory" }, "Directory", 0)}
        <div className="section-title">Tools</div>
        <button className="navitem" onClick={() => fileRef.current?.click()}><Upload {...I} />Import (vCard, CSV or LDIF)</button>
        <p className="muted" style={{ fontSize: 12, padding: "0 12px", margin: "0 0 6px" }}>CSV files exported from Google Contacts or Outlook work as they are.</p>
        <button className="navitem" onClick={(e) => menu.openAt(e.currentTarget, [
          { label: "Export as vCard (.vcf)", onClick: () => { window.location.href = "/api/contacts/export?format=vcf"; } },
          { label: "Export as CSV", onClick: () => { window.location.href = "/api/contacts/export?format=csv"; } },
        ])}><Download {...I} />Export</button>
        <button className="navitem" onClick={() => void api<Contact[][]>("contacts/duplicates").then(setDupes, (e: Error) => toast({ text: e.message, kind: "error" }))}><Merge {...I} />Find duplicates</button>
        <input ref={fileRef} type="file" accept=".vcf,.vcard,.csv,.ldif,.ldi,text/vcard,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <input className="check" type="checkbox" aria-label="Select all" checked={shown.length > 0 && selected.size === shown.length} onChange={(e) => setSelected(e.target.checked ? new Set(shown.map((c) => c.id)) : new Set())} />
          <h2>{filter.kind === "all" ? "All contacts" : filter.kind === "favorite" ? "Favourites" : filter.kind === "trash" ? "Trash" : filter.kind === "directory" ? "Organization directory" : filter.group}</h2>
          {inTrash && selected.size > 0 && (
            <>
              <button className="btn" onClick={() => attempt(async () => { await api("contacts/restore", { body: { ids: [...selected] } }); setSelected(new Set()); toast({ text: "Restored" }); await load(); })}>Restore {selected.size}</button>
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Delete ${selected.size} contact(s) for good?`)) await attempt(async () => { await api("contacts/purge", { body: { ids: [...selected] } }); setSelected(new Set()); await load(); }); }}><Trash2 {...I} />Delete forever</button>
            </>
          )}
          {inTrash && trash.length > 0 && selected.size === 0 && <button className="btn btn-danger" onClick={async () => { if (await askConfirm("Empty the contacts Trash? This can't be undone.")) await attempt(async () => { await api("contacts/purge", { body: {} }); await load(); }); }}>Empty Trash</button>}
          {!inTrash && selected.size > 0 && (
            <>
              <button className="btn" onClick={() => onCompose(all.filter((c) => selected.has(c.id) && c.emails[0]).map((c) => `"${c.displayName.replace(/"/g, "")}" <${c.emails[0]}>`).join(", "))}><Mail {...I} />Email {selected.size}</button>
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Move ${selected.size} contact(s) to Trash? You can restore them for 30 days.`)) await attempt(async () => { await api("contacts/delete", { body: { ids: [...selected] } }); setSelected(new Set()); setEdit(null); await load(); }); }}><Trash2 {...I} />Delete</button>
            </>
          )}
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder="Search contacts" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        {filter.kind === "directory" ? <Directory q={q} onCompose={onCompose} onAdd={async (e) => {
          try { await api("contacts", { body: { displayName: e.name, emails: [e.email] } }); toast({ text: `${e.name} added to your contacts` }); await load(); }
          catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
        }} /> : (
        <div className={edit ? "split-view" : ""} style={{ flex: 1, minHeight: 0 }}>
          <div className="app-body">
            {shown.map((c) => (
              <div key={c.id} className={`item-row${edit?.id === c.id ? " on" : ""}`} {...pressable(() => { if (!inTrash) setEdit({ ...c, emails: c.emails.length ? c.emails : [""], phones: c.phones.length ? c.phones : [""] }); })}>
                <input className="check" type="checkbox" checked={selected.has(c.id)} onClick={(e) => e.stopPropagation()} onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} aria-label={`Select ${c.displayName}`} />
                <Avatar c={c} />
                <div className="grow"><div className="ellipsis">{c.displayName}</div><div className="muted ellipsis" style={{ fontSize: 11.5 }}>{c.emails[0] ?? c.phones[0] ?? ""}</div></div>
                <span className="muted ellipsis" style={{ width: 180, fontSize: 11.5 }}>{c.company ?? ""}</span>
                {inTrash
                  ? <button className="btn" onClick={async (e) => { e.stopPropagation(); await attempt(async () => { await api("contacts/restore", { body: { ids: [c.id] } }); toast({ text: "Restored" }); await load(); }); }}>Restore</button>
                  : <button className="icon-btn sm" title={c.favorite ? "Remove from favourites" : "Add to favourites"} onClick={async (e) => { e.stopPropagation(); await attempt(async () => { await api(`contacts/${c.id}/favorite`, { method: "PATCH", body: { favorite: !c.favorite } }); await load(); }); }}>
                  <Star size={17} strokeWidth={1.6} fill={c.favorite ? "#f5b400" : "none"} color={c.favorite ? "#f5b400" : "currentColor"} />
                </button>}
              </div>
            ))}
            {shown.length === 0 && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{inTrash ? "Trash is empty. Deleted contacts stay here for 30 days." : q ? "No contacts match your search." : "No contacts yet. Create one or import a vCard/CSV file."}</div></div>}
          </div>
          {edit && (
            <form className="detail" onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div className="row">
                  <Avatar c={{ id: edit.id, displayName: edit.displayName || `${edit.firstName} ${edit.lastName}`, photoKey: current?.photoKey }} />
                  <span>{edit.id ? "Edit contact" : "New contact"}</span>
                  {current && <label className="btn btn-ghost" style={{ fontSize: 11.5 }}>{current.photoKey ? "Change photo" : "Add photo"}<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async (e) => {
                    const f = e.target.files?.[0]; e.target.value = "";
                    if (!f) return;
                    const form = new FormData(); form.append("file", f);
                    try { await api(`contacts/${current.id}/photo`, { method: "PUT", form }); await load(); } catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
                  }} /></label>}
                  {current?.photoKey && <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5 }} onClick={() => attempt(async () => { await api(`contacts/${current.id}/photo`, { method: "DELETE" }); await load(); })}>Remove photo</button>}
                </div>
                <button type="button" className="icon-btn" onClick={() => setEdit(null)} aria-label="Close"><X size={17} strokeWidth={1.6} /></button>
              </div>
              <div className="row">
                <label style={{ flex: 1 }}>First name<input className="input" value={edit.firstName} onChange={(e) => setEdit({ ...edit, firstName: e.target.value })} /></label>
                <label style={{ flex: 1 }}>Last name<input className="input" value={edit.lastName} onChange={(e) => setEdit({ ...edit, lastName: e.target.value })} /></label>
              </div>
              <label>Display name<input className="input" placeholder="Defaults to first and last name" value={edit.displayName} onChange={(e) => setEdit({ ...edit, displayName: e.target.value })} /></label>
              {edit.emails.map((em, i) => (
                <label key={`e${i}`}>{i === 0 ? "Email (primary)" : "Email"}
                  <div className="row"><input className="input" type="email" value={em} onChange={(e) => setEdit({ ...edit, emails: edit.emails.map((x, k) => (k === i ? e.target.value : x)) })} />
                    {em && <button type="button" className="icon-btn sm" title="Send email" onClick={() => onCompose(em)}><Mail {...I} /></button>}</div>
                </label>
              ))}
              <button type="button" className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, emails: [...edit.emails, ""] })}>+ Add email</button>
              {edit.phones.map((ph, i) => <label key={`p${i}`}>Phone<input className="input" value={ph} onChange={(e) => setEdit({ ...edit, phones: edit.phones.map((x, k) => (k === i ? e.target.value : x)) })} /></label>)}
              <button type="button" className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, phones: [...edit.phones, ""] })}>+ Add phone</button>
              <div className="row">
                <label style={{ flex: 1 }}>Company<input className="input" value={edit.company ?? ""} onChange={(e) => setEdit({ ...edit, company: e.target.value })} /></label>
                <label style={{ flex: 1 }}>Job title<input className="input" value={edit.jobTitle ?? ""} onChange={(e) => setEdit({ ...edit, jobTitle: e.target.value })} /></label>
              </div>
              <label>Address<input className="input" value={edit.address ?? ""} onChange={(e) => setEdit({ ...edit, address: e.target.value })} /></label>
              <label>Birthday<input className="input" type={!edit.birthday || /^\d{4}-\d{2}-\d{2}$/.test(edit.birthday) ? "date" : "text"} placeholder="--MM-DD (no year)" value={edit.birthday ?? ""} onChange={(e) => setEdit({ ...edit, birthday: e.target.value })} /></label>
              <label>Groups (comma separated)<input className="input" value={edit.groups.join(", ")} onChange={(e) => setEdit({ ...edit, groups: e.target.value.split(",").map((g) => g.trim()).filter(Boolean) })} /></label>
              <label>Notes<textarea className="input" rows={3} value={edit.notes ?? ""} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></label>
              <div className="row">
                <button className="btn btn-primary" disabled={saving}>{saving ? "Saving…" : "Save"}</button>
                {current && <button type="button" className="btn btn-danger" onClick={async () => { if (await askConfirm(`Move ${current.displayName} to Trash? You can restore it for 30 days.`)) await attempt(async () => { await api("contacts/delete", { body: { ids: [current.id] } }); setEdit(null); await load(); }); }}><Trash2 {...I} />Delete</button>}
              </div>
            </form>
          )}
        </div>
        )}
      </div>
      {dupes && (
        <Modal title="Duplicate contacts" onClose={() => setDupes(null)}>
          {dupes.length === 0 ? <div className="muted">No duplicates found.</div> : dupes.map((g) => (
            <div key={g[0]!.id} className="banner" style={{ display: "grid", gap: 6 }}>
              {g.map((c) => <div key={c.id}>{c.displayName} <span className="muted">{c.emails.join(", ")}</span></div>)}
              <button className="btn" style={{ justifySelf: "start" }} disabled={saving} onClick={() => attempt(async () => {
                setSaving(true);
                try {
                  await api("contacts/merge", { body: { keepId: g[0]!.id, mergeIds: g.slice(1).map((c) => c.id) } });
                  setDupes(await api<Contact[][]>("contacts/duplicates"));
                  await load();
                  toast({ text: "Contacts merged" });
                } finally { setSaving(false); }
              })}><Merge {...I} />Merge into “{g[0]!.displayName}”</button>
            </div>
          ))}
        </Modal>
      )}
      {menu.node}
    </div>
  );
}

/** Everyone in the organization: people, groups and shared mailboxes (read-only). */
function Directory({ q, onCompose, onAdd }: { q: string; onCompose: (to: string) => void; onAdd: (e: DirEntry) => Promise<void> }) {
  const [d, setD] = useState<{ people: DirEntry[]; groups: DirEntry[]; shared: DirEntry[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof d>>("contacts/directory").then(setD).catch(() => setD({ people: [], groups: [], shared: [] })); }, []);
  if (!d) return <div className="app-body"><LoadingMail compact /></div>;
  const match = (e: DirEntry) => !q || `${e.name} ${e.email}`.toLowerCase().includes(q.toLowerCase());
  const section = (title: string, list: DirEntry[], canAdd: boolean) => list.filter(match).length > 0 && (
    <>
      <div className="section-title" style={{ padding: "10px 16px 4px" }}>{title}</div>
      {list.filter(match).map((e) => (
        <div key={e.id} className="item-row" style={{ cursor: "default" }}>
          <div className="initials">{initials({ displayName: e.name })}</div>
          <div className="grow"><div className="ellipsis">{e.name}</div><div className="muted ellipsis" style={{ fontSize: 11.5 }}>{e.email}</div></div>
          <button className="btn btn-ghost" onClick={() => onCompose(`"${e.name.replace(/"/g, "")}" <${e.email}>`)}><Mail {...I} />Email</button>
          {canAdd && <button className="btn btn-ghost" onClick={() => void onAdd(e)}><UserPlus {...I} />Add to my contacts</button>}
        </div>
      ))}
    </>
  );
  return (
    <div className="app-body">
      {section("People", d.people, true)}
      {section("Groups", d.groups, false)}
      {section("Shared mailboxes", d.shared, false)}
      {![...d.people, ...d.groups, ...d.shared].some(match) && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>Nobody matches your search.</div></div>}
    </div>
  );
}
