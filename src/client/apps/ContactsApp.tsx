"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { decodeTextFile } from "../../lib/decode-text";
import { fetchPages } from "./paging";
import { num } from "../time";
import { Download, Mail, Merge, Search, Star, Trash2, Upload, UserPlus, Users, X } from "lucide-react";
import { api } from "../api";
import { Modal, useMenu, useToast, LoadingMail, pressable } from "../mail/ui";
import { askConfirm, errText, useUnsavedGuard } from "./dialogs";
import { t } from "../i18n";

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
/** Contacts per page from the server (apps/routes.ts). */
const CONTACTS_PAGE = 2000;
const blank = (): Omit<Contact, "id"> => ({ firstName: "", lastName: "", displayName: "", emails: [""], phones: [""], company: "", jobTitle: "", address: "", birthday: "", notes: "", groups: [], favorite: false });
/** A contact as the editor holds it (at least one email and phone field). */
const forEdit = (c: Contact) => ({ ...c, emails: c.emails.length ? c.emails : [""], phones: c.phones.length ? c.phones : [""] });
const initials = (c: { displayName: string }) => c.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";

/**
 * `openItemId` opens that contact's editor once loaded (e.g. from a search result); `onOpenedItem` is
 * called once handled, so the parent can clear the prop.
 */
