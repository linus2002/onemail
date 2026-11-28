"use client";
import { useCallback, useEffect, useState } from "react";
import { FolderSync, LogIn, Download, Upload, Archive, ArrowLeft, Inbox, ArrowLeftRight, FileSearch, AtSign, BarChart3, Building2, FileLock2, LockKeyhole, ShieldAlert, Check, Copy, Globe, KeyRound, LayoutDashboard, MailPlus, RefreshCw, ScrollText, ShieldCheck, Trash2, UserPlus, Users, UsersRound, X } from "lucide-react";
import { AliasesModal, AliasesSection, GroupsSection } from "./GroupsAliases";
import { MailPoliciesSection, SpamControlSection } from "./PoliciesSpam";
import { SecuritySection } from "./Security";
import { ReportsSection, RetentionSection } from "./ReportsRetention";
import { EdiscoverySection, MigrationSection } from "./MigrationDiscovery";
import { SharedMailboxesSection } from "./SharedMailboxes";
import { api, ApiError } from "../api";
import { Modal, ToastProvider, useMenu, useToast } from "../mail/ui";
import { formatSize } from "../mail/types";
import { configureRegion, fmt as fmtDate } from "../time";
import { AssignRoleModal, accessNow, can, RolesSection, setAccess } from "./Roles";
import { ImportUsersModal } from "./UserImport";
import { DirectorySection } from "./Directory";
import { SingleSignOnSection } from "./SingleSignOn";

