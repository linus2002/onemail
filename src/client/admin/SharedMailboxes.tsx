"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Inbox, Plus, UserPlus, X } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { AddressInput, PeoplePicker, toggleIn, useDomains, usePeople } from "./GroupsAliases";
import { askConfirm, askPrompt, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { useUrlParam } from "./urlParam";
import { t } from "../i18n";
import { EmptyState } from "./EmptyState";
import { DelegationsAdmin } from "./Delegations";

const I = { size: 16, strokeWidth: 1.6 } as const;

type Access = "read" | "write" | "delegate";
export const ACCESS_LABEL: Record<Access, string> = { read: "Read only", write: "Read and organize", delegate: "Read, organize and send" };
const ACCESS_HELP: Record<Access, string> = {
  read: "Can read mail. Can't move, delete or reply.",
  write: "Can also move, tag, flag and delete mail and manage folders. Can't send.",
  delegate: "Can also send and reply as the shared address.",
};
interface Row { id: string; address: string; displayName: string; disabled: boolean; usedBytes: number; quotaBytes: number; members: number; senders: number }
interface Member { userId: string; access: Access; displayName: string; email: string; status: string }
interface Detail extends Omit<Row, "members" | "senders"> { members: Member[] }

function AccessSelect({ value, onChange }: { value: Access; onChange: (a: Access) => void }) {
  return <select className="input" style={{ width: "auto" }} value={value} onChange={(e) => onChange(e.target.value as Access)}>{(Object.keys(ACCESS_LABEL) as Access[]).map((a) => <option key={a} value={a}>{t(ACCESS_LABEL[a])}</option>)}</select>;
}

const USER_STATUS: Record<string, string> = { active: "Active", suspended: "Suspended", deleted: "Deleted" };

export function SharedMailboxesSection() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The open mailbox is in the URL (&id=…), so a refresh or Back keeps the place.
  const [open, setOpen] = useUrlParam("id");
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => { setError(null); void api<Row[]>("admin/shared-mailboxes").then(setRows, (e) => setError(errText(e))); }, []);
  useEffect(() => { if (!open) load(); }, [open, load]);
  if (open) return <SharedDetail key={open} id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{t("Shared mailboxes")}</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />{t("Create shared mailbox")}</button></div>
      <div className="muted">{t("A shared mailbox, such as support@ or sales@, has its own address, folders and storage. No one signs in to it; members open it from their own Mail, under Mailboxes. Unlike a group, which sends a copy to each member, everyone works on the same messages.")}</div>
      {error ? <LoadError error={error} onRetry={load} what="the shared mailboxes" /> : !rows ? <LoadingMail /> : rows.length === 0 ? <EmptyState text={t("No shared mailboxes yet.")} /> : (
        <table className="table">
          <thead><tr><th>{t("Mailbox")}</th><th className="num">{t("Members")}</th><th>{t("Storage")}</th><th>{t("Status")}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} style={{ cursor: "pointer", ...(r.disabled ? { opacity: 0.6 } : {}) }} onClick={() => setOpen(r.id)}>
              <td><button className="link-btn" onClick={() => setOpen(r.id)}>{r.displayName}</button><div className="muted" style={{ fontSize: 11.5 }}>{r.address}</div></td>
              <td className="num">{r.members}{r.senders > 0 && <div className="muted" style={{ fontSize: 11 }}>{t("{n} can send", { n: r.senders })}</div>}</td>
              <td className="muted">{formatSize(r.usedBytes)} / {formatSize(r.quotaBytes)}</td>
              <td>{r.disabled ? <span className="att-status">{t("Turned off")}</span> : <span className="att-status accepted">{t("Active")}</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {creating && <CreateShared onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpen(id); }} />}
      <DelegationsAdmin />
    </div>
  );
}