export function ContactsApp({ onCompose, openItemId, onOpenedItem }: { onCompose: (to: string) => void; openItemId?: string | null; onOpenedItem?: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const [all, setAll] = useState<Contact[]>([]);
  const [filter, setFilterRaw] = useState<Filter>({ kind: "all" });
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // A selection belongs to the list it was made in.
  const setFilter = (f: Filter) => { setFilterRaw(f); setSelected(new Set()); };
  const [edit, setEdit] = useState<(Omit<Contact, "id"> & { id?: string }) | null>(null);
  // The editor's values when it opened (or was last saved): closing it or opening another contact asks before dropping edits.
  const [editStart, setEditStart] = useState("");
  const editDirty = edit !== null && JSON.stringify(edit) !== editStart;
  // Leaving the app, reloading or signing out with edits in the open contact asks first.
  useUnsavedGuard(() => editDirty);
  /** Birthday entered without a year (--MM-DD): a text field, since the date picker needs a year. */
  const [noYear, setNoYear] = useState(false);
  const openEdit = async (next: typeof edit, force = false) => {
    if (!force && next && edit?.id && next.id === edit.id) return; // the contact already open keeps its edits
    if (!force && editDirty && !await askConfirm(t("Discard your changes to this contact?"), { title: t("Discard changes?"), ok: "Discard changes", danger: true })) return;
    setEdit(next);
    setEditStart(next ? JSON.stringify(next) : "");
    setNoYear(Boolean(next?.birthday?.startsWith("--")));
  };
  const [dupes, setDupes] = useState<Contact[][] | null>(null);
  /** For each duplicate group (keyed by its first contact), the contact the others are merged into. */
  const [keepIn, setKeepIn] = useState<Record<string, string>>({});
  const fileRef = useRef<HTMLInputElement>(null);
  const [trash, setTrash] = useState<Contact[]>([]);
  /** The search the list was last loaded for (null until the first load succeeds). */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** More contacts than the app reads at once: only the first ones are listed. */
  const [truncated, setTruncated] = useState(false);
  // Only the latest search may fill the list: a slow answer for an earlier search is dropped.
  const version = useRef(0);
  const load = useCallback(() => {
    const v = ++version.current;
    // Read a page at a time (the server sends 2,000 per page), up to 20,000.
    return Promise.all([
      fetchPages<Contact>(`contacts${q ? `?q=${encodeURIComponent(q)}` : ""}`, CONTACTS_PAGE, 10),
      fetchPages<Contact>(`contacts?trash=1${q ? `&q=${encodeURIComponent(q)}` : ""}`, CONTACTS_PAGE, 10),
    ]).then(([a, tr]) => { if (v !== version.current) return; setAll(a.items); setTrash(tr.items); setTruncated(a.truncated || tr.truncated); setLoadedFor(q); setLoadError(null); },
      (e: Error) => { if (v !== version.current) return; setLoadError(e.message); toast({ text: e.message, kind: "error" }); });
  }, [q, toast]);
  const inTrash = filter.kind === "trash";
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);

  // Open a given contact (e.g. a search result): show the full list, then open it once that list is in.
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (!openItemId || handled.current === openItemId) return;
    if (q || filter.kind !== "all") { setQ(""); setFilter({ kind: "all" }); return; }
    if (loadedFor !== "") return;
    handled.current = openItemId;
    const c = all.find((x) => x.id === openItemId);
    if (c) void openEdit({ ...c, emails: c.emails.length ? c.emails : [""], phones: c.phones.length ? c.phones : [""] });
    else toast({ text: t("That contact wasn't found. It may have been deleted.") });
    onOpenedItem?.();
  }, [openItemId, loadedFor, q, filter.kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const groups = [...new Set(all.flatMap((c) => c.groups))].sort();
  const shown = inTrash ? trash : all.filter((c) => filter.kind === "all" || (filter.kind === "favorite" ? c.favorite : filter.kind === "group" && c.groups.includes(filter.group)));
  const current = edit?.id ? all.find((c) => c.id === edit.id) : null;
  const [saving, setSaving] = useState(false);
  // The open contact changed elsewhere (starred in the list, other contacts merged into it, another device): an editor
  // with no edits shows the new version, so saving it later doesn't put the old one back.
  useEffect(() => {
    if (!current || editDirty || saving) return;
    const next = forEdit(current);
    if (JSON.stringify(next) !== editStart) { setEdit(next); setEditStart(JSON.stringify(next)); setNoYear(Boolean(next.birthday?.startsWith("--"))); }
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Runs an action, showing a toast if it fails. */
  const attempt = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };

  async function save() {
    if (!edit || saving) return;
    // Saving replaces the whole contact, so changes made elsewhere since the editor opened (a star, contacts merged
    // into this one) are kept: fields the person didn't touch take the latest value, and added addresses stay.
    const base = (editStart ? JSON.parse(editStart) : null) as typeof edit | null;
    const merged = { ...edit };
    if (current && base) {
      const added = (now: string[], was: string[], mine: string[]) => now.filter((x) => x && !was.includes(x) && !mine.includes(x));
      merged.emails = [...edit.emails, ...added(current.emails, base.emails, edit.emails)];
      merged.phones = [...edit.phones, ...added(current.phones, base.phones, edit.phones)];
      merged.groups = [...edit.groups, ...added(current.groups, base.groups, edit.groups)];
      for (const k of ["firstName", "lastName", "displayName", "company", "jobTitle", "address", "birthday", "notes"] as const) {
        if ((edit[k] ?? "") === (base[k] ?? "") && (current[k] ?? "") !== (base[k] ?? "")) (merged as Record<string, unknown>)[k] = current[k];
      }
      merged.favorite = current.favorite;
    }
    const body = { ...merged, emails: merged.emails.map((e) => e.trim()).filter(Boolean), phones: merged.phones.map((p) => p.trim()).filter(Boolean),
      company: merged.company || null, jobTitle: merged.jobTitle || null, address: merged.address || null, birthday: merged.birthday || null, notes: merged.notes || null };
    setSaving(true);
    try {
      const saved = await api<Contact>(edit.id ? `contacts/${edit.id}` : "contacts", { method: edit.id ? "PUT" : "POST", body });
      void openEdit(forEdit(saved), true);
      toast({ text: t("Contact saved") });
      await load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSaving(false); }
  }
  async function importFile(file: File) {
    try {
      const format = /\.csv$/i.test(file.name) ? "csv" : /\.ldif?$/i.test(file.name) ? "ldif" : "vcf";
      const r = await api<{ imported: number; skipped: number }>("contacts/import", { body: { text: decodeTextFile(await file.arrayBuffer()), format } });
      toast({ text: r.skipped ? t("Imported {n} contacts ({skipped} skipped)", { n: r.imported, skipped: r.skipped }) : t(r.imported === 1 ? "Imported {n} contact" : "Imported {n} contacts", { n: r.imported }) });
      await load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }
  const nav = (f: Filter, label: string, n: number) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => setFilter(f)}><span>{label}</span>{n > 0 && <span className="count">{n}</span>}</button>
  );

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => void openEdit(blank())}><UserPlus size={17} strokeWidth={1.6} />{t("New Contact")}</button>
        <div className="section-title">{t("Contacts")}</div>
        {nav({ kind: "all" }, t("All contacts"), all.length)}
        {nav({ kind: "favorite" }, t("Favourites"), all.filter((c) => c.favorite).length)}
        <div className="section-title">{t("Groups")}</div>
        {groups.map((g) => nav({ kind: "group", group: g }, g, all.filter((c) => c.groups.includes(g)).length))}
        {groups.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>{t("Add a group on any contact")}</div>}
        {nav({ kind: "trash" }, t("Trash"), trash.length)}
        <div className="section-title">{t("Organization")}</div>
        {nav({ kind: "directory" }, t("Directory"), 0)}
        <div className="section-title">{t("Tools")}</div>
        <button className="navitem" onClick={() => fileRef.current?.click()}><Upload {...I} />{t("Import (vCard, CSV or LDIF)")}</button>
        <p className="muted" style={{ fontSize: 12, padding: "0 12px", margin: "0 0 6px" }}>{t("CSV files exported from Google Contacts or Outlook work as they are.")}</p>
        <button className="navitem" onClick={(e) => menu.openAt(e.currentTarget, [
          { label: t("Export as vCard (.vcf)"), onClick: () => { window.location.href = "/api/contacts/export?format=vcf"; } },
          { label: t("Export as CSV"), onClick: () => { window.location.href = "/api/contacts/export?format=csv"; } },
        ])}><Download {...I} />{t("Export")}</button>
        <button className="navitem" onClick={() => void api<Contact[][]>("contacts/duplicates").then(setDupes, (e: Error) => toast({ text: e.message, kind: "error" }))}><Merge {...I} />{t("Find duplicates")}</button>
        <input ref={fileRef} type="file" accept=".vcf,.vcard,.csv,.ldif,.ldi,text/vcard,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ""; }} />
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <input className="check" type="checkbox" aria-label={t("Select all")} checked={shown.length > 0 && selected.size === shown.length} onChange={(e) => setSelected(e.target.checked ? new Set(shown.map((c) => c.id)) : new Set())} />
          <h2>{filter.kind === "all" ? t("All contacts") : filter.kind === "favorite" ? t("Favourites") : filter.kind === "trash" ? t("Trash") : filter.kind === "directory" ? t("Organization directory") : filter.group}</h2>
          {inTrash && selected.size > 0 && (
            <>
              <button className="btn" onClick={() => attempt(async () => { await api("contacts/restore", { body: { ids: [...selected] } }); setSelected(new Set()); toast({ text: t("Restored") }); await load(); })}>{t("Restore {n}", { n: selected.size })}</button>
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete {n} contact(s) for good?", { n: selected.size }), { ok: "Delete forever", danger: true })) await attempt(async () => { await api("contacts/purge", { body: { ids: [...selected] } }); setSelected(new Set()); await load(); }); }}><Trash2 {...I} />{t("Delete forever")}</button>
            </>
          )}
          {inTrash && trash.length > 0 && selected.size === 0 && <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Empty the contacts Trash? This can't be undone."), { ok: "Empty", danger: true })) await attempt(async () => { await api("contacts/purge", { body: {} }); await load(); }); }}>{t("Empty Trash")}</button>}
          {!inTrash && selected.size > 0 && (
            <>
              <button className="btn" onClick={() => onCompose(all.filter((c) => selected.has(c.id) && c.emails[0]).map((c) => `"${c.displayName.replace(/"/g, "")}" <${c.emails[0]}>`).join(", "))}><Mail {...I} />{t("Email {n}", { n: selected.size })}</button>
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Move {n} contact(s) to Trash? You can restore them for 30 days.", { n: selected.size }), { ok: "Move" })) await attempt(async () => { await api("contacts/delete", { body: { ids: [...selected] } }); setSelected(new Set()); setEdit(null); await load(); }); }}><Trash2 {...I} />{t("Delete")}</button>
            </>
          )}
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder={t("Search contacts")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        {filter.kind === "directory" ? <Directory q={q} onCompose={onCompose} onAdd={async (e) => {
          try { await api("contacts", { body: { displayName: e.name, emails: [e.email] } }); toast({ text: t("{name} added to your contacts", { name: e.name }) }); await load(); }
          catch (err) { toast({ text: errText(err), kind: "error" }); }
        }} /> : (
        <div className={edit ? "split-view" : ""} style={{ flex: 1, minHeight: 0 }}>
          <div className="app-body">
            {shown.map((c) => (
              <div key={c.id} className={`item-row${edit?.id === c.id ? " on" : ""}`} {...pressable(() => { if (!inTrash) void openEdit({ ...c, emails: c.emails.length ? c.emails : [""], phones: c.phones.length ? c.phones : [""] }); })}>
                <input className="check" type="checkbox" checked={selected.has(c.id)} onClick={(e) => e.stopPropagation()} onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} aria-label={t("Select {name}", { name: c.displayName })} />
                <Avatar c={c} />
                <div className="grow"><div className="ellipsis">{c.displayName}</div><div className="muted ellipsis" style={{ fontSize: 11.5 }}>{c.emails[0] ?? c.phones[0] ?? ""}</div></div>
                <span className="muted ellipsis" style={{ width: 180, fontSize: 11.5 }}>{c.company ?? ""}</span>
                {inTrash
                  ? <button className="btn" onClick={async (e) => { e.stopPropagation(); await attempt(async () => { await api("contacts/restore", { body: { ids: [c.id] } }); toast({ text: t("Restored") }); await load(); }); }}>{t("Restore")}</button>
                  : <button className="icon-btn sm" title={c.favorite ? t("Remove from favourites") : t("Add to favourites")} onClick={async (e) => { e.stopPropagation(); await attempt(async () => { await api(`contacts/${c.id}/favorite`, { method: "PATCH", body: { favorite: !c.favorite } }); await load(); }); }}>
                  <Star size={17} strokeWidth={1.6} fill={c.favorite ? "#f5b400" : "none"} color={c.favorite ? "#f5b400" : "currentColor"} />
                </button>}
              </div>
            ))}
            {truncated && shown.length > 0 && <div className="muted" style={{ padding: 10, fontSize: 12 }}>{t("Showing the first {n} contacts. Search to find the others.", { n: num(CONTACTS_PAGE * 10) })}</div>}
            {shown.length === 0 && loadError && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{t("Couldn't load your contacts: {error}", { error: loadError })}</div><button className="btn" onClick={() => void load()}>{t("Try again")}</button></div>}
            {shown.length === 0 && !loadError && loadedFor === null && <LoadingMail compact />}
            {shown.length === 0 && !loadError && loadedFor !== null && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{inTrash ? t("Trash is empty. Deleted contacts stay here for 30 days.") : q ? t("No contacts match your search.") : t("No contacts yet. Create one or import a vCard/CSV file.")}</div></div>}
          </div>
          {edit && (
            <form className="detail" onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <div className="row">
                  <Avatar c={{ id: edit.id, displayName: edit.displayName || `${edit.firstName} ${edit.lastName}`, photoKey: current?.photoKey }} />
                  <span>{edit.id ? t("Edit contact") : t("New contact")}</span>
                  {current && <label className="btn btn-ghost" style={{ fontSize: 11.5 }}>{current.photoKey ? t("Change photo") : t("Add photo")}<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async (e) => {
                    const f = e.target.files?.[0]; e.target.value = "";
                    if (!f) return;
                    const form = new FormData(); form.append("file", f);
                    try { await api(`contacts/${current.id}/photo`, { method: "PUT", form }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
                  }} /></label>}
                  {current?.photoKey && <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5 }} onClick={async () => { if (await askConfirm(t("Remove this contact's photo?"), { ok: t("Remove"), danger: true })) await attempt(async () => { await api(`contacts/${current.id}/photo`, { method: "DELETE" }); await load(); }); }}>{t("Remove photo")}</button>}
                </div>
                <button type="button" className="icon-btn" onClick={() => void openEdit(null)} aria-label={t("Close")}><X size={17} strokeWidth={1.6} /></button>
              </div>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <label style={{ flex: 1 }}>{t("First name")}<input className="input" value={edit.firstName} onChange={(e) => setEdit({ ...edit, firstName: e.target.value })} /></label>
                <label style={{ flex: 1 }}>{t("Last name")}<input className="input" value={edit.lastName} onChange={(e) => setEdit({ ...edit, lastName: e.target.value })} /></label>
              </div>
              <label>{t("Display name")}<input className="input" placeholder={t("Defaults to first and last name")} value={edit.displayName} onChange={(e) => setEdit({ ...edit, displayName: e.target.value })} /></label>
              {edit.emails.map((em, i) => (
                <label key={`e${i}`}>{i === 0 ? t("Email (primary)") : t("Email")}
                  <div className="row"><input className="input" type="email" value={em} onChange={(e) => setEdit({ ...edit, emails: edit.emails.map((x, k) => (k === i ? e.target.value : x)) })} />
                    {em && <button type="button" className="icon-btn sm" title={t("Send email")} onClick={() => onCompose(em)}><Mail {...I} /></button>}</div>
                </label>
              ))}
              <button type="button" className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, emails: [...edit.emails, ""] })}>{t("+ Add email")}</button>
              {edit.phones.map((ph, i) => <label key={`p${i}`}>{t("Phone")}<input className="input" value={ph} onChange={(e) => setEdit({ ...edit, phones: edit.phones.map((x, k) => (k === i ? e.target.value : x)) })} /></label>)}
              <button type="button" className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, phones: [...edit.phones, ""] })}>{t("+ Add phone")}</button>
              <div className="row">
                <label style={{ flex: 1 }}>{t("Company")}<input className="input" value={edit.company ?? ""} onChange={(e) => setEdit({ ...edit, company: e.target.value })} /></label>
                <label style={{ flex: 1 }}>{t("Job title")}<input className="input" value={edit.jobTitle ?? ""} onChange={(e) => setEdit({ ...edit, jobTitle: e.target.value })} /></label>
              </div>
              <label>{t("Address")}<input className="input" value={edit.address ?? ""} onChange={(e) => setEdit({ ...edit, address: e.target.value })} /></label>
              <div style={{ display: "grid", gap: 4, fontSize: 11.5, color: "var(--fg-muted)" }}>
                <label htmlFor="contact-birthday" style={{ display: "inline" }}>{t("Birthday")}</label>
                <div className="row">
                  <input id="contact-birthday" className="input" type={noYear || (edit.birthday && !/^\d{4}-\d{2}-\d{2}$/.test(edit.birthday)) ? "text" : "date"} placeholder={t("--MM-DD (no year)")} value={edit.birthday ?? ""} onChange={(e) => setEdit({ ...edit, birthday: e.target.value })} />
                  <label className="row" style={{ display: "flex", gap: 4, whiteSpace: "nowrap", fontSize: 11.5 }}><input type="checkbox" checked={noYear} onChange={(e) => { setNoYear(e.target.checked); const b = edit.birthday ?? ""; setEdit({ ...edit, birthday: e.target.checked ? (/^\d{4}-\d{2}-\d{2}$/.test(b) ? `--${b.slice(5)}` : b) : (b.startsWith("--") ? "" : b) }); }} />{t("Year not known")}</label>
                </div>
              </div>
              <label>{t("Groups (comma separated)")}<input className="input" value={edit.groups.join(", ")} onChange={(e) => setEdit({ ...edit, groups: e.target.value.split(",").map((g) => g.trim()).filter(Boolean) })} /></label>
              <label>{t("Notes")}<textarea className="input" rows={3} value={edit.notes ?? ""} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></label>
              <div className="row">
                <button className="btn btn-primary" disabled={saving}>{saving ? t("Saving…") : t("Save")}</button>
                {current && <button type="button" className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Move {name} to Trash? You can restore it for 30 days.", { name: current.displayName }), { ok: "Move" })) await attempt(async () => { await api("contacts/delete", { body: { ids: [current.id] } }); setEdit(null); await load(); }); }}><Trash2 {...I} />{t("Delete")}</button>}
              </div>
            </form>
          )}
        </div>
        )}
      </div>
      {dupes && (
        <Modal title={t("Duplicate contacts")} onClose={() => setDupes(null)}>
          {dupes.length === 0 ? <div className="muted">{t("No duplicates found.")}</div> : dupes.map((g) => {
            const gk = g[0]!.id;
            const keep = g.find((c) => c.id === keepIn[gk]) ?? g[0]!;
            return (
            <div key={gk} className="banner" style={{ display: "grid", gap: 6 }} role="radiogroup" aria-label={t("Contact to keep")}>
              <div className="muted" style={{ fontSize: 11.5 }}>{t("Choose the contact to keep:")}</div>
              {g.map((c) => <label key={c.id} className="row" style={{ gap: 6 }}><input type="radio" name={`keep-${gk}`} checked={keep.id === c.id} onChange={() => setKeepIn((k) => ({ ...k, [gk]: c.id }))} />{c.displayName} <span className="muted">{c.emails.join(", ")}</span></label>)}
              <button className="btn" style={{ justifySelf: "start" }} disabled={saving} onClick={async () => {
                if (!await askConfirm(t("Merge {n} contacts into “{name}”? Their emails, phones and groups are added to it, and the others move to Trash, where you can restore them for 30 days.", { n: g.length, name: keep.displayName }), { title: t("Merge contacts"), ok: t("Merge") })) return;
                await attempt(async () => {
                  setSaving(true);
                  try {
                    await api("contacts/merge", { body: { keepId: keep.id, mergeIds: g.filter((c) => c.id !== keep.id).map((c) => c.id) } });
                    setDupes(await api<Contact[][]>("contacts/duplicates"));
                    await load();
                    toast({ text: t("Contacts merged") });
                  } finally { setSaving(false); }
                });
              }}><Merge {...I} />{t("Merge into “{name}”", { name: keep.displayName })}</button>
            </div>
            );
          })}
        </Modal>
      )}
      {menu.node}
    </div>
  );
}