type Section = "directory" | "sso" | "roles" | "dashboard" | "users" | "groups" | "shared" | "aliases" | "policies" | "spam" | "security" | "reports" | "retention" | "ediscovery" | "migration" | "domains" | "audit" | "org";
interface UserRow { id: string; email: string; displayName: string; role: "super_admin" | "admin" | "user"; customRoleId: string | null; customRoleName: string | null; status: "active" | "suspended" | "deleted"; mfa: boolean; lastLogin: string | null; usedBytes: number; quotaBytes: number; isSelf: boolean; mailboxId: string | null; aliases: string[]; recovery: boolean; forwarding: boolean; directory: boolean }
interface Invite { id: string; address: string; displayName: string; role: string; notifyEmail: string | null; createdAt: string; expiresAt: string; expired: boolean }
interface Domain { id: string; name: string; isPrimary: boolean; verifiedAt: string | null; hasDkim: boolean; dkimSelector: string; mailboxes: number; lastDnsCheck: Record<string, unknown> | null; records: { purpose: string; type: string; name: string; value: string }[] }
interface AuditRow { id: string; action: string; targetType: string | null; targetId: string | null; meta: Record<string, unknown> | null; createdAt: string; actor: string | null; actorEmail: string | null }
const I = { size: 18, strokeWidth: 1.6 } as const;
const ROLE: Record<string, string> = { super_admin: "Super admin", admin: "Admin", user: "User" };
const ACTION: Record<string, string> = {
  "org.create": "Created the organization", "admin.user.invite": "Invited a user", "user.invite_accept": "Accepted an invitation", "admin.user.update": "Updated a user",
  "admin.user.delete": "Deleted a user", "admin.user.sign_out": "Signed a user out", "admin.user.invite_resend": "Resent an invitation", "admin.user.invite_revoke": "Revoked an invitation",
  "admin.domain.add": "Added a domain", "admin.domain.verify": "Checked domain DNS", "admin.domain.dkim_generate": "Generated a DKIM key", "admin.domain.primary": "Changed the primary domain",
  "admin.domain.remove": "Removed a domain", "admin.org.update": "Updated the organization", "user.password_change": "Changed their password", "user.mfa_enable": "Turned on two-factor",
  "user.mfa_disable": "Turned off two-factor", "admin.alias.add": "Added an email alias", "admin.alias.remove": "Removed an email alias",
  "admin.group.create": "Created a group", "admin.group.update": "Updated a group", "admin.group.delete": "Deleted a group", "admin.group.members_add": "Added group members",
  "admin.group.member_role": "Changed a group member role", "admin.group.member_remove": "Removed a group member", "mail.delete_forever": "Permanently deleted mail",
  "admin.policy.create": "Created a mail policy", "admin.policy.update": "Updated a mail policy", "admin.policy.delete": "Deleted a mail policy",
  "admin.policy.default": "Changed the default mail policy", "admin.policy.assign": "Assigned users to a mail policy", "admin.spam.update": "Changed spam settings",
  "admin.spam.list_add": "Added an allowed or blocked sender", "admin.spam.list_remove": "Removed an allowed or blocked sender",
  "admin.quarantine.release": "Released a quarantined message", "admin.security.update": "Changed security policies",
  "admin.user.require_password_change": "Required a password change", "admin.user.password_reset_link": "Created a password reset link",
  "user.password_reset_request": "Asked for a password reset email", "user.password_reset": "Reset their password", "user.recovery_email_set": "Set a recovery email",
  "user.recovery_email_verify": "Confirmed their recovery email", "user.recovery_email_remove": "Removed their recovery email",
  "admin.retention.settings": "Changed the minimum retention period", "admin.retention.rule_create": "Created a retention rule", "admin.retention.rule_update": "Updated a retention rule",
  "admin.retention.rule_delete": "Deleted a retention rule", "admin.retention.hold_place": "Placed mailboxes on legal hold", "admin.retention.hold_release": "Released a legal hold",
  "retention.purge": "Retention rule deleted old mail",
  "admin.directory.update": "Changed directory sync settings", "admin.directory.sync": "Synced users from the directory", "admin.directory.remove": "Disconnected the directory",
  "admin.sso.update": "Changed single sign-on settings", "admin.sso.remove": "Removed single sign-on", "user.sso_provision": "Account created at first single sign-on",
  "admin.user.export": "Exported the user list", "admin.user.import": "Imported users from CSV",
  "admin.role.create": "Created an admin role", "admin.role.update": "Changed an admin role", "admin.role.delete": "Deleted an admin role", "admin.role.assign": "Changed someone's admin role",
  "admin.shared.create": "Created a shared mailbox", "admin.shared.update": "Updated a shared mailbox", "admin.shared.disable": "Turned off a shared mailbox",
  "admin.shared.enable": "Turned on a shared mailbox", "admin.shared.members_add": "Added shared mailbox members", "admin.shared.member_access": "Changed a shared mailbox member's access",
  "admin.shared.member_remove": "Removed a shared mailbox member",
  "mail.forwarding_add": "Added a forwarding address", "mail.forwarding_confirm": "Forwarding address confirmed", "mail.forwarding_remove": "Removed a forwarding address",
  "user.mail_apps_update": "Changed mail app (IMAP/POP) settings", "user.app_password_create": "Created an app password", "user.app_password_revoke": "Revoked an app password",
  "mail.send_as_add": "Added a Send mail as address", "mail.send_as_verify": "Verified a Send mail as address", "mail.send_as_update": "Changed a Send mail as address", "mail.send_as_remove": "Removed a Send mail as address",
  "mail.forwarding_on": "Turned on forwarding", "mail.forwarding_off": "Turned off forwarding", "mail.forwarding_update": "Changed forwarding settings",
  "admin.migration.create": "Created a migration", "admin.migration.update": "Changed migration settings", "admin.migration.delete": "Deleted a migration",
  "admin.migration.accounts_add": "Added accounts to a migration", "admin.migration.account_update": "Changed a migration account", "admin.migration.account_remove": "Removed a migration account",
  "admin.migration.start": "Started a migration", "admin.migration.stop": "Stopped a migration", "migration.account_done": "Finished migrating an account", "migration.account_failed": "Migration of an account failed",
  "admin.ediscovery.case_create": "Created an eDiscovery case", "admin.ediscovery.case_update": "Edited an eDiscovery case", "admin.ediscovery.case_close": "Closed an eDiscovery case",
  "admin.ediscovery.case_reopen": "Reopened an eDiscovery case", "admin.ediscovery.case_delete": "Deleted an eDiscovery case", "admin.ediscovery.search_create": "Created an eDiscovery search",
  "admin.ediscovery.search_update": "Edited an eDiscovery search", "admin.ediscovery.search_delete": "Deleted an eDiscovery search", "admin.ediscovery.search_run": "Ran an eDiscovery search",
  "admin.ediscovery.message_view": "Opened a message in eDiscovery", "admin.ediscovery.message_download": "Downloaded a message in eDiscovery", "admin.ediscovery.attachment_download": "Downloaded an attachment in eDiscovery",
  "admin.ediscovery.export_create": "Started an eDiscovery export", "admin.ediscovery.export_download": "Downloaded an eDiscovery export", "admin.ediscovery.export_delete": "Deleted an eDiscovery export", "admin.quarantine.delete": "Deleted a quarantined message", "mail.empty_folder": "Emptied a folder",
};

