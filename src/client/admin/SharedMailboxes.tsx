"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Inbox, Plus, UserPlus, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { AddressInput, PeoplePicker, toggleIn, useDomains, usePeople } from "./GroupsAliases";
import { askConfirm, askPrompt } from "../apps/dialogs";
import { LoadError } from "./LoadError";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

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
  return <select className="input" style={{ width: "auto" }} value={value} onChange={(e) => onChange(e.target.value as Access)}>{(Object.keys(ACCESS_LABEL) as Access[]).map((a) => <option key={a} value={a}>{ACCESS_LABEL[a]}</option>)}</select>;
}

export function SharedMailboxesSection() {
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => { void api<Row[]>("admin/shared-mailboxes").then(setRows, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(() => { if (!open) load(); }, [open, load]);
  if (open) return <SharedDetail id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Shared mailboxes</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />Create shared mailbox</button></div>
      <div className="muted">A shared mailbox, such as support@ or sales@, has its own address, folders and storage. No one signs in to it; members open it from their own Mail, under Mailboxes. Unlike a group, which sends a copy to each member, everyone works on the same messages.</div>
      {!rows ? <LoadingMail /> : rows.length === 0 ? <div className="muted">No shared mailboxes yet.</div> : (
        <table className="table">
          <thead><tr><th>Mailbox</th><th className="num">Members</th><th>Storage</th><th>Status</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} style={{ cursor: "pointer", ...(r.disabled ? { opacity: 0.6 } : {}) }} onClick={() => setOpen(r.id)}>
              <td><button className="link-btn" onClick={() => setOpen(r.id)}>{r.displayName}</button><div className="muted" style={{ fontSize: 11.5 }}>{r.address}</div></td>
              <td className="num">{r.members}{r.senders > 0 && <div className="muted" style={{ fontSize: 11 }}>{r.senders} can send</div>}</td>
              <td className="muted">{formatSize(r.usedBytes)} / {formatSize(r.quotaBytes)}</td>
              <td>{r.disabled ? <span className="att-status">Turned off</span> : <span className="att-status accepted">Active</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {creating && <CreateShared onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpen(id); }} />}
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
  return (
    <Modal title="Create shared mailbox" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const members = people.filter((p) => selected.has(p.mailboxId!)).map((p) => ({ userId: p.id, access: f.access }));
        try { onCreated((await api<{ id: string }>("admin/shared-mailboxes", { body: { displayName: f.displayName, localPart: f.localPart, domainId: f.domainId, members } })).id); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Name<input className="input" required autoFocus value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value, localPart: f.localPart || "" })} placeholder="Customer support" /></label>
        <label className="muted">Address<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={onAddr} placeholder="support" /></label>
        <div className="muted">Members (you can change this later)</div>
        <PeoplePicker people={people} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
        <label className="muted">Their access<AccessSelect value={f.access} onChange={(access) => setF({ ...f, access })} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{ACCESS_HELP[f.access]}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}><Inbox {...I} />Create</button></div>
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
  const load = useCallback(() => { void api<Detail>(base).then(setD, (e) => setLoadErr(errText(e))); }, [base, toast]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  const memberIds = useMemo(() => new Set(d?.members.map((m) => m.userId) ?? []), [d]);
  if (loadErr && (!d)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d) return <LoadingMail />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <div className="row"><button className="btn" onClick={onBack}><ArrowLeft {...I} />All shared mailboxes</button><h2 style={{ margin: 0 }}>{d.displayName}</h2></div>
        <div className="row">
          <button className="btn" onClick={async () => { const name = await askPrompt("Name", d.displayName, { title: `Rename ${d.address}` }); if (name?.trim()) void run(() => api(base, { method: "PATCH", body: { displayName: name.trim() } }), "Renamed"); }}>Rename</button>
          <button className="btn" onClick={async () => { const gb = await askPrompt("Storage quota in GB", String(Math.round(d.quotaBytes / 1024 ** 3)), { title: `Storage quota for ${d.address}` }); if (gb && !(Number(gb) > 0)) { toast({ text: "Enter a number of GB greater than 0" }); return; } if (gb && Number(gb) > 0) void run(() => api(base, { method: "PATCH", body: { quotaGb: Number(gb) } }), "Quota updated"); }}>Change quota</button>
          {d.disabled && <button className="btn btn-danger" onClick={async () => {
            const typed = await askPrompt(`Delete ${d.address} and all its mail for good? This can't be undone.\n\nType the address to confirm:`, "", { title: "Delete shared mailbox", ok: "Delete for good" });
            if (typed !== null) void api(base, { method: "DELETE", body: { confirm: typed } }).then(() => { toast({ text: "Shared mailbox deleted" }); onBack(); }, (e) => toast({ text: errText(e), kind: "error" }));
          }}>Delete for good</button>}
          <button className={d.disabled ? "btn btn-primary" : "btn btn-danger"} onClick={async () => { if (d.disabled || await askConfirm(`Turn off ${d.address}? It stops receiving mail (senders get a bounce) and members can no longer open it. Its mail is kept, and you can turn it back on.`)) void run(() => api(base, { method: "PATCH", body: { disabled: !d.disabled } }), d.disabled ? "Turned on" : "Turned off"); }}>{d.disabled ? "Turn on" : "Turn off"}</button>
        </div>
      </div>
      <div className="muted">{d.address} · {formatSize(d.usedBytes)} of {formatSize(d.quotaBytes)} used{d.disabled ? " · turned off" : ""}</div>
      <label className="row muted" style={{ fontSize: 12.5, margin: "8px 0", flexWrap: "wrap" }}>Members who can send
        <select className="input" style={{ width: "auto" }} value={(d as { sendMode?: string }).sendMode ?? "as"} onChange={(e) => void run(() => api(base, { method: "PATCH", body: { sendMode: e.target.value } }), e.target.value === "on_behalf" ? "Mail now shows who sent it" : "Mail now comes from the mailbox only")}>
          <option value="as">send as {d.address}</option>
          <option value="on_behalf">send on behalf of {d.address} (recipients see who sent it)</option>
        </select>
      </label>

      <div className="row" style={{ justifyContent: "space-between" }}><h3>Members ({d.members.length})</h3><button className="btn btn-primary" onClick={() => setAdding(true)}><UserPlus {...I} />Add members</button></div>
      {d.members.length === 0 ? <div className="muted">No one can open this mailbox yet. Add members to give them access.</div> : (
        <table className="table">
          <thead><tr><th>Person</th><th>Access</th><th /></tr></thead>
          <tbody>{d.members.map((m) => (
            <tr key={m.userId} style={m.status !== "active" ? { opacity: 0.55 } : undefined}>
              <td><div>{m.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{m.email}{m.status !== "active" && ` · ${m.status}`}</div></td>
              <td><AccessSelect value={m.access} onChange={(access) => void run(() => api(`${base}/members/${m.userId}`, { method: "PATCH", body: { access } }), `${m.displayName}: ${ACCESS_LABEL[access]}`)} /></td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title="Remove" onClick={async () => { if (await askConfirm(`Remove ${m.displayName}? They lose access right away.`)) void run(() => api(`${base}/members/${m.userId}`, { method: "DELETE" }), "Member removed"); }}><X size={15} /></button></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <div className="muted" style={{ fontSize: 11.5 }}>{(Object.keys(ACCESS_LABEL) as Access[]).map((a) => <div key={a}><strong>{ACCESS_LABEL[a]}:</strong> {ACCESS_HELP[a]}</div>)}</div>
      {adding && <AddMembers people={people.filter((p) => !memberIds.has(p.id))} onClose={() => setAdding(false)}
        onAdd={(userIds, access) => void run(() => api(`${base}/members`, { body: { userIds, access } }), `Added ${userIds.length} member${userIds.length === 1 ? "" : "s"}`).then(() => setAdding(false))} />}
    </div>
  );
}

function AddMembers({ people, onClose, onAdd }: { people: ReturnType<typeof usePeople>; onClose: () => void; onAdd: (userIds: string[], access: Access) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [access, setAccess] = useState<Access>("delegate");
  return (
    <Modal title="Add members" onClose={onClose}>
      <PeoplePicker people={people} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">Access<AccessSelect value={access} onChange={setAccess} /></label>
      <div className="muted" style={{ fontSize: 11.5 }}>{ACCESS_HELP[access]}</div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAdd(people.filter((p) => selected.has(p.mailboxId!)).map((p) => p.id), access)}><UserPlus {...I} />Add {selected.size || ""}</button>
      </div>
    </Modal>
  );
}
