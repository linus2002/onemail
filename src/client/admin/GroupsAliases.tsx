"use client";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, AtSign, Plus, Trash2, UserPlus, UsersRound, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { askConfirm } from "../apps/dialogs";
import { LoadError } from "./LoadError";

const I = { size: 16, strokeWidth: 1.6 } as const;
interface DomainOpt { id: string; name: string; isPrimary: boolean; verifiedAt: string | null }
export interface AliasUser { id: string; email: string; displayName: string; status: "active" | "suspended" | "deleted"; mailboxId: string | null; aliases: string[] }
type Access = "public" | "org" | "members" | "moderators";
interface Group { id: string; name: string; address: string; description: string; access: Access; members: number; moderators: number; createdAt: string; policyId?: string | null; requireMfa?: boolean; spamThreshold?: number | null; provisionedBy?: "scim" | "directory" | null }
interface Member { mailboxId: string; address: string; displayName: string; disabled: boolean; role: "moderator" | "member"; addedAt: string }

export const ACCESS: Record<Access, string> = {
  public: "Anyone, including people outside the organization",
  org: "Anyone in the organization",
  members: "Group members only",
  moderators: "Moderators only",
};

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

export function useDomains() {
  const [domains, setDomains] = useState<DomainOpt[]>([]);
  const toast = useToast();
  useEffect(() => { void api<DomainOpt[]>("admin/domains").then(setDomains, (e) => toast({ text: `Couldn't load domains: ${errText(e)}`, kind: "error" })); }, [toast]);
  return domains;
}