export default function AdminApp() {
  // Dates in the console follow the admin's own Language & region settings.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // Region settings and this person's admin access (which sections and actions they get).
    void Promise.all([
      api<{ preferences: Parameters<typeof configureRegion>[0] }>("me").then((r) => configureRegion(r.preferences), () => undefined),
      api<{ role: string; access: { full: boolean; permissions: string[]; roleName: string | null } }>("admin/overview").then((r) => setAccess({ ...r.access, isSuper: r.role === "super_admin" }), () => undefined),
    ]).finally(() => setReady(true));
  }, []);
  if (!ready) return <div className="empty">Loading…</div>;
  return <ToastProvider><Console /></ToastProvider>;
}

function Console() {
  const [section, setSection] = useState<Section>("dashboard");
  const [orgName, setOrgName] = useState("");
  const ALL: [Section, string, typeof Users][] = [["dashboard", "Dashboard", LayoutDashboard], ["users", "Users", Users], ["groups", "Groups", UsersRound], ["shared", "Shared mailboxes", Inbox], ["aliases", "Email aliases", AtSign], ["policies", "Mail policies", FileLock2], ["spam", "Spam control", ShieldAlert], ["security", "Security policies", LockKeyhole], ["reports", "Reports", BarChart3], ["retention", "Retention", Archive], ["ediscovery", "eDiscovery", FileSearch], ["migration", "Migration", ArrowLeftRight], ["domains", "Domains", Globe], ["audit", "Audit log", ScrollText], ["org", "Organization", Building2], ["directory", "Directory sync", FolderSync], ["sso", "Single sign-on", LogIn], ["roles", "Admin roles", KeyRound]];
  // Each section needs a permission; the server checks the same table for every request.
  const NEED: Record<Section, string | null> = { dashboard: null, users: "users", groups: "groups", aliases: "groups", shared: "shared", policies: "policies", spam: "spam", security: "security",
    reports: "reports", retention: "retention", ediscovery: "ediscovery", migration: "migration", domains: "domains", audit: "audit", org: "org", roles: "__full", directory: "directory", sso: "__full" };
  const NAV = ALL.filter(([k]) => { const n = NEED[k]; return n === null || (n === "__full" ? accessNow().full : can(n)); });
  return (
    <div className="admin-shell">
      <header className="admin-head">
        <ShieldCheck size={21} strokeWidth={1.5} /><span style={{ fontSize: 17 }}>Admin console</span><span className="muted">{orgName}</span>{accessNow().roleName && <span className="tag-pill">{accessNow().roleName}</span>}
        <a className="btn" style={{ marginLeft: "auto" }} href="/mail"><ArrowLeft {...I} />Back to Mail</a>
      </header>
      <div className="app-layout" style={{ minHeight: 0 }}>
        <aside className="app-side" style={{ paddingTop: 10 }}>
          {NAV.map(([k, l, Icon]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} onClick={() => setSection(k)}><Icon {...I} />{l}</button>)}
        </aside>
        <div className="app-main"><div className="app-body">
          {section === "dashboard" && <Dashboard onName={setOrgName} go={setSection} />}
          {section === "users" && <UsersSection />}
          {section === "groups" && <GroupsSection />}
          {section === "shared" && <SharedMailboxesSection />}
          {section === "aliases" && <AliasesSection />}
          {section === "policies" && <MailPoliciesSection />}
          {section === "spam" && <SpamControlSection />}
          {section === "security" && <SecuritySection />}
          {section === "reports" && <ReportsSection />}
          {section === "retention" && <RetentionSection />}
          {section === "ediscovery" && <EdiscoverySection />}
          {section === "migration" && <MigrationSection />}
          {section === "domains" && <DomainsSection />}
          {section === "audit" && <AuditSection />}
          {section === "org" && <OrgSection onName={setOrgName} />}
          {section === "roles" && <RolesSection />}
          {section === "directory" && <DirectorySection />}
          {section === "sso" && <SingleSignOnSection />}
        </div></div>
      </div>
    </div>
  );
}

