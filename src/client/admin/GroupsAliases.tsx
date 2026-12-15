"use client";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, AtSign, Plus, Trash2, UserPlus, UsersRound, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { askConfirm } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { useUrlParam } from "./urlParam";
import { confirmLeave, useAdminDirty } from "./dirty";
import { TableScroll, usePaged } from "./listTools";
import { t } from "../i18n";
import { EmptyState } from "./EmptyState";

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
  useEffect(() => { void api<DomainOpt[]>("admin/domains").then(setDomains, (e) => toast({ text: t("Couldn't load domains: {error}", { error: errText(e) }), kind: "error" })); }, [toast]);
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
      toast({ text: t("Added {address}", { address: r.address }) });
    } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  }
  async function remove(address: string) {
    if (!await askConfirm(t("Remove {address}? Mail sent to it will no longer arrive.", { address }), { ok: "Remove", danger: true })) return;
    try {
      await api(`admin/users/${user.id}/aliases/${encodeURIComponent(address)}`, { method: "DELETE" });
      setAliases((a) => a.filter((x) => x !== address)); onChanged(); toast({ text: t("Removed {address}", { address }) });
    } catch (err) { toast({ text: errText(err), kind: "error" }); }
  }

  useAdminDirty(Boolean(f.localPart.trim()) && !busy);
  return (
    <Modal title={t("Email aliases for {name}", { name: user.displayName })} onClose={onClose} dirty={Boolean(f.localPart.trim()) && !busy}>
      <div className="muted" style={{ fontSize: 12 }}>{t("Mail sent to an alias arrives in {email}. {name} can also choose the alias in the From field when writing mail.", { email: user.email, name: user.displayName.split(" ")[0] ?? "" })}</div>
      {aliases.length === 0 ? <EmptyState text={t("No aliases yet.")} /> : (
        <table className="table"><tbody>
          {aliases.map((a) => <tr key={a}><td>{a}</td><td style={{ width: 1 }}><button className="icon-btn sm" title={t("Remove alias")} aria-label={t("Remove {address}", { address: a })} onClick={() => void remove(a)}><Trash2 {...I} /></button></td></tr>)}
        </tbody></table>
      )}
      <form style={{ display: "grid", gap: 8 }} onSubmit={add}>
        <label className="muted">{t("New alias")}<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={patch} placeholder="sales" /></label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Done")}</button><button className="btn btn-primary" disabled={busy}><Plus {...I} />{t("Add alias")}</button></div>
      </form>
    </Modal>
  );
}