function CreateShared({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const domains = useDomains();
  const people = usePeople();
  const [f, setF] = useState({ displayName: "", localPart: "", domainId: "", access: "delegate" as Access });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onAddr = useCallback((v: { localPart?: string; domainId?: string }) => setF((x) => ({ ...x, ...v })), []);
  const [start] = useState(() => snapshot([f.displayName, f.localPart, f.access, selected]));
  useAdminDirty(snapshot([f.displayName, f.localPart, f.access, selected]) !== start && !busy);
  return (
    <Modal title={t("Create shared mailbox")} onClose={onClose} dirty={snapshot([f.displayName, f.localPart, f.access, selected]) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const members = people.filter((p) => selected.has(p.mailboxId!)).map((p) => ({ userId: p.id, access: f.access }));
        try { onCreated((await api<{ id: string }>("admin/shared-mailboxes", { body: { displayName: f.displayName, localPart: f.localPart, domainId: f.domainId, members } })).id); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{t("Name")}<input className="input" required autoFocus value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value, localPart: f.localPart || "" })} placeholder={t("Customer support")} /></label>
        <label className="muted">{t("Address")}<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={onAddr} placeholder="support" /></label>
        <div className="muted">{t("Members (you can change this later)")}</div>
        <PeoplePicker people={people} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
        <label className="muted">{t("Their access")}<AccessSelect value={f.access} onChange={(access) => setF({ ...f, access })} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{t(ACCESS_HELP[f.access])}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy}><Inbox {...I} />{t("Create")}</button></div>
      </form>
    </Modal>
  );
}

function SharedDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const toast = useToast();
  const people = usePeople();
  const [d, setD] = useState<Detail | null>(null);
  const [adding, setAdding] = useState(false);
  const base = `admin/shared-mailboxes/${id}`;
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<Detail>(base).then(setD, (e) => setLoadErr(errText(e))); }, [base]);
  useEffect(load, [load]);
  /** Resolves true when the change was made (errors are shown as a toast). */
  const run = async (fn: () => Promise<unknown>, ok: string): Promise<boolean> => { try { await fn(); toast({ text: ok }); load(); return true; } catch (e) { toast({ text: errText(e), kind: "error" }); return false; } };
  const memberIds = useMemo(() => new Set(d?.members.map((m) => m.userId) ?? []), [d]);
  if (loadErr && (!d)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} title={"Couldn't load the shared mailbox."} onBack={onBack} backLabel={t("All shared mailboxes")} />;
  if (!d) return <LoadingMail />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <div className="row"><button className="btn" onClick={onBack}><ArrowLeft {...I} />{t("All shared mailboxes")}</button><h2 style={{ margin: 0 }}>{d.displayName}</h2></div>
        <div className="row">
          <button className="btn" onClick={async () => { const name = await askPrompt(t("Name"), d.displayName, { title: t("Rename {address}", { address: d.address }) }); if (name?.trim()) void run(() => api(base, { method: "PATCH", body: { displayName: name.trim() } }), t("Renamed")); }}>{t("Rename")}</button>
          <button className="btn" onClick={async () => { const gb = await askPrompt(t("Storage quota in GB"), String(Math.round(d.quotaBytes / 1024 ** 3)), { title: t("Storage quota for {address}", { address: d.address }) }); if (gb && !(Number(gb) > 0)) { toast({ text: t("Enter a number of GB greater than 0") }); return; } if (gb && Number(gb) > 0) void run(() => api(base, { method: "PATCH", body: { quotaGb: Number(gb) } }), t("Quota updated")); }}>{t("Change quota")}</button>
          {d.disabled && <button className="btn btn-danger" onClick={async () => {
            const typed = await askPrompt(t("Delete {address} and all its mail for good? This can't be undone.\n\nType the address to confirm:", { address: d.address }), "", { title: t("Delete shared mailbox"), ok: t("Delete for good") });
            if (typed !== null) void api(base, { method: "DELETE", body: { confirm: typed } }).then(() => { toast({ text: t("Shared mailbox deleted") }); onBack(); }, (e) => toast({ text: errText(e), kind: "error" }));
          }}>{t("Delete for good")}</button>}
          <button className={d.disabled ? "btn btn-primary" : "btn btn-danger"} onClick={async () => { if (d.disabled || await askConfirm(t("Turn off {address}? It stops receiving mail (senders get a bounce) and members can no longer open it. Its mail is kept, and you can turn it back on.", { address: d.address }), { ok: "Turn off", danger: true })) void run(() => api(base, { method: "PATCH", body: { disabled: !d.disabled } }), d.disabled ? t("Turned on") : t("Turned off")); }}>{d.disabled ? t("Turn on") : t("Turn off")}</button>
        </div>
      </div>
      <div className="muted">{d.address} · {t("{used} of {quota} used", { used: formatSize(d.usedBytes), quota: formatSize(d.quotaBytes) })}{d.disabled ? ` · ${t("turned off")}` : ""}</div>
      <label className="row muted" style={{ fontSize: 12.5, margin: "8px 0", flexWrap: "wrap" }}>{t("Members who can send")}
        <select className="input" style={{ width: "auto" }} value={(d as { sendMode?: string }).sendMode ?? "as"} onChange={(e) => void run(() => api(base, { method: "PATCH", body: { sendMode: e.target.value } }), e.target.value === "on_behalf" ? t("Mail now shows who sent it") : t("Mail now comes from the mailbox only"))}>
          <option value="as">{t("send as {address}", { address: d.address })}</option>
          <option value="on_behalf">{t("send on behalf of {address} (recipients see who sent it)", { address: d.address })}</option>
        </select>
      </label>

      <div className="row" style={{ justifyContent: "space-between" }}><h3>{t("Members ({n})", { n: d.members.length })}</h3><button className="btn btn-primary" onClick={() => setAdding(true)}><UserPlus {...I} />{t("Add members")}</button></div>
      {d.members.length === 0 ? <EmptyState compact text={t("No one can open this mailbox yet. Add members to give them access.")} /> : (
        <table className="table">
          <thead><tr><th>{t("Person")}</th><th>{t("Access")}</th><th /></tr></thead>
          <tbody>{d.members.map((m) => (
            <tr key={m.userId} style={m.status !== "active" ? { opacity: 0.55 } : undefined}>
              <td><div>{m.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{m.email}{m.status !== "active" && ` · ${t(USER_STATUS[m.status] ?? m.status)}`}</div></td>
              <td><AccessSelect value={m.access} onChange={(access) => void run(() => api(`${base}/members/${m.userId}`, { method: "PATCH", body: { access } }), `${m.displayName}: ${t(ACCESS_LABEL[access])}`)} /></td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title={t("Remove")} onClick={async () => { if (await askConfirm(t("Remove {name}? They lose access right away.", { name: m.displayName }), { ok: "Remove", danger: true })) void run(() => api(`${base}/members/${m.userId}`, { method: "DELETE" }), t("Member removed")); }}><X size={15} /></button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <div className="muted" style={{ fontSize: 11.5 }}>{(Object.keys(ACCESS_LABEL) as Access[]).map((a) => <div key={a}><strong>{t(ACCESS_LABEL[a])}:</strong> {t(ACCESS_HELP[a])}</div>)}</div>
      {adding && <AddMembers people={people.filter((p) => !memberIds.has(p.id))} onClose={() => setAdding(false)}
        onAdd={(userIds, access) => void run(() => api(`${base}/members`, { body: { userIds, access } }), t(userIds.length === 1 ? "Added {n} member" : "Added {n} members", { n: userIds.length })).then((ok) => { if (ok) setAdding(false); })} />}
    </div>
  );
}

function AddMembers({ people, onClose, onAdd }: { people: ReturnType<typeof usePeople>; onClose: () => void; onAdd: (userIds: string[], access: Access) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [access, setAccess] = useState<Access>("delegate");
  useAdminDirty(selected.size > 0);
  return (
    <Modal title={t("Add members")} onClose={onClose} dirty={selected.size > 0}>
      <PeoplePicker people={people} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">{t("Access")}<AccessSelect value={access} onChange={setAccess} /></label>
      <div className="muted" style={{ fontSize: 11.5 }}>{t(ACCESS_HELP[access])}</div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAdd(people.filter((p) => selected.has(p.mailboxId!)).map((p) => p.id), access)}><UserPlus {...I} />{selected.size ? t("Add {n}", { n: selected.size }) : t("Add")}</button>
      </div>
    </Modal>
  );
}