function Dashboard({ onName, go }: { onName: (n: string) => void; go: (s: Section) => void }) {
  const [d, setD] = useState<{ org: { name: string }; users: { active: number; suspended: number; admins: number; invited: number }; storage: { used: number; quota: number; n: number }; domains: { id: string; name: string; verified: boolean; dkim: boolean; isPrimary: boolean }[]; recent: AuditRow[] } | null>(null);
  useEffect(() => { api<NonNullable<typeof d>>("admin/overview").then((r) => { setD(r); onName(r.org.name); }); }, [onName]);
  if (!d) return <div className="empty">Loading…</div>;
  const tiles: [string, string | number, Section][] = [["Active users", d.users.active, "users"], ["Pending invitations", d.users.invited, "users"], ["Administrators", d.users.admins, "users"], ["Suspended", d.users.suspended, "users"]];
  return (
    <div className="admin-page">
      <h2>Dashboard</h2>
      <div className="tiles">
        {tiles.map(([l, v, s]) => <button key={l} className="tile" onClick={() => go(s)}><span className="muted">{l}</span><span className="tile-num">{v}</span></button>)}
        <div className="tile"><span className="muted">Storage used</span><span className="tile-num" style={{ fontSize: 18 }}>{formatSize(d.storage.used)}</span><span className="muted" style={{ fontSize: 11 }}>of {formatSize(d.storage.quota)} across {d.storage.n} mailboxes</span></div>
      </div>
      <h3>Domains</h3>
      <table className="table"><tbody>
        {d.domains.map((x) => <tr key={x.id}><td>{x.name}{x.isPrimary && <span className="tag-pill" style={{ marginLeft: 8 }}>Primary</span>}</td><td className={x.verified ? "" : "error"}>{x.verified ? "Verified" : "Not verified"}</td><td className="muted">{x.dkim ? "DKIM key ready" : "No DKIM key"}</td><td>{can("domains") && <button className="btn" onClick={() => go("domains")}>Manage</button>}</td></tr>)}
      </tbody></table>
      <h3>Recent activity</h3>
      <AuditTable rows={d.recent} />
    </div>
  );
}

