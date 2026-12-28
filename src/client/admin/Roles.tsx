"use client";
import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "../mail/ui";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { t } from "../i18n";
import { EmptyState } from "./EmptyState";

const I = { size: 16, strokeWidth: 1.6 } as const;

export type Access = { full: boolean; permissions: string[]; roleName: string | null; isSuper: boolean };
let access: Access = { full: false, permissions: [], roleName: null, isSuper: false };
/** Set once when the console loads (from admin/overview). */
export function setAccess(a: Access) { access = a; }
export const can = (perm: string) => access.permissions.includes(perm);
export const accessNow = () => access;

type Perm = { key: string; label: string; help: string; sensitive?: boolean };
const WHOLE_ORG = ["ediscovery", "retention", "migration", "shared", "groups", "spam", "backups", "directory", "security", "domains", "audit", "policies", "org"];
interface Role { id: string; name: string; description: string; permissions: string[]; readOnly?: string[]; scopeDomainIds?: string[]; scopeGroupIds?: string[]; members: number; adjusted?: boolean; removedPermissions?: string[] }

export function RolesSection() {
  const toast = useToast();
  const [d, setD] = useState<{ catalog: Perm[]; roles: Role[] } | null>(null);
  const [editing, setEditing] = useState<Role | "new" | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof d>>("admin/roles").then(setD, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  if (loadErr && (!d)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d) return <LoadingMail />;
  const label = (k: string) => { const l = d.catalog.find((p) => p.key === k)?.label; return l ? t(l) : k; };

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{t("Admin roles")}</h2><button className="btn btn-primary" onClick={() => setEditing("new")}><Plus {...I} />{t("Create role")}</button></div>
      <div className="muted">{t("Give people part of the admin console without making them administrators, for example a help desk that can only manage users, or a compliance officer with the audit log and eDiscovery. Assign a role from Users → Manage → Admin role. People with a custom role can only manage people who don't have admin access, and can't change anyone's role.")}</div>
      <div className="admin-card">
        <div><strong>{t("Super admin")}</strong> <span className="muted">· {t("built in · everything, including eDiscovery and admin roles")}</span></div>
        <div><strong>{t("Admin")}</strong> <span className="muted">· {t("built in · everything except eDiscovery")}</span></div>
      </div>
      {d.roles.length === 0 ? <EmptyState text={t("No custom roles yet.")} /> : (
        <table className="table">
          <thead><tr><th>{t("Role")}</th><th>{t("Can")}</th><th className="num">{t("People")}</th><th /></tr></thead>
          <tbody>{d.roles.map((r) => (
            <tr key={r.id}>
              <td><div>{r.name}</div>{r.description && <div className="muted" style={{ fontSize: 11.5 }}>{r.description}</div>}</td>
              <td className="muted" style={{ fontSize: 12 }}>{r.permissions.map(label).join(", ")}
                {r.adjusted && <div className="error" style={{ fontSize: 11.5 }} title={t("Areas that act on the whole organization can't go with a domain or group scope. Edit the role to review it.")}>{t("Removed because the role is limited to some domains or groups: {areas}", { areas: (r.removedPermissions ?? []).map(label).join(", ") })}</div>}</td>
              <td className="num">{r.members}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                <button className="icon-btn sm" title={t("Edit")} onClick={() => setEditing(r)}><Pencil size={15} /></button>{" "}
                <button className="icon-btn sm" title={t("Delete")} onClick={async () => { if (await askConfirm(!r.members ? t("Delete \"{name}\"?", { name: r.name }) : t(r.members === 1 ? "Delete \"{name}\"? {n} person loses this admin access right away." : "Delete \"{name}\"? {n} people lose this admin access right away.", { name: r.name, n: r.members }), { ok: "Delete", danger: true })) void api(`admin/roles/${r.id}`, { method: "DELETE" }).then(() => { toast({ text: t("Role deleted") }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 size={15} /></button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {editing && <RoleModal catalog={d.catalog} role={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function RoleModal({ catalog, role, onClose, onSaved }: { catalog: Perm[]; role: Role | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: role?.name ?? "", description: role?.description ?? "" });
  const [perms, setPerms] = useState<Set<string>>(new Set(role?.permissions ?? []));
  const [readOnly, setReadOnly] = useState<Set<string>>(new Set(role?.readOnly ?? []));
  const [scopeDomains, setScopeDomains] = useState<Set<string>>(new Set(role?.scopeDomainIds ?? []));
  const [scopeGroups, setScopeGroups] = useState<Set<string>>(new Set(role?.scopeGroupIds ?? []));
  const [domains, setDomains] = useState<{ id: string; name: string }[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string; address: string }[]>([]);
  useEffect(() => {
    void api<{ id: string; name: string; aliasOf?: { id: string } | null }[]>("admin/domains").then((d) => setDomains(d.filter((x) => !x.aliasOf)), () => undefined);
    void api<{ id: string; name: string; address: string }[]>("admin/groups").then(setGroups, () => undefined);
  }, []);
  const toggle = (set: (f: (s: Set<string>) => Set<string>) => void, k: string) => set((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isSuper = accessNow().isSuper;
  const [start] = useState(() => snapshot([f, perms, readOnly, scopeDomains, scopeGroups]));
  // Areas that act on the whole organization can't go with a domain or group scope (server: roles.ts WHOLE_ORG_PERMISSIONS).
  const wholeOrgConflict = (scopeDomains.size + scopeGroups.size) > 0 && WHOLE_ORG.some((p) => perms.has(p));
  useAdminDirty(snapshot([f, perms, readOnly, scopeDomains, scopeGroups]) !== start && !busy);
  return (
    <Modal title={role ? t("Edit admin role") : t("Create admin role")} onClose={onClose} dirty={snapshot([f, perms, readOnly, scopeDomains, scopeGroups]) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const body = { ...f, permissions: [...perms], readOnly: [...readOnly].filter((p) => perms.has(p)), scopeDomainIds: [...scopeDomains], scopeGroupIds: [...scopeGroups] };
        try { await (role ? api(`admin/roles/${role.id}`, { method: "PATCH", body }) : api("admin/roles", { body })); onSaved(); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{t("Name")}<input className="input" required autoFocus maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("Help desk")} /></label>
        <label className="muted">{t("Description (optional)")}<input className="input" maxLength={300} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <div className="muted">{t("This role can use")}</div>
        <div style={{ display: "grid", gap: 6, maxHeight: "45vh", overflowY: "auto" }}>
          {catalog.map((p) => {
            const locked = p.key === "ediscovery" && !isSuper;
            return (
              <label key={p.key} className="row" style={{ display: "flex", alignItems: "flex-start", opacity: locked ? 0.55 : 1 }}>
                <input type="checkbox" className="check" disabled={locked} checked={perms.has(p.key)} onChange={() => setPerms((s) => { const n = new Set(s); if (n.has(p.key)) n.delete(p.key); else n.add(p.key); return n; })} />
                <span style={{ flex: 1 }}><span>{t(p.label)}</span>{p.sensitive && <ShieldAlert size={13} style={{ marginLeft: 6, color: "var(--danger)" }} aria-label={t("Sensitive")} />}<div className="muted" style={{ fontSize: 11.5 }}>{t(p.help)}</div></span>
                {perms.has(p.key) && (
                  <select className="input" style={{ width: "auto" }} aria-label={t("{permission}: what they can do", { permission: t(p.label) })} value={readOnly.has(p.key) ? "view" : "change"}
                    onClick={(e) => e.preventDefault()} onChange={(e) => setReadOnly((s) => { const n = new Set(s); if (e.target.value === "view") n.add(p.key); else n.delete(p.key); return n; })}>
                    <option value="change">{t("View and change")}</option><option value="view">{t("View only")}</option>
                  </select>
                )}
              </label>
            );
          })}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Permissions marked with a shield give access to people's mail or can delete it. Everyone with any admin role can see the list of people and domains (needed to choose them in forms).")}</div>
        <div className="muted">{t("Only these people (optional)")}</div>
        <div className="muted" style={{ fontSize: 11.5, marginTop: -6 }}>{t("Leave empty for everyone. Otherwise the role sees and manages only people on the chosen domains or in the chosen groups, and can invite only on the chosen domains; CSV import and export are off for it.")}</div>
        <div style={{ display: "grid", gap: 4, maxHeight: "22vh", overflowY: "auto" }}>
          {domains.map((d) => <label key={d.id} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={scopeDomains.has(d.id)} onChange={() => toggle(setScopeDomains, d.id)} />{t("People on {domain}", { domain: d.name })}</label>)}
          {groups.map((g) => <label key={g.id} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={scopeGroups.has(g.id)} onChange={() => toggle(setScopeGroups, g.id)} />{t("Members of {group}", { group: g.name })} <span className="muted" style={{ fontSize: 11.5 }}>{g.address}</span></label>)}
        </div>
        {wholeOrgConflict && <div className="error" style={{ fontSize: 11.5 }}>{t("A role limited to some domains or groups can only include Users and Reports: the other areas act on the whole organization")}</div>}
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy || !perms.size || wholeOrgConflict}>{role ? t("Save") : t("Create role")}</button></div>
      </form>
    </Modal>
  );
}

/** Users → Manage → Admin role… */
export function AssignRoleModal({ user, onClose, onSaved }: { user: { id: string; displayName: string; customRoleId: string | null }; onClose: () => void; onSaved: () => void }) {
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [roleId, setRoleId] = useState(user.customRoleId ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void api<{ roles: Role[] }>("admin/roles").then((r) => setRoles(r.roles), (e) => setError(errText(e))); }, []);
  const save = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try { await api(`admin/users/${user.id}/admin-role`, { method: "PUT", body: { roleId: roleId || null } }); onSaved(); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const dirty = roleId !== (user.customRoleId ?? "") && !busy;
  useAdminDirty(dirty);
  return (
    <Modal title={t("Admin role for {name}", { name: user.displayName })} onClose={onClose} dirty={dirty}>
      {!roles ? <LoadingMail compact /> : roles.length === 0 ? <div className="muted">{t("There are no custom roles yet. Create one under Admin roles.")}</div> : (
        <select className="input" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          <option value="">{t("No admin access")}</option>
          {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn btn-primary" disabled={!roles || busy} onClick={() => void save()}>{busy ? t("Saving…") : t("Save")}</button>
      </div>
    </Modal>
  );
}