export function AliasesSection() {
  const [users, setUsers] = useState<AliasUser[] | null>(null);
  const [editing, setEditing] = useState<AliasUser | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "with" | "without">("all");
  const needle = q.trim().toLowerCase();
  const filtered = (users ?? []).filter((u) => (only === "all" || (only === "with") === (u.aliases.length > 0)) && (!needle || [u.displayName, u.email, ...u.aliases].join(" ").toLowerCase().includes(needle)));
  const { rows, pager } = usePaged(filtered, `${needle}|${only}`);
  const load = useCallback(() => { setLoadErr(null); void api<AliasUser[]>("admin/users").then((u) => setUsers(u.filter((x) => x.status !== "deleted" && x.mailboxId)), (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <div className="admin-page">
      <h2>{t("Email aliases")}</h2>
      <div className="muted">{t("An alias is an extra address for a user, such as sales@ or info@. Mail sent to it arrives in their mailbox, and they can send from it. To deliver one address to several people, create a group instead.")}</div>
      {loadErr && <LoadError error={loadErr} onRetry={load} what="the user list" />}
      {!users && !loadErr && <LoadingMail />}
      {users && <>
      <div className="row admin-filters">
        <input className="input" type="search" placeholder={t("Search by name or address")} aria-label={t("Search users")} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" aria-label={t("Show")} value={only} onChange={(e) => setOnly(e.target.value as typeof only)}>
          <option value="all">{t("Everyone")}</option><option value="with">{t("People with aliases")}</option><option value="without">{t("People without aliases")}</option>
        </select>
      </div>
      <TableScroll><table className="table">
        <thead><tr><th>{t("User")}</th><th>{t("Aliases")}</th><th /></tr></thead>
        <tbody>
          {filtered.length === 0 && <tr><td colSpan={3}>{needle || only !== "all" ? <EmptyState compact kind="search" text={t("No one matches the search or filters.")} /> : <EmptyState compact text={t("No one has a mailbox yet.")} />}</td></tr>}
          {rows.map((u) => (
            <tr key={u.id}>
              <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.email}</div></td>
              <td>{u.aliases.length ? u.aliases.map((a) => <span key={a} className="tag-pill">{a}</span>) : <span className="muted">{t("None")}</span>}</td>
              <td style={{ width: 1 }}><button className="btn" onClick={() => setEditing(u)}><AtSign {...I} />{t("Manage")}</button></td>
            </tr>
          ))}
        </tbody>
      </table></TableScroll>
      {pager}
      </>}
      {editing && <AliasesModal user={editing} onClose={() => setEditing(null)} onChanged={load} />}
    </div>
  );
}

// ================================================================ groups
export function GroupsSection() {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // The open group lives in the URL (?section=groups&id=…), like the other sections' detail views.
  const [openId, setOpenId] = useUrlParam("id");
  const load = useCallback(() => { setError(null); void api<Group[]>("admin/groups").then(setGroups, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);

  if (openId) return <GroupDetail id={openId} onBack={() => { void confirmLeave().then((ok) => { if (ok) { setOpenId(null); load(); } }); }} onDeleted={() => { setOpenId(null); load(); }} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{t("Groups")}</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />{t("Create group")}</button></div>
      <div className="muted">{t("A group has one email address, such as team@, that delivers each message to every member.")}</div>
      {error ? <LoadError error={error} onRetry={load} what="the groups" /> : !groups ? <LoadingMail /> : groups.length === 0 ? <EmptyState text={t("No groups yet.")} /> : (
        <TableScroll><table className="table">
          <thead><tr><th>{t("Group")}</th><th>{t("Who can send")}</th><th>{t("Members")}</th><th /></tr></thead>
          <tbody>
            {groups.map((g) => (
              <tr key={g.id}>
                <td><div>{g.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{g.address}</div></td>
                <td className="muted">{t(ACCESS[g.access])}</td>
                <td>{g.members}{g.moderators > 0 && <span className="muted"> {t(g.moderators === 1 ? "({n} moderator)" : "({n} moderators)", { n: g.moderators })}</span>}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={() => setOpenId(g.id)}>{t("Manage")}</button></td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
      {creating && <CreateGroupModal onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); }} />}
    </div>
  );
}

export function usePeople() {
  const [people, setPeople] = useState<AliasUser[]>([]);
  const toast = useToast();
  useEffect(() => { void api<AliasUser[]>("admin/users").then((u) => setPeople(u.filter((x) => x.status === "active" && x.mailboxId)), (e) => toast({ text: t("Couldn't load people: {error}", { error: errText(e) }), kind: "error" })); }, [toast]);
  return people;
}

export function PeoplePicker({ people, exclude, selected, onToggle }: { people: AliasUser[]; exclude?: Set<string>; selected: Set<string>; onToggle: (mailboxId: string) => void }) {
  const [q, setQ] = useState("");
  const list = people.filter((p) => !exclude?.has(p.mailboxId!) && (!q || `${p.displayName} ${p.email}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <input className="input" placeholder={t("Search people")} value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="picker-list">
        {list.length === 0 && <div className="muted" style={{ padding: 8 }}>{t("No one else to add.")}</div>}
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
  const dirty = Boolean(f.name.trim() || f.localPart.trim() || f.description.trim()) || f.access !== "org" || members.size > 0;
  useAdminDirty(dirty && !busy);
  return (
    <Modal title={t("Create group")} onClose={onClose} dirty={dirty && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        try { const g = await api<{ id: string }>("admin/groups", { body: { ...f, memberMailboxIds: [...members] } }); onCreated(g.id); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{t("Group name")}<input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("Sales team")} autoFocus /></label>
        <label className="muted">{t("Group email address")}<AddressInput domains={domains} localPart={f.localPart} domainId={f.domainId} onChange={patch} placeholder="sales" /></label>
        <label className="muted">{t("Description (optional)")}<input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <label className="muted">{t("Who can send to this group")}<select className="input" value={f.access} onChange={(e) => setF({ ...f, access: e.target.value as Access })}>
          {(Object.keys(ACCESS) as Access[]).map((k) => <option key={k} value={k}>{t(ACCESS[k])}</option>)}</select></label>
        <div className="muted">{t("Members ({n} selected)", { n: members.size })}</div>
        <PeoplePicker people={people} selected={members} onToggle={(id) => setMembers((s) => toggleIn(s, id))} />
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy}><UsersRound {...I} />{t("Create group")}</button></div>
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
  useAdminDirty(dirty);
  const save = async () => {
    try {
      await api(`admin/groups/${g.id}/policies`, { method: "PUT", body: { policyId: f.policyId || null, requireMfa: f.requireMfa, spamThreshold: f.spam === "" ? null : Number(f.spam) } });
      toast({ text: t("Group policies saved") }); onSaved();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div className="admin-card">
      <strong>{t("Policies for members")}</strong>
      <label className="muted">{t("Mail policy")}
        <select className="input" value={f.policyId} onChange={(e) => setF({ ...f, policyId: e.target.value })}>
          <option value="">{t("No group policy (members keep their own, or the default)")}</option>
          {policies.filter((p) => !p.isDefault).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <span style={{ fontSize: 11.5 }}>{t("Applies to members who have no policy assigned to them personally. Someone in several groups gets the policy listed first under Mail policies.")}</span>
      </label>
      <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.requireMfa} onChange={(e) => setF({ ...f, requireMfa: e.target.checked })} />{t("Require two-factor authentication for members")}
      </label>
      <span className="muted" style={{ fontSize: 11.5, marginTop: -6 }}>{t("Members without it are asked to set it up the next time they open Mail, even if the organization doesn't require it for everyone.")}</span>
      <label className="muted">{t("Spam threshold for members' incoming mail")}
        <input className="input" type="number" min={1} max={30} step={0.5} style={{ width: 120 }} placeholder={t("Organization's")} value={f.spam} onChange={(e) => setF({ ...f, spam: e.target.value })} />
        <span style={{ fontSize: 11.5 }}>{t("Lower catches more as spam. Empty uses the organization's (Spam control). In several groups, the lowest applies.")}</span>
      </label>
      <div className="row" style={{ justifyContent: "flex-end" }}>{dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}<button className="btn btn-primary" disabled={!dirty} onClick={() => void save()}>{t("Save policies")}</button></div>
    </div>
  );
}

function GroupDetail({ id, onBack, onDeleted }: { id: string; onBack: () => void; onDeleted: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [g, setG] = useState<(Group & { members: Member[] }) | null>(null);
  const [edit, setEdit] = useState({ name: "", description: "", access: "org" as Access });
  const [adding, setAdding] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<Group & { members: Member[] }>(`admin/groups/${id}`).then((r) => { setG(r); setEdit({ name: r.name, description: r.description, access: r.access }); }, (e) => setLoadErr(errText(e)));
  }, [id]);
  useEffect(load, [load]);
  /** Resolves true when the change was made (errors are shown as a toast). */
  const run = async (fn: () => Promise<unknown>, ok: string): Promise<boolean> => { try { await fn(); toast({ text: ok }); load(); return true; } catch (e) { toast({ text: errText(e), kind: "error" }); return false; } };
  const dirty = g ? edit.name !== g.name || edit.description !== g.description || edit.access !== g.access : false;
  useAdminDirty(dirty);
  if (loadErr && (!g)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} what="the group" onBack={onBack} backLabel={t("All groups")} />;
  if (!g) return <LoadingMail />;

  return (
    <div className="admin-page">
      <div className="row"><button className="btn btn-ghost" onClick={onBack}><ArrowLeft {...I} />{t("All groups")}</button></div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div><h2>{g.name}</h2><div className="muted">{g.address}</div></div>
        <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete the group {address}? Mail sent to it will be rejected.", { address: g.address }), { ok: "Delete group", danger: true })) void api(`admin/groups/${g.id}`, { method: "DELETE" }).then(() => { toast({ text: t("Group deleted") }); onDeleted(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 {...I} />{t("Delete group")}</button>
      </div>

      <form className="admin-card" onSubmit={(e) => { e.preventDefault(); void run(() => api(`admin/groups/${g.id}`, { method: "PATCH", body: edit }), t("Group updated")); }}>
        <label className="muted">{t("Group name")}<input className="input" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
        <label className="muted">{t("Description")}<input className="input" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
        <label className="muted">{t("Who can send to this group")}<select className="input" value={edit.access} onChange={(e) => setEdit({ ...edit, access: e.target.value as Access })}>
          {(Object.keys(ACCESS) as Access[]).map((k) => <option key={k} value={k}>{t(ACCESS[k])}</option>)}</select></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Senders who are not allowed get their message returned with an explanation. Settings other than the first option only accept mail sent from this organization's accounts.")}</div>
        <div className="row" style={{ justifyContent: "flex-end" }}>{dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}<button className="btn btn-primary" disabled={!dirty}>{t("Save changes")}</button></div>
      </form>

      {g.provisionedBy && <div className="banner">{g.provisionedBy === "scim"
        ? t("This group is managed by your identity provider (SCIM): its name and members follow that source, and members added here are removed at the next sync. Address, sending rules and policies can be changed here.")
        : t("This group is managed by directory sync: its name and members follow that source, and members added here are removed at the next sync. Address, sending rules and policies can be changed here.")}</div>}
      <GroupPolicies g={g} onSaved={load} />

      <div className="row" style={{ justifyContent: "space-between" }}><h3>{t("Members ({n})", { n: g.members.length })}</h3><button className="btn" onClick={() => setAdding(true)}><UserPlus {...I} />{t("Add members")}</button></div>
      {g.members.length === 0 ? <div className="muted">{t("This group has no members, so mail sent to it is not delivered to anyone yet.")}</div> : (
        <TableScroll><table className="table">
          <thead><tr><th>{t("Name")}</th><th>{t("Role")}</th><th /></tr></thead>
          <tbody>
            {g.members.map((m) => (
              <tr key={m.mailboxId} style={m.disabled ? { opacity: 0.55 } : undefined}>
                <td><div>{m.displayName}{m.disabled && <span className="muted"> {t("(mailbox disabled)")}</span>}</div><div className="muted" style={{ fontSize: 11.5 }}>{m.address}</div></td>
                <td>{m.role === "moderator" ? t("Moderator") : t("Member")}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  m.role === "member" ? { label: t("Make moderator"), onClick: () => void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "PATCH", body: { role: "moderator" } }), t("Role updated")) }
                    : { label: t("Make regular member"), onClick: () => void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "PATCH", body: { role: "member" } }), t("Role updated")) },
                  { divider: true, label: "" },
                  { label: t("Remove from group"), danger: true, onClick: () => void askConfirm(t("Remove this member from the group? They stop getting the group's mail."), { title: t("Remove member"), ok: t("Remove"), danger: true }).then((yes) => { if (yes) void run(() => api(`admin/groups/${g.id}/members/${m.mailboxId}`, { method: "DELETE" }), t("Member removed")); }) },
                ])}>{t("Manage")}</button></td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
      <GroupExtras groupId={g.id} />
      {adding && <AddMembersModal people={people} existing={new Set(g.members.map((m) => m.mailboxId))} onClose={() => setAdding(false)}
        onAdd={(ids, role) => void run(() => api(`admin/groups/${g.id}/members`, { body: { mailboxIds: ids, role } }), t(ids.length === 1 ? "Added {n} member" : "Added {n} members", { n: ids.length })).then((ok) => { if (ok) setAdding(false); })} />}
      {menu.node}
    </div>
  );
}

function AddMembersModal({ people, existing, onClose, onAdd }: { people: AliasUser[]; existing: Set<string>; onClose: () => void; onAdd: (ids: string[], role: "moderator" | "member") => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [role, setRole] = useState<"moderator" | "member">("member");
  useAdminDirty(selected.size > 0);
  return (
    <Modal title={t("Add members")} onClose={onClose} dirty={selected.size > 0}>
      <PeoplePicker people={people} exclude={existing} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">{t("Add as")}<select className="input" value={role} onChange={(e) => setRole(e.target.value as "moderator" | "member")}><option value="member">{t("Member")}</option><option value="moderator">{t("Moderator")}</option></select></label>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}><X {...I} />{t("Cancel")}</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAdd([...selected], role)}><UserPlus {...I} />{selected.size ? t("Add {n}", { n: selected.size }) : t("Add")}</button>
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
    if (access === "off" && !await askConfirm(t("Turn the group calendar off? Members stop seeing it; its events are kept and come back if you turn it on again."), { ok: "Turn off" })) return;
    try { await api(`admin/groups/${groupId}/calendar`, { method: "PUT", body: { access } }); toast({ text: access === "off" ? t("Group calendar turned off") : t("Group calendar saved") }); await loadAll(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const setArchive = async (enabled: boolean) => {
    if (!enabled && !await askConfirm(t("Stop keeping the archive? Members lose access to it; the mail already kept isn't deleted, and turning the archive on again brings it back."), { ok: "Turn off" })) return;
    try { await api(`admin/groups/${groupId}/archive`, { method: "PUT", body: { enabled } }); toast({ text: enabled ? t("The group now keeps an archive") : t("Archive turned off") }); await loadAll(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  /** Resolves true when the change was saved (errors are shown as a toast, and what was typed or picked stays). */
  const patch = async (body: Record<string, unknown>, ok: string): Promise<boolean> => { try { setX(await api(`admin/groups/${groupId}/extras`, { method: "PATCH", body })); toast({ text: ok }); return true; } catch (e) { toast({ text: errText(e), kind: "error" }); return false; } };
  if (!x) return null;
  return (
    <div className="admin-card" style={{ marginTop: 16 }}>
      {/* Unlike the forms above, these take effect at once (each change confirms with a message). */}
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Changes in this part are saved as soon as you make them.")}</div>
      <label className="row"><input type="checkbox" checked={x.moderated} onChange={(e) => void patch({ moderated: e.target.checked }, e.target.checked ? t("Mail now needs a moderator's approval") : t("Moderation turned off"))} />
        {t("Moderated: mail from anyone but a moderator waits for approval (moderators approve it in Settings → Group moderation)")}</label>
      {me && <label className="row"><input type="checkbox" checked={Boolean(me.archive)} onChange={(e) => void setArchive(e.target.checked)} />
        {t("Keep an archive: every message sent to the group is kept, and members (also those who join later) can read it in Mail under Mailboxes")}{me.archive ? ` · ${t((me.archived ?? 0) === 1 ? "{n} message kept" : "{n} messages kept", { n: me.archived ?? 0 })}` : ""}</label>}
      {me && <label className="row" style={{ alignItems: "center", flexWrap: "wrap" }}>{t("Group calendar")}
        <select className="input" style={{ width: "auto" }} value={me.calendarAccess ?? "off"} onChange={(e) => void setCalendar(e.target.value as "off" | "view" | "edit")}>
          <option value="off">{t("Off")}</option><option value="edit">{t("Members add and change events")}</option><option value="view">{t("Members view; moderators change events")}</option>
        </select>
        <span className="muted" style={{ fontSize: 11.5 }}>{t("Shown in every member's Calendar (also members of groups inside this one).")}</span></label>}
      <h4 style={{ margin: "12px 0 4px" }}>{t("Members outside the organization")}</h4>
      {x.external.length === 0 && <div className="muted">{t("None.")}</div>}
      {x.external.map((e) => <div key={e} className="row" style={{ justifyContent: "space-between" }}><span>{e}</span><button className="btn btn-ghost" onClick={async () => { if (await askConfirm(t("Remove {address} from the group? They stop getting the group's mail.", { address: e }), { ok: "Remove", danger: true })) void patch({ removeExternal: [e] }, t("Removed")); }}>{t("Remove")}</button></div>)}
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={(ev) => { ev.preventDefault(); if (email.trim()) void patch({ addExternal: [email.trim()] }, t("Added")).then((done) => { if (done) setEmail(""); }); }}>
        <input className="input" type="email" placeholder="someone@partner.example" value={email} onChange={(e) => setEmail(e.target.value)} /><button className="btn">{t("Add")}</button>
      </form>
      <h4 style={{ margin: "12px 0 4px" }}>{t("Groups inside this group")}</h4>
      {x.groups.length === 0 && <div className="muted">{t("None.")}</div>}
      {x.groups.map((c) => <div key={c.id} className="row" style={{ justifyContent: "space-between" }}><span>{c.name} <span className="muted">{c.address}</span></span><button className="btn btn-ghost" onClick={async () => { if (await askConfirm(t("Remove the group {name} from this group? Its members stop getting this group's mail through it.", { name: c.name }), { ok: "Remove", danger: true })) void patch({ removeGroups: [c.id] }, t("Removed")); }}>{t("Remove")}</button></div>)}
      <div className="row">
        <select className="input" value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">{t("Choose a group…")}</option>
          {all.filter((c) => c.id !== groupId && !x.groups.some((y) => y.id === c.id)).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.address})</option>)}
        </select>
        <button className="btn" disabled={!pick} onClick={() => void patch({ addGroups: [pick] }, t("Group added")).then((done) => { if (done) setPick(""); })}>{t("Add group")}</button>
      </div>
    </div>
  );
}