export function AddressInput({ domains, localPart, domainId, onChange, placeholder }: { domains: DomainOpt[]; localPart: string; domainId: string; onChange: (v: { localPart?: string; domainId?: string }) => void; placeholder: string }) {
  useEffect(() => { if (!domainId && domains.length) onChange({ domainId: domains.find((d) => d.isPrimary)?.id ?? domains[0]!.id }); }, [domains, domainId, onChange]);
  return (
    <div className="row">
      <input className="input" required placeholder={placeholder} value={localPart} onChange={(e) => onChange({ localPart: e.target.value })} />
      <span className="muted">@</span>
      <select className="input" value={domainId} onChange={(e) => onChange({ domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select>
    </div>
  );
}

// ================================================================ aliases
export function AliasesModal({ user, onClose, onChanged }: { user: AliasUser; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const domains = useDomains();
  const [aliases, setAliases] = useState(user.aliases);
  const [f, setF] = useState({ localPart: "", domainId: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const patch = useCallback((v: { localPart?: string; domainId?: string }) => setF((x) => ({ ...x, ...v })), []);

  async function add(e: React.FormEvent) {
    e.preventDefault(); setError(null); setBusy(true);
    try {
      const r = await api<{ address: string }>(`admin/users/${user.id}/aliases`, { body: f });
      setAliases((a) => [...a, r.address].sort()); setF((x) => ({ ...x, localPart: "" })); onChanged();
      toast({ text: `Added ${r.address}` });
    } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  }
  async function remove(address: string) {
    if (!await askConfirm(`Remove ${address}? Mail sent to it will no longer arrive.`)) return;
    try {
      await api(`admin/users/${user.id}/aliases/${encodeURIComponent(address)}`, { method: "DELETE" });
      setAliases((a) => a.filter((x) => x !== address)); onChanged(); toast({ text: `Removed ${address}` });
    } catch (err) { toast({ text: errText(err), kind: "error" }); }
  }

  return (
    <Modal title={`Email aliases for ${user.displayName}`} onClose={onClose}>
      <div className="muted" style={{ fontSize: 12 }}>Mail sent to an alias arrives in {user.email}. {user.displayName.split(" ")[0]} can also choose the alias in the From field when writing mail.</div>
      {aliases.length === 0 ? <div className="muted">No aliases yet.</div> : (
        <table className="table"><tbody>
          {aliases.map((a) => <tr key={a}><td>{a}</td><td style={{ width: 1 }}><button className="icon-btn sm" title="Remove alias" aria-label={`Remove ${a}`} onClick={() => void remove(a)}><Trash2 {...I} /></button></td></tr>)}
        </tbody></table>
      )}
      <form style={{ display: "grid", gap: 8 }} onSubmit={add}>
        <label className="muted">New alias<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={patch} placeholder="sales" /></label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Done</button><button className="btn btn-primary" disabled={busy}><Plus {...I} />Add alias</button></div>
      </form>
    </Modal>
  );
}

export function AliasesSection() {
  const [users, setUsers] = useState<AliasUser[]>([]);
  const [editing, setEditing] = useState<AliasUser | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { setLoadErr(null); void api<AliasUser[]>("admin/users").then((u) => setUsers(u.filter((x) => x.status !== "deleted" && x.mailboxId)), (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <div className="admin-page">
      <h2>Email aliases</h2>
      <div className="muted">An alias is an extra address for a user, such as sales@ or info@. Mail sent to it arrives in their mailbox, and they can send from it. To deliver one address to several people, create a group instead.</div>
      {loadErr && <LoadError error={loadErr} onRetry={load} what="the user list" />}
      <table className="table">
        <thead><tr><th>User</th><th>Aliases</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.email}</div></td>
              <td>{u.aliases.length ? u.aliases.map((a) => <span key={a} className="tag-pill">{a}</span>) : <span className="muted">None</span>}</td>
              <td style={{ width: 1 }}><button className="btn" onClick={() => setEditing(u)}><AtSign {...I} />Manage</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && <AliasesModal user={editing} onClose={() => setEditing(null)} onChanged={load} />}
    </div>
  );
}

// ================================================================ groups
export function GroupsSection() {
  const toast = useToast();
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const load = useCallback(() => { void api<Group[]>("admin/groups").then(setGroups, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);

  if (openId) return <GroupDetail id={openId} onBack={() => { setOpenId(null); load(); }} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Groups</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />Create group</button></div>
      <div className="muted">A group has one email address, such as team@, that delivers each message to every member.</div>
      {!groups ? <LoadingMail /> : groups.length === 0 ? <div className="empty">No groups yet.</div> : (
        <table className="table">
          <thead><tr><th>Group</th><th>Who can send</th><th>Members</th><th /></tr></thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id}>
                <td><div>{g.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{g.address}</div></td>
                <td className="muted">{ACCESS[g.access]}</td>
                <td>{g.members}{g.moderators > 0 && <span className="muted"> ({g.moderators} moderator{g.moderators === 1 ? "" : "s"})</span>}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={() => setOpenId(g.id)}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && <CreateGroupModal onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); }} />}
    </div>
  );
}

export function usePeople() {
  const [people, setPeople] = useState<AliasUser[]>([]);
  const toast = useToast();
  useEffect(() => { void api<AliasUser[]>("admin/users").then((u) => setPeople(u.filter((x) => x.status === "active" && x.mailboxId)), (e) => toast({ text: `Couldn't load people: ${errText(e)}`, kind: "error" })); }, [toast]);
  return people;
}

export function PeoplePicker({ people, exclude, selected, onToggle }: { people: AliasUser[]; exclude?: Set<string>; selected: Set<string>; onToggle: (mailboxId: string) => void }) {
  const [q, setQ] = useState("");
  const list = people.filter((p) => !exclude?.has(p.mailboxId!) && (!q || `${p.displayName} ${p.email}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <input className="input" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="picker-list">
        {list.length === 0 && <div className="muted" style={{ padding: 8 }}>No one else to add.</div>}
        {list.map((p) => (
          <label key={p.mailboxId} className="picker-row">
            <input type="checkbox" className="check" checked={selected.has(p.mailboxId!)} onChange={() => onToggle(p.mailboxId!)} />
            <span>{p.displayName}<span className="muted" style={{ fontSize: 11.5 }}> · {p.email}</span></span>
          </label>
        ))}
      </div>
    </div>
  );
}

export function toggleIn(set: Set<string>, id: string) {
  const next = new Set(set);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}

function CreateGroupModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const domains = useDomains();
  const people = usePeople();
  const [f, setF] = useState({ name: "", localPart: "", domainId: "", description: "", access: "org" as Access });
  const [members, setMembers] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const patch = useCallback((v: { localPart?: string; domainId?: string }) => setF((x) => ({ ...x, ...v })), []);
  return (
    <Modal title="Create group" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        try { const g = await api<{ id: string }>("admin/groups", { body: { ...f, memberMailboxIds: [...members] } }); onCreated(g.id); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Group name<input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Sales team" autoFocus /></label>
        <label className="muted">Group email address<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={patch} placeholder="sales" /></label>
        <label className="muted">Description (optional)<input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <label className="muted">Who can send to this group<select className="input" value={f.access} onChange={(e) => setF({ ...f, access: e.target.value as Access })}>
          {(Object.keys(ACCESS) as Access[]).map((k) => <option key={k} value={k}>{ACCESS[k]}</option>)}</select></label>
        <div className="muted">Members ({members.size} selected)</div>
        <PeoplePicker people={people} selected={members} onToggle={(id) => setMembers((s) => toggleIn(s, id))} />
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}><UsersRound {...I} />Create group</button></div>
      </form>
    </Modal>
  );
}

/** Policies for the group's members (server: mail/group-policy.ts). Each part needs that area's admin permission. */
function GroupPolicies({ g, onSaved }: { g: Group; onSaved: () => void }) {
  const toast = useToast();
  const [policies, setPolicies] = useState<{ id: string; name: string; isDefault: boolean }[]>([]);
  const [f, setF] = useState({ policyId: g.policyId ?? "", requireMfa: Boolean(g.requireMfa), spam: g.spamThreshold === null || g.spamThreshold === undefined ? "" : String(g.spamThreshold) });
  useEffect(() => { void api<{ id: string; name: string; isDefault: boolean }[]>("admin/mail-policies").then(setPolicies, () => undefined); }, []);
  const dirty = f.policyId !== (g.policyId ?? "") || f.requireMfa !== Boolean(g.requireMfa) || f.spam !== (g.spamThreshold === null || g.spamThreshold === undefined ? "" : String(g.spamThreshold));
  const save = async () => {
    try {
      await api(`admin/groups/${g.id}/policies`, { method: "PUT", body: { policyId: f.policyId || null, requireMfa: f.requireMfa, spamThreshold: f.spam === "" ? null : Number(f.spam) } });
      toast({ text: "Group policies saved" }); onSaved();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div className="admin-card">
      <strong>Policies for members</strong>
      <label className="muted">Mail policy
        <select className="input" value={f.policyId} onChange={(e) => setF({ ...f, policyId: e.target.value })}>
          <option value="">No group policy (members keep their own, or the default)</option>
          {policies.filter((p) => !p.isDefault).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <span style={{ fontSize: 11.5 }}>Applies to members who have no policy assigned to them personally. Someone in several groups gets the policy listed first under Mail policies.</span>
      </label>
      <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.requireMfa} onChange={(e) => setF({ ...f, requireMfa: e.target.checked })} />Require two-factor authentication for members
      </label>
      <span className="muted" style={{ fontSize: 11.5, marginTop: -6 }}>Members without it are asked to set it up the next time they open Mail, even if the organization doesn&apos;t require it for everyone.</span>
      <label className="muted">Spam threshold for members&apos; incoming mail
        <input className="input" type="number" min={1} max={30} step={0.5} style={{ width: 120 }} placeholder="Organization's" value={f.spam} onChange={(e) => setF({ ...f, spam: e.target.value })} />
        <span style={{ fontSize: 11.5 }}>Lower catches more as spam. Empty uses the organization&apos;s (Spam control). In several groups, the lowest applies.</span>
      </label>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" disabled={!dirty} onClick={() => void save()}>Save policies</button></div>
    </div>
  );
}

function GroupDetail({ id, onBack }: { id: string; onBack: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [g, setG] = useState<(Group & { members: Member[] }) | null>(null);
  const [edit, setEdit] = useState({ name: "", description: "", access: "org" as Access });
  const [adding, setAdding] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<Group & { members: Member[] }>(`admin/groups/${id}`).then((r) => { setG(r); setEdit({ name: r.name, description: r.description, access: r.access }); }, (e) => setLoadErr(errText(e)));
  }, [id, toast]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  if (loadErr && (!g)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!g) return <LoadingMail />;
  const dirty = edit.name !== g.name || edit.description !== g.description || edit.access !== g.access;

  return (
    <div className="admin-page">
      <div className="row"><button className="btn btn-ghost" onClick={onBack}><ArrowLeft {...I} />All groups</button></div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div><h2>{g.name}</h2><div className="muted">{g.address}</div></div>
        <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Delete the group ${g.address}? Mail sent to it will be rejected.`)) void api(`admin/groups/${g.id}`, { method: "DELETE" }).then(() => { toast({ text: "Group deleted" }); onBack(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 {...I} />Delete group</button>
      </div>

      <form className="admin-card" onSubmit={(e) => { e.preventDefault(); void run(() => api(`admin/groups/${g.id}`, { method: "PATCH", body: edit }), "Group updated"); }}>
        <label className="muted">Group name<input className="input" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
        <label className="muted">Description<input className="input" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
        <label className="muted">Who can send to this group<select className="input" value={edit.access} onChange={(e) => setEdit({ ...edit, access: e.target.value as Access })}>
          {(Object.keys(ACCESS) as Access[]).map((k) => <option key={k} value={k}>{ACCESS[k]}</option>)}</select></label>
        <div className="muted" style={{ fontSize: 11.5 }}>Senders who are not allowed get their message returned with an explanation. Settings other than the first option only accept mail sent from this organization's accounts.</div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" disabled={!dirty}>Save changes</button></div>
      </form>

      {g.provisionedBy && <div className="banner">This group is managed by {g.provisionedBy === "scim" ? "your identity provider (SCIM)" : "directory sync"}: its name and members follow that source, and members added here are removed at the next sync. Address, sending rules and policies can be changed here.</div>}
      <GroupPolicies g={g} onSaved={load} />

      <div className="row" style={{ justifyContent: "space-between" }}><h3>Members ({g.members.length})</h3><button className="btn" onClick={() => setAdding(true)}><UserPlus {...I} />Add members</button></div>
      {g.members.length === 0 ? <div className="muted">This group has no members, so mail sent to it is not delivered to anyone yet.</div> : (
        <table className="table">
          <thead><tr><th>Name</th><th>Role</th><th /></tr></thead>
          <tbody>
            {g.members.map((m) => (
              <tr key={m.mailboxId} style={m.disabled ? { opacity: 0.55 } : undefined}>
                <td><div>{m.displayName}{m.disabled && <span className="muted"> (mailbox disabled)</span>}</div><div className="muted" style={{ fontSize: 11.5 }}>{m.address}</div></td>
                <td>{m.role === "moderator" ? "Moderator" : "Member"}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  m.role === "member" ? { label: "Make moderator", onClick: () => void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "PATCH", body: { role: "moderator" } }), "Role updated") }
                    : { label: "Make regular member", onClick: () => void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "PATCH", body: { role: "member" } }), "Role updated") },
                  { divider: true, label: "" },
                  { label: "Remove from group", danger: true, onClick: () => void askConfirm("Remove this member from the group? They stop getting the group's mail.", { title: "Remove member", ok: "Remove", danger: true }).then((yes) => { if (yes) void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "DELETE" }), "Member removed"); }) },
                ])}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <GroupExtras groupId={g.id} />
      {adding && <AddMembersModal people={people} existing={new Set(g.members.map((m) => m.mailboxId))} onClose={() => setAdding(false)}
        onAdd={(ids, role) => void run(() => api(`admin/groups/${g.id}/members`, { body: { mailboxIds: ids, role } }), `Added ${ids.length} member${ids.length === 1 ? "" : "s"}`).then(() => setAdding(false))} />}
      {menu.node}
    </div>
  );
}