function UsersSection() {
  const toast = useToast();
  const menu = useMenu();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [inviting, setInviting] = useState(false);
  const [link, setLink] = useState<{ address: string; url: string; emailed: boolean } | null>(null);
  const [aliasUser, setAliasUser] = useState<UserRow | null>(null);
  const [roleUser, setRoleUser] = useState<UserRow | null>(null);
  const [importing, setImporting] = useState(false);
  const [resetLink, setResetLink] = useState<{ address: string; url: string; emailedTo: string | null } | null>(null);
  const load = useCallback(() => { void api<UserRow[]>("admin/users").then(setUsers); if (can("users")) void api<Invite[]>("admin/invitations").then(setInvites); }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } };

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Users</h2>{can("users") && <div className="row"><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: "All users", onClick: () => { window.location.href = "/api/admin/users/export"; } },
                  { label: "All users and pending invitations", onClick: () => { window.location.href = "/api/admin/users/export?invitations=1"; } },
                ])}><Download {...I} />Export CSV</button><button className="btn" onClick={() => setImporting(true)}><Upload {...I} />Import CSV</button><button className="btn btn-primary" onClick={() => setInviting(true)}><UserPlus {...I} />Invite user</button></div>}</div>
      <table className="table">
        <thead><tr><th>Name</th><th>Role</th><th>Status</th><th>Storage</th><th>Last sign-in</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id} style={u.status === "deleted" ? { opacity: 0.55 } : undefined}>
              <td><div>{u.displayName}{u.isSelf && <span className="muted"> (you)</span>}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.email}{u.mfa && " · 2FA on"}{u.aliases.length > 0 && ` · ${u.aliases.length} alias${u.aliases.length === 1 ? "" : "es"}`}{u.status === "active" && !u.recovery && " · no recovery email"}{u.forwarding && " · forwarding mail"}{u.directory && " · from directory"}</div></td>
              <td>{ROLE[u.role]}{u.role === "user" && u.customRoleName && <div className="muted" style={{ fontSize: 11.5 }}>Admin role: {u.customRoleName}</div>}</td>
              <td className={u.status === "active" ? "" : "error"}>{u.status === "active" ? "Active" : u.status === "suspended" ? "Suspended" : "Deleted"}</td>
              <td className="muted">{formatSize(u.usedBytes)} / {formatSize(u.quotaBytes)}</td>
              <td className="muted">{u.lastLogin ? fmtDate(u.lastLogin) : "Never"}</td>
              <td>{!u.isSelf && u.status !== "deleted" && u.role !== "super_admin" && can("users") && (accessNow().full || (u.role === "user" && !u.customRoleId)) && <button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                ...(accessNow().full ? [
                  u.role === "user" ? { label: "Make admin", onClick: () => void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { role: "admin" } }), "Role updated") }
                    : { label: "Make regular user", onClick: () => void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { role: "user" } }), "Role updated") },
                  ...(u.role === "user" ? [{ label: "Admin role…", onClick: () => setRoleUser(u) }] : []),
                ] : []),
                u.status === "active" ? { label: "Suspend (signs them out)", onClick: () => void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { status: "suspended" } }), "User suspended") }
                  : { label: "Restore access", onClick: () => void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { status: "active" } }), "Access restored") },
                ...(u.mailboxId ? [{ label: "Email aliases…", onClick: () => setAliasUser(u) }] : []),
                { label: "Create password reset link…", onClick: () => void api<{ url: string; emailedTo: string | null }>(`admin/users/${u.id}/password-reset`, { method: "POST" }).then((r) => setResetLink({ address: u.email, ...r }), (e: Error) => toast({ text: e.message })) },
                { label: "Require password change", onClick: () => void run(() => api(`admin/users/${u.id}/require-password-change`, { method: "POST" }), "They will choose a new password next time they open Mail") },
                { label: "Sign out of all devices", onClick: () => void run(() => api(`admin/users/${u.id}/sign-out`, { method: "POST" }), "Signed out everywhere") },
                { label: "Change storage quota…", onClick: () => { const gb = prompt("Mailbox quota in GB", String(Math.round(u.quotaBytes / 1024 ** 3))); if (gb && Number(gb) > 0) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { quotaBytes: Math.round(Number(gb) * 1024 ** 3) } }), "Quota updated"); } },
                { divider: true, label: "" },
                { label: "Delete user", danger: true, onClick: () => { if (confirm(`Delete ${u.displayName}? They can no longer sign in and their mailbox stops receiving mail. Data is kept.`)) void run(() => api(`admin/users/${u.id}`, { method: "DELETE" }), "User deleted"); } },
              ])}>Manage</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>Pending invitations</h3>
      {invites.length === 0 ? <div className="muted">No pending invitations.</div> : (
        <table className="table"><tbody>
          {invites.map((v) => (
            <tr key={v.id}>
              <td><div>{v.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{v.address}{v.notifyEmail && ` · sent to ${v.notifyEmail}`}</div></td>
              <td>{ROLE[v.role]}</td>
              <td className={v.expired ? "error" : "muted"}>{v.expired ? "Expired" : `Expires ${fmtDate(v.expiresAt, "dateLong")}`}</td>
              <td style={{ whiteSpace: "nowrap" }}>
                <button className="btn" onClick={() => void api<{ url: string; emailed: boolean }>(`admin/invitations/${v.id}/resend`, { method: "POST" }).then((r) => { setLink({ address: v.address, ...r }); load(); }, (e: Error) => toast({ text: e.message }))}><RefreshCw {...I} />New link</button>{" "}
                <button className="btn btn-danger" onClick={() => { if (confirm(`Revoke the invitation for ${v.address}?`)) void run(() => api(`admin/invitations/${v.id}`, { method: "DELETE" }), "Invitation revoked"); }}><X {...I} />Revoke</button>
              </td>
            </tr>
          ))}
        </tbody></table>
      )}
      {inviting && <InviteModal onClose={() => setInviting(false)} onCreated={(r) => { setInviting(false); setLink(r); load(); }} />}
      {link && <LinkModal {...link} onClose={() => setLink(null)} />}
      {importing && <ImportUsersModal onClose={() => setImporting(false)} onDone={load} />}
      {roleUser && <AssignRoleModal user={roleUser} onClose={() => setRoleUser(null)} onSaved={() => { setRoleUser(null); toast({ text: "Admin role updated" }); load(); }} />}
      {resetLink && <ResetLinkModal {...resetLink} onClose={() => setResetLink(null)} />}
      {aliasUser && <AliasesModal user={aliasUser} onClose={() => setAliasUser(null)} onChanged={load} />}
      {menu.node}
    </div>
  );
}

function InviteModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: { address: string; url: string; emailed: boolean }) => void }) {
  const [domains, setDomains] = useState<Domain[]>([]);
  const [f, setF] = useState({ displayName: "", localPart: "", domainId: "", role: "user", notifyEmail: "" });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<Domain[]>("admin/domains").then((d) => { setDomains(d); setF((x) => ({ ...x, domainId: d.find((y) => y.isPrimary)?.id ?? d[0]?.id ?? "" })); }); }, []);
  const domain = domains.find((d) => d.id === f.domainId);
  return (
    <Modal title="Invite user" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null);
        try { onCreated(await api("admin/invitations", { body: f })); } catch (err) { setError(err instanceof ApiError ? err.message : String(err)); }
      }}>
        <label className="muted">Full name<input className="input" required value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} autoFocus /></label>
        <label className="muted">New email address
          <div className="row"><input className="input" required placeholder="firstname" value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value })} />
            <span className="muted">@</span>
            <select className="input" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
        </label>
        <label className="muted">Role<select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option value="user">User</option>{accessNow().full && <option value="admin">Admin</option>}</select></label>
        <label className="muted">Send the invitation to (their current email, optional)<input className="input" type="email" placeholder="name@personal-email.com" value={f.notifyEmail} onChange={(e) => setF({ ...f, notifyEmail: e.target.value })} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>You will also get a link to copy and share yourself. It works once and expires in 7 days.{domain && !domain.verifiedAt && " Note: this domain is not verified yet, so external mail to the new address may not arrive until DNS is set up."}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary"><MailPlus {...I} />Create invitation</button></div>
      </form>
    </Modal>
  );
}

function LinkModal({ address, url, emailed, onClose }: { address: string; url: string; emailed: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="Invitation ready" onClose={onClose}>
      <div>Share this link with the person who will use <strong>{address}</strong>.{emailed && " It was also emailed to them."}</div>
      <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} />
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? "Copied" : "Copy"}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>Anyone with this link can create the account, so send it privately. Creating a new link invalidates this one.</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

function ResetLinkModal({ address, url, emailedTo, onClose }: { address: string; url: string; emailedTo: string | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="Password reset link" onClose={onClose}>
      <div>Give this link to the person who uses <strong>{address}</strong> so they can choose a new password.{emailedTo && ` It was also emailed to their recovery address (${emailedTo}).`}</div>
      <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} />
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? "Copied" : "Copy"}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>Anyone with this link can take over the account, so share it privately (in person or by phone, not to their Relaymail inbox). It works once, expires in 24 hours, and cancels earlier reset links. Their current password keeps working until they use it.</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