/** Everyone in the organization: people, groups and shared mailboxes (read-only). */
function Directory({ q, onCompose, onAdd }: { q: string; onCompose: (to: string) => void; onAdd: (e: DirEntry) => Promise<void> }) {
  const [d, setD] = useState<{ people: DirEntry[]; groups: DirEntry[]; shared: DirEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); void api<NonNullable<typeof d>>("contacts/directory").then(setD, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  if (error) return <div className="app-body"><div className="empty"><Users size={34} strokeWidth={1.4} /><div>{t("Couldn't load the directory: {error}", { error })}</div><button className="btn" onClick={load}>{t("Try again")}</button></div></div>;
  if (!d) return <div className="app-body"><LoadingMail compact /></div>;
  const match = (e: DirEntry) => !q || `${e.name} ${e.email}`.toLowerCase().includes(q.toLowerCase());
  const section = (title: string, list: DirEntry[], canAdd: boolean) => list.filter(match).length > 0 && (
    <>
      <div className="section-title" style={{ padding: "10px 16px 4px" }}>{title}</div>
      {list.filter(match).map((e) => (
        <div key={e.id} className="item-row" style={{ cursor: "default" }}>
          <div className="initials">{initials({ displayName: e.name })}</div>
          <div className="grow"><div className="ellipsis">{e.name}</div><div className="muted ellipsis" style={{ fontSize: 11.5 }}>{e.email}</div></div>
          <button className="btn btn-ghost" onClick={() => onCompose(`"${e.name.replace(/"/g, "")}" <${e.email}>`)}><Mail {...I} />{t("Email")}</button>
          {canAdd && <button className="btn btn-ghost" onClick={() => void onAdd(e)}><UserPlus {...I} />{t("Add to my contacts")}</button>}
        </div>
      ))}
    </>
  );
  return (
    <div className="app-body">
      {section(t("People"), d.people, true)}
      {section(t("Groups"), d.groups, false)}
      {section(t("Shared mailboxes"), d.shared, false)}
      {![...d.people, ...d.groups, ...d.shared].some(match) && <div className="empty"><Users size={34} strokeWidth={1.4} /><div>{t("Nobody matches your search.")}</div></div>}
    </div>
  );
}
