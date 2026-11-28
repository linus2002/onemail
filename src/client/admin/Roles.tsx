"use client";
import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast } from "../mail/ui";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

export type Access = { full: boolean; permissions: string[]; roleName: string | null; isSuper: boolean };
let access: Access = { full: false, permissions: [], roleName: null, isSuper: false };
/** Set once when the console loads (from admin/overview). */
export function setAccess(a: Access) { access = a; }
export const can = (perm: string) => access.permissions.includes(perm);
export const accessNow = () => access;

type Perm = { key: string; label: string; help: string; sensitive?: boolean };
interface Role { id: string; name: string; description: string; permissions: string[]; members: number }

export function RolesSection() {
  const toast = useToast();
  const [d, setD] = useState<{ catalog: Perm[]; roles: Role[] } | null>(null);
  const [editing, setEditing] = useState<Role | "new" | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof d>>("admin/roles").then(setD, (e) => toast({ text: errText(e) })); }, [toast]);
  useEffect(load, [load]);
  if (!d) return <div className="empty">Loading…</div>;
  const label = (k: string) => d.catalog.find((p) => p.key === k)?.label ?? k;

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Admin roles</h2><button className="btn btn-primary" onClick={() => setEditing("new")}><Plus {...I} />Create role</button></div>
      <div className="muted">Give people part of the admin console without making them administrators, for example a help desk that can only manage users, or a compliance officer with the audit log and eDiscovery. Assign a role from Users → Manage → Admin role. People with a custom role can only manage people who don&apos;t have admin access, and can&apos;t change anyone&apos;s role.</div>
      <div className="admin-card">
        <div><strong>Super admin</strong> <span className="muted">· built in · everything, including eDiscovery and admin roles</span></div>
        <div><strong>Admin</strong> <span className="muted">· built in · everything except eDiscovery</span></div>
      </div>
      {d.roles.length === 0 ? <div className="muted">No custom roles yet.</div> : (
        <table className="table">
          <thead><tr><th>Role</th><th>Can</th><th className="num">People</th><th /></tr></thead>
          <tbody>{d.roles.map((r) => (
            <tr key={r.id}>
              <td><div>{r.name}</div>{r.description && <div className="muted" style={{ fontSize: 11.5 }}>{r.description}</div>}</td>
              <td className="muted" style={{ fontSize: 12 }}>{r.permissions.map(label).join(", ")}</td>
              <td className="num">{r.members}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                <button className="icon-btn sm" title="Edit" onClick={() => setEditing(r)}><Pencil size={15} /></button>{" "}
                <button className="icon-btn sm" title="Delete" onClick={() => { if (confirm(`Delete "${r.name}"? ${r.members ? `${r.members} ${r.members === 1 ? "person loses" : "people lose"} this admin access right away.` : ""}`)) void api(`admin/roles/${r.id}`, { method: "DELETE" }).then(() => { toast({ text: "Role deleted" }); load(); }, (e) => toast({ text: errText(e) })); }}><Trash2 size={15} /></button>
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isSuper = accessNow().isSuper;
  return (
    <Modal title={role ? "Edit admin role" : "Create admin role"} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const body = { ...f, permissions: [...perms] };
        try { await (role ? api(`admin/roles/${role.id}`, { method: "PATCH", body }) : api("admin/roles", { body })); onSaved(); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Name<input className="input" required autoFocus maxLength={60} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Help desk" /></label>
        <label className="muted">Description (optional)<input className="input" maxLength={300} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
        <div className="muted">This role can use</div>
        <div style={{ display: "grid", gap: 6, maxHeight: "45vh", overflowY: "auto" }}>
          {catalog.map((p) => {
            const locked = p.key === "ediscovery" && !isSuper;
            return (
              <label key={p.key} className="row" style={{ display: "flex", alignItems: "flex-start", opacity: locked ? 0.55 : 1 }}>
                <input type="checkbox" className="check" disabled={locked} checked={perms.has(p.key)} onChange={() => setPerms((s) => { const n = new Set(s); if (n.has(p.key)) n.delete(p.key); else n.add(p.key); return n; })} />
                <span><span>{p.label}</span>{p.sensitive && <ShieldAlert size={13} style={{ marginLeft: 6, color: "var(--danger)" }} aria-label="Sensitive" />}<div className="muted" style={{ fontSize: 11.5 }}>{p.help}</div></span>
              </label>
            );
          })}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>Permissions marked with a shield give access to people&apos;s mail or can delete it. Everyone with any admin role can see the list of people and domains (needed to choose them in forms).</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !perms.size}>{role ? "Save" : "Create role"}</button></div>
      </form>
    </Modal>
  );
}

/** Users → Manage → Admin role… */
export function AssignRoleModal({ user, onClose, onSaved }: { user: { id: string; displayName: string; customRoleId: string | null }; onClose: () => void; onSaved: () => void }) {
  const [roles, setRoles] = useState<Role[] | null>(null);
  const [roleId, setRoleId] = useState(user.customRoleId ?? "");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void api<{ roles: Role[] }>("admin/roles").then((r) => setRoles(r.roles), (e) => setError(errText(e))); }, []);
  return (
    <Modal title={`Admin role for ${user.displayName}`} onClose={onClose}>
      {!roles ? <div className="muted">Loading…</div> : roles.length === 0 ? <div className="muted">There are no custom roles yet. Create one under Admin roles.</div> : (
        <select className="input" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
          <option value="">No admin access</option>
          {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!roles} onClick={() => void api(`admin/users/${user.id}/admin-role`, { method: "PUT", body: { roleId: roleId || null } }).then(onSaved, (e) => setError(errText(e)))}>Save</button>
      </div>
    </Modal>
  );
}