function DomainsSection() {
  const toast = useToast();
  const [domains, setDomains] = useState<Domain[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => api<Domain[]>("admin/domains").then(setDomains), []);
  useEffect(() => { void load(); }, [load]);
  const run = async (id: string, fn: () => Promise<unknown>, ok?: (r: unknown) => string) => {
    setBusy(id);
    try { const r = await fn(); if (ok) toast({ text: ok(r) }); await load(); } catch (e) { toast({ text: (e as Error).message }); } finally { setBusy(null); }
  };
  return (
    <div className="admin-page">
      <h2>Domains</h2>
      <form className="row" onSubmit={(e) => { e.preventDefault(); void run("new", () => api("admin/domains", { body: { name } }), () => "Domain added — publish the records below, then check DNS").then(() => setName("")); }}>
        <input className="input" style={{ maxWidth: 320 }} placeholder="example.com" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={!name.trim()}>Add domain</button>
      </form>
      {domains.map((d) => {
        const chk = (d.lastDnsCheck ?? {}) as Record<string, boolean | string>;
        return (
          <div key={d.id} className="post-card" style={{ marginTop: 14 }}>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <div className="row"><Globe {...I} /><strong style={{ fontSize: 14.5 }}>{d.name}</strong>{d.isPrimary && <span className="tag-pill">Primary</span>}
                <span className={d.verifiedAt ? "att-status accepted" : "att-status declined"}>{d.verifiedAt ? "Verified" : "Not verified"}</span><span className="muted" style={{ fontSize: 11.5 }}>{d.mailboxes} mailboxes</span></div>
              <div className="row">
                <button className="btn" disabled={busy === d.id} onClick={() => void run(d.id, () => api(`admin/domains/${d.id}/verify`, { method: "POST" }), (r) => ((r as { ownership: boolean }).ownership ? "DNS checked — ownership verified" : "Verification record not found yet (DNS can take a while)"))}><RefreshCw {...I} />Check DNS</button>
                <button className="btn" disabled={busy === d.id} onClick={() => { if (!d.hasDkim || confirm("Generate a new DKIM key? Publish the new record before old mail stops verifying.")) void run(d.id, () => api(`admin/domains/${d.id}/dkim`, { method: "POST" }), () => "DKIM key generated — publish the DKIM record"); }}><KeyRound {...I} />{d.hasDkim ? "Rotate DKIM key" : "Generate DKIM key"}</button>
                {!d.isPrimary && d.verifiedAt && <button className="btn" onClick={() => void run(d.id, () => api(`admin/domains/${d.id}/primary`, { method: "POST" }), () => "Primary domain changed")}>Make primary</button>}
                {!d.isPrimary && d.mailboxes === 0 && <button className="btn btn-danger" onClick={() => { if (confirm(`Remove ${d.name}?`)) void run(d.id, () => api(`admin/domains/${d.id}`, { method: "DELETE" }), () => "Domain removed"); }}><Trash2 {...I} /></button>}
              </div>
            </div>
            <table className="table" style={{ fontSize: 11.5 }}>
              <thead><tr><th>Purpose</th><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead>
              <tbody>
                {d.records.map((r) => {
                  const key = r.purpose.startsWith("Ownership") ? "ownership" : r.type === "MX" ? "mx" : r.purpose.includes("SPF") ? "spf" : r.purpose.includes("DKIM") ? "dkim" : "dmarc";
                  const s = chk[key];
                  return (
                    <tr key={r.purpose}>
                      <td>{r.purpose}</td><td>{r.type}</td><td style={{ wordBreak: "break-all" }}>{r.name}</td>
                      <td style={{ wordBreak: "break-all", maxWidth: 360 }}><code style={{ fontSize: 11 }}>{r.value}</code> <button className="icon-btn sm" title="Copy" onClick={() => void navigator.clipboard.writeText(r.value)}><Copy size={14} /></button></td>
                      <td className={s === true ? "" : "muted"}>{s === undefined ? "Not checked" : s ? "Found" : "Missing"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {typeof chk.checkedAt === "string" && <div className="muted" style={{ fontSize: 11 }}>Last checked {fmtDate(chk.checkedAt)}</div>}
          </div>
        );
      })}
    </div>
  );
}

function AuditTable({ rows }: { rows: AuditRow[] }) {
  if (!rows.length) return <div className="muted">No activity yet.</div>;
  return (
    <table className="table"><tbody>
      {rows.map((r) => (
        <tr key={r.id}>
          <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
          <td>{r.actor ?? "System"}</td>
          <td>{ACTION[r.action] ?? r.action}{r.meta && typeof r.meta.address === "string" ? <span className="muted"> · {r.meta.address}</span> : typeof r.meta?.name === "string" ? <span className="muted"> · {r.meta.name}</span> : null}</td>
        </tr>
      ))}
    </tbody></table>
  );
}

function AuditSection() {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [filter, setFilter] = useState("");
  useEffect(() => { void api<AuditRow[]>(`admin/audit${filter ? `?action=${filter}` : ""}`).then(setRows); }, [filter]);
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Audit log</h2>
        <select className="input" style={{ width: 220 }} value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">All activity</option><option value="admin.user">User administration</option><option value="admin.domain">Domains</option><option value="user.">Account security</option><option value="mail.">Mail deletions</option><option value="admin.ediscovery">eDiscovery</option><option value="admin.migration">Migration</option>
        </select></div>
      <AuditTable rows={rows} />
      {rows.length === 100 && <button className="btn" onClick={() => void api<AuditRow[]>(`admin/audit?before=${encodeURIComponent(rows[rows.length - 1]!.createdAt)}${filter ? `&action=${filter}` : ""}`).then((more) => setRows([...rows, ...more]))}>Load older</button>}
    </div>
  );
}

function OrgSection({ onName }: { onName: (n: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  useEffect(() => { api<{ org: { name: string } }>("admin/overview").then((r) => setName(r.org.name)); }, []);
  return (
    <div className="admin-page">
      <h2>Organization</h2>
      <form className="row" onSubmit={async (e) => { e.preventDefault(); try { await api("admin/org", { method: "PATCH", body: { name } }); onName(name); toast({ text: "Organization updated" }); } catch (err) { toast({ text: (err as Error).message }); } }}>
        <input className="input" style={{ maxWidth: 360 }} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary">Save</button>
      </form>
    </div>
  );
}