function AddMembersModal({ people, existing, onClose, onAdd }: { people: AliasUser[]; existing: Set<string>; onClose: () => void; onAdd: (ids: string[], role: "moderator" | "member") => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [role, setRole] = useState<"moderator" | "member">("member");
  return (
    <Modal title="Add members" onClose={onClose}>
      <PeoplePicker people={people} exclude={existing} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">Add as<select className="input" value={role} onChange={(e) => setRole(e.target.value as "moderator" | "member")}><option value="member">Member</option><option value="moderator">Moderator</option></select></label>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}><X {...I} />Cancel</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAdd([...selected], role)}><UserPlus {...I} />Add {selected.size || ""}</button>
      </div>
    </Modal>
  );
}

/** Moderation, members outside the organization, and groups inside this group. */
function GroupExtras({ groupId }: { groupId: string }) {
  const toast = useToast();
  const [x, setX] = useState<{ moderated: boolean; external: string[]; groups: { id: string; name: string; address: string }[] } | null>(null);
  const [all, setAll] = useState<{ id: string; name: string; address: string; archive?: boolean; archived?: number; calendarAccess?: "view" | "edit" | null }[]>([]);
  const [email, setEmail] = useState("");
  const [pick, setPick] = useState("");
  const load = () => api<NonNullable<typeof x>>(`admin/groups/${groupId}/extras`).then(setX, (e) => toast({ text: errText(e), kind: "error" }));
  const loadAll = () => api<typeof all>("admin/groups").then(setAll, (e) => toast({ text: errText(e), kind: "error" }));
  useEffect(() => { void load(); void loadAll(); }, [groupId]); // eslint-disable-line react-hooks/exhaustive-deps
  const me = all.find((c) => c.id === groupId);
  const setCalendar = async (access: "off" | "view" | "edit") => {
    if (access === "off" && !await askConfirm("Turn the group calendar off? Members stop seeing it; its events are kept and come back if you turn it on again.")) return;
    try { await api(`admin/groups/${groupId}/calendar`, { method: "PUT", body: { access } }); toast({ text: access === "off" ? "Group calendar turned off" : "Group calendar saved" }); await loadAll(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const setArchive = async (enabled: boolean) => {
    if (!enabled && !await askConfirm("Stop keeping the archive? Members lose access to it; the mail already kept isn't deleted, and turning the archive on again brings it back.")) return;
    try { await api(`admin/groups/${groupId}/archive`, { method: "PUT", body: { enabled } }); toast({ text: enabled ? "The group now keeps an archive" : "Archive turned off" }); await loadAll(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const patch = async (body: Record<string, unknown>, ok: string) => { try { setX(await api(`admin/groups/${groupId}/extras`, { method: "PATCH", body })); toast({ text: ok }); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  if (!x) return null;
  return (
    <div className="admin-card" style={{ marginTop: 16 }}>
      <label className="row"><input type="checkbox" checked={x.moderated} onChange={(e) => void patch({ moderated: e.target.checked }, e.target.checked ? "Mail now needs a moderator's approval" : "Moderation turned off")} />
        Moderated: mail from anyone but a moderator waits for approval (moderators approve it in Settings → Group moderation)</label>
      {me && <label className="row"><input type="checkbox" checked={Boolean(me.archive)} onChange={(e) => void setArchive(e.target.checked)} />
        Keep an archive: every message sent to the group is kept, and members (also those who join later) can read it in Mail under Mailboxes{me.archive ? ` · ${me.archived ?? 0} messages kept` : ""}</label>}
      {me && <label className="row" style={{ alignItems: "center", flexWrap: "wrap" }}>Group calendar
        <select className="input" style={{ width: "auto" }} value={me.calendarAccess ?? "off"} onChange={(e) => void setCalendar(e.target.value as "off" | "view" | "edit")}>
          <option value="off">Off</option><option value="edit">Members add and change events</option><option value="view">Members view; moderators change events</option>
        </select>
        <span className="muted" style={{ fontSize: 11.5 }}>Shown in every member&apos;s Calendar (also members of groups inside this one).</span></label>}
      <h4 style={{ margin: "12px 0 4px" }}>Members outside the organization</h4>
      {x.external.length === 0 && <div className="muted">None.</div>}
      {x.external.map((e) => <div key={e} className="row" style={{ justifyContent: "space-between" }}><span>{e}</span><button className="btn btn-ghost" onClick={() => void patch({ removeExternal: [e] }, "Removed")}>Remove</button></div>)}
      <form className="row" onSubmit={(ev) => { ev.preventDefault(); if (email.trim()) void patch({ addExternal: [email.trim()] }, "Added").then(() => setEmail("")); }}>
        <input className="input" type="email" placeholder="someone@partner.example" value={email} onChange={(e) => setEmail(e.target.value)} /><button className="btn">Add</button>
      </form>
      <h4 style={{ margin: "12px 0 4px" }}>Groups inside this group</h4>
      {x.groups.length === 0 && <div className="muted">None.</div>}
      {x.groups.map((c) => <div key={c.id} className="row" style={{ justifyContent: "space-between" }}><span>{c.name} <span className="muted">{c.address}</span></span><button className="btn btn-ghost" onClick={() => void patch({ removeGroups: [c.id] }, "Removed")}>Remove</button></div>)}
      <div className="row">
        <select className="input" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">Choose a group…</option>
          {all.filter((c) => c.id !== groupId && !x.groups.some((y) => y.id === c.id)).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.address})</option>)}
        </select>
        <button className="btn" disabled={!pick} onClick={() => void patch({ addGroups: [pick] }, "Group added").then(() => setPick(""))}>Add group</button>
      </div>
    </div>
  );
}
