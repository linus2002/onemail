"use client";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { SideToggle } from "../SideDrawer";
import { Activity, DatabaseBackup, FolderSync, LogIn, LogOut, Download, Upload, Archive, ArrowLeft, Inbox, ArrowLeftRight, FileSearch, AtSign, BarChart3, Building2, FileLock2, LockKeyhole, ShieldAlert, Check, Copy, Globe, KeyRound, LayoutDashboard, MailPlus, RefreshCw, ScrollText, ShieldCheck, Trash2, UserPlus, Users, UsersRound, X } from "lucide-react";
import { AliasesModal, AliasesSection, GroupsSection } from "./GroupsAliases";
import { MailPoliciesSection, SpamControlSection } from "./PoliciesSpam";
import { SecuritySection } from "./Security";
import { Logo } from "../Logo";
import { ReportsSection, RetentionSection, TrafficChart, type Counts } from "./ReportsRetention";
import { EdiscoverySection, MigrationSection } from "./MigrationDiscovery";
import { SharedMailboxesSection } from "./SharedMailboxes";
import { BackupsSection } from "./Backups";
import { StatusSection } from "./Status";
import { api, ApiError } from "../api";
import { Modal, ToastProvider, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { configureRegion, fmt as fmtDate, fromInput } from "../time";
import { AssignRoleModal, accessNow, can, RolesSection, setAccess } from "./Roles";
import { ImportUsersModal } from "./UserImport";
import { DirectorySection } from "./Directory";
import { SingleSignOnSection } from "./SingleSignOn";
import { askConfirm, askPrompt, errText, showAlert } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { clearAllHistory } from "../mail/search-history";

type Section = "status" | "backups" | "directory" | "sso" | "roles" | "dashboard" | "users" | "groups" | "shared" | "aliases" | "policies" | "spam" | "security" | "reports" | "retention" | "ediscovery" | "migration" | "domains" | "audit" | "org";
interface UserRow { id: string; email: string; displayName: string; role: "super_admin" | "admin" | "user"; customRoleId: string | null; customRoleName: string | null; status: "active" | "suspended" | "deleted"; mfa: boolean; lastLogin: string | null; usedBytes: number; quotaBytes: number; isSelf: boolean; mailboxId: string | null; aliases: string[]; recovery: boolean; forwarding: boolean; directory: boolean }
interface Invite { id: string; address: string; displayName: string; role: string; notifyEmail: string | null; createdAt: string; expiresAt: string; expired: boolean }
type RecordKey = "ownership" | "mx" | "spf" | "dkim" | "dkimNext" | "dmarc" | "tlsrpt" | "mtaSts" | "mtaStsHost" | "bimi";
interface DnsCheck { checkedAt?: string; details?: Partial<Record<RecordKey, { status: RecordStatus; note?: string }>>; [k: string]: unknown }
interface Domain {
  id: string; name: string; isPrimary: boolean; verifiedAt: string | null; mailboxes: number; lastDnsCheck: DnsCheck | null;
  dkim: { selector: string; status: "none" | "waiting" | "signing"; nextSelector: string | null; retired: { selector: string; name: string; removableAfter: string } | null };
  records: { key: RecordKey; purpose: string; type: string; name: string; value: string }[];
  aliasOf: { id: string; name: string } | null; aliases: string[];
  catchAll: { mailboxId: string; address: string; disabled: boolean } | null;
  disclaimer: { text: string; externalOnly: boolean } | null;
  bimi: { url: string; certUrl: string | null; sha256: string; updatedAt: string } | null;
  mtaSts: { mode: "testing" | "enforce" } | null;
  warmup: { startedAt: string; startPerDay: number; capToday: number | null } | null;
}
interface MailboxTarget { id: string; address: string; displayName: string; kind: string }
interface AuditRow { id: string; action: string; targetType: string | null; targetId: string | null; meta: Record<string, unknown> | null; createdAt: string; actor: string | null; actorEmail: string | null }
const I = { size: 18, strokeWidth: 1.6 } as const;
const ROLE: Record<string, string> = { super_admin: "Super admin", admin: "Admin", user: "User" };
const ACTION: Record<string, string> = {
  "org.create": "Created the organization", "admin.user.invite": "Invited a user", "user.invite_accept": "Accepted an invitation", "admin.user.update": "Updated a user",
  "admin.user.delete": "Deleted a user", "admin.user.sign_out": "Signed a user out", "admin.user.invite_resend": "Resent an invitation", "admin.user.invite_revoke": "Revoked an invitation",
  "admin.domain.add": "Added a domain", "admin.domain.verify": "Checked domain DNS", "admin.domain.dkim_generate": "Generated a DKIM key", "admin.domain.dkim_rotate": "Started a DKIM key rotation", "admin.domain.dkim_rotate_cancel": "Cancelled a DKIM key rotation", "admin.domain.dkim_active": "DKIM signing started", "admin.domain.verified": "Domain verified", "admin.domain.primary": "Changed the primary domain",
  "admin.domain.remove": "Removed a domain", "admin.domain.mta_sts": "Changed the MTA-STS policy", "admin.domain.warmup": "Changed sending warm-up", "mail.merge_start": "Started a mail merge", "admin.audit.retention": "Changed audit log retention", "admin.org.logo": "Changed the logo", "admin.org.logo_remove": "Removed the logo", "admin.org.announce": "Posted an announcement", "admin.org.announce_end": "Ended an announcement", "admin.audit.export": "Exported the audit log", "mail.share_link": "Created a message link", "mail.share_revoke": "Turned off a message link", "admin.domain.alias_set": "Made a domain an alias", "admin.domain.alias_remove": "Removed a domain alias",
  "admin.group.calendar": "Changed a group calendar", "admin.group.archive_on": "Turned on a group archive", "admin.group.archive_off": "Turned off a group archive", "admin.domain.bimi": "Set a brand logo (BIMI)", "admin.domain.bimi_remove": "Removed a brand logo (BIMI)", "admin.domain.catch_all_set": "Set a catch-all address", "admin.domain.catch_all_remove": "Turned off a catch-all address", "admin.org.update": "Updated the organization", "user.password_change": "Changed their password", "user.mfa_enable": "Turned on two-factor",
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
  "user.api_token_create": "Created an API token", "user.api_token_revoke": "Revoked an API token", "user.webhook_create": "Added a webhook", "user.webhook_delete": "Deleted a webhook", "user.smime_import": "Imported an S/MIME certificate", "user.smime_remove": "Removed an S/MIME certificate", "admin.backup.snapshot": "Backed up a mailbox", "admin.backup.restore": "Restored from a backup", "admin.user.restore": "Restored a deleted user",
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
  if (!ready) return <LoadingMail />;
  return <ToastProvider><Suspense fallback={<LoadingMail />}><Console /></Suspense></ToastProvider>;
}

const SECTIONS: Section[] = ["status", "backups", "directory", "sso", "roles", "dashboard", "users", "groups", "shared", "aliases", "policies", "spam", "security", "reports", "retention", "ediscovery", "migration", "domains", "audit", "org"];

function Console() {
  // The open section lives in the URL (?section=users), so a refresh keeps it and Back/Forward move between sections.
  const params = useSearchParams();
  const fromUrl = params.get("section");
  const section: Section = SECTIONS.includes(fromUrl as Section) ? (fromUrl as Section) : "dashboard";
  const setSection = useCallback((s: Section) => {
    const q = new URLSearchParams(window.location.search);
    if (s === "dashboard") q.delete("section"); else q.set("section", s);
    if (q.toString() === new URLSearchParams(window.location.search).toString()) return;
    window.history.pushState(null, "", `${window.location.pathname}${q.size ? `?${q}` : ""}`);
  }, []);
  const [orgName, setOrgName] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const toast = useToast();
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      clearAllHistory();
      const r = await api<{ next: { email: string } | null; redirect?: string | null }>("auth/logout", { method: "POST" });
      window.location.href = r.redirect ?? (r.next ? "/mail" : "/login");
    } catch (e) { setSigningOut(false); toast({ text: `Couldn't sign out: ${errText(e)}`, kind: "error" }); }
  };
  const ALL: [Section, string, typeof Users][] = [["dashboard", "Dashboard", LayoutDashboard], ["users", "Users", Users], ["groups", "Groups", UsersRound], ["shared", "Shared mailboxes", Inbox], ["aliases", "Email aliases", AtSign], ["policies", "Mail policies", FileLock2], ["spam", "Spam control", ShieldAlert], ["security", "Security policies", LockKeyhole], ["reports", "Reports", BarChart3], ["status", "Status", Activity], ["retention", "Retention", Archive], ["ediscovery", "eDiscovery", FileSearch], ["migration", "Migration", ArrowLeftRight], ["backups", "Backups", DatabaseBackup], ["domains", "Domains", Globe], ["audit", "Audit log", ScrollText], ["org", "Organization", Building2], ["directory", "Directory sync", FolderSync], ["sso", "Single sign-on", LogIn], ["roles", "Admin roles", KeyRound]];
  // Each section needs a permission; the server checks the same table for every request.
  const NEED: Record<Section, string | null> = { dashboard: null, users: "users", groups: "groups", aliases: "groups", shared: "shared", policies: "policies", spam: "spam", security: "security",
    reports: "reports", status: "reports", retention: "retention", ediscovery: "ediscovery", migration: "migration", backups: "backups", domains: "domains", audit: "audit", org: "org", roles: "__full", directory: "directory", sso: "__full" };
  const NAV = ALL.filter(([k]) => { const n = NEED[k]; return n === null || (n === "__full" ? accessNow().full : can(n)); });
  useEffect(() => { const l = ALL.find(([k]) => k === section)?.[1]; document.title = `${l ? `${l} · ` : ""}Admin console · Relaymail`; }, [section]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="admin-shell">
      <header className="admin-head">
        <SideToggle layout=".admin-shell .app-layout" />
        <Logo size={22} /><span style={{ fontSize: 17 }}>Admin console</span><span className="muted">{orgName}</span>{accessNow().roleName && <span className="tag-pill">{accessNow().roleName}</span>}
        <a className="btn" style={{ marginLeft: "auto" }} href="/mail"><ArrowLeft {...I} />Back to Mail</a>
        <button className="btn" onClick={() => void signOut()} disabled={signingOut} title="Sign out of Relaymail"><LogOut {...I} />{signingOut ? "Signing out…" : "Sign out"}</button>
      </header>
      <div className="app-layout" style={{ minHeight: 0 }}>
        <aside className="app-side" style={{ paddingTop: 10 }}>
          {NAV.map(([k, l, Icon]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} aria-current={section === k ? "page" : undefined} onClick={() => setSection(k)}><Icon {...I} />{l}</button>)}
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
          {section === "backups" && <BackupsSection />}
          {section === "status" && <StatusSection />}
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
  const [d, setD] = useState<{ org: { name: string }; users: { active: number; suspended: number; admins: number; invited: number }; storage: { used: number; quota: number; n: number }; domains: { id: string; name: string; verified: boolean; dkim: "none" | "waiting" | "signing"; isPrimary: boolean }[]; recent: AuditRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); api<NonNullable<typeof d>>("admin/overview").then((r) => { setD(r); onName(r.org.name); }, (e) => setError(errText(e))); }, [onName]);
  useEffect(load, [load]);
  if (error) return <div className="admin-page"><h2>Dashboard</h2><LoadError error={error} onRetry={load} what="the dashboard" /></div>;
  if (!d) return <LoadingMail />;
  const tiles: [string, string | number, Section][] = [["Active users", d.users.active, "users"], ["Pending invitations", d.users.invited, "users"], ["Administrators", d.users.admins, "users"], ["Suspended", d.users.suspended, "users"]];
  return (
    <div className="admin-page">
      <h2>Dashboard</h2>
      <div className="tiles">
        {tiles.map(([l, v, s]) => <button key={l} className="tile" onClick={() => go(s)}><span className="muted">{l}</span><span className="tile-num">{v}</span></button>)}
        <div className="tile"><span className="muted">Storage used</span><span className="tile-num" style={{ fontSize: 18 }}>{formatSize(d.storage.used)}</span><span className="muted" style={{ fontSize: 11 }}>of {formatSize(d.storage.quota)} across {d.storage.n} mailboxes</span></div>
      </div>
      {can("reports") && <DashboardTraffic go={go} />}
      <h3>Domains</h3>
      <table className="table"><tbody>
        {d.domains.map((x) => <tr key={x.id}><td>{x.name}{x.isPrimary && <span className="tag-pill" style={{ marginLeft: 8 }}>Primary</span>}</td><td className={x.verified ? "" : "error"}>{x.verified ? "Verified" : "Not verified"}</td><td className="muted">{x.dkim === "signing" ? "DKIM signing" : x.dkim === "waiting" ? "DKIM waiting for DNS" : "No DKIM key"}</td><td>{can("domains") && <button className="btn" onClick={() => go("domains")}>Manage</button>}</td></tr>)}
      </tbody></table>
      <h3>Recent activity</h3>
      <AuditTable rows={d.recent} />
    </div>
  );
}

/** Dashboard: mail traffic and spam for the last 7 days (from the same counters as Reports). */
function DashboardTraffic({ go }: { go: (s: Section) => void }) {
  const [r, setR] = useState<{ totals: Counts; daily: (Counts & { day: string })[] } | null>(null);
  useEffect(() => { void api<NonNullable<typeof r>>("admin/reports?days=7").then(setR, () => undefined); }, []);
  if (!r) return null;
  const t = r.totals;
  const spamShare = t.received + t.spam ? Math.round((t.spam / (t.received + t.spam)) * 100) : 0;
  const tiles: [string, number, string?][] = [
    ["Mail received", t.received], ["Mail sent", t.sent],
    ["Moved to spam", t.spam, `${spamShare}% of incoming mail`], ["Held in quarantine", t.quarantined], ["Refused", t.rejected], ["Bounced", t.bounced],
  ];
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}><h3>Mail in the last 7 days</h3><button className="btn" onClick={() => go("reports")}>Full report</button></div>
      <div className="tiles">
        {tiles.map(([l, v, sub]) => <button key={l} className="tile" onClick={() => go(l === "Moved to spam" || l === "Held in quarantine" ? "spam" : "reports")}><span className="muted">{l}</span><span className="tile-num">{v.toLocaleString()}</span>{sub && <span className="muted" style={{ fontSize: 11 }}>{sub}</span>}</button>)}
      </div>
      <TrafficChart daily={r.daily} />
    </>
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
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    void api<UserRow[]>("admin/users").then(setUsers, (e) => setError(errText(e)));
    if (can("users")) void api<Invite[]>("admin/invitations").then(setInvites, (e) => setError(errText(e)));
  }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } };

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Users</h2>{can("users") && <div className="row"><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: "All users", onClick: () => { window.location.href = "/api/admin/users/export"; } },
                  { label: "All users and pending invitations", onClick: () => { window.location.href = "/api/admin/users/export?invitations=1"; } },
                ])}><Download {...I} />Export CSV</button><button className="btn" onClick={() => setImporting(true)}><Upload {...I} />Import CSV</button><button className="btn btn-primary" onClick={() => setInviting(true)}><UserPlus {...I} />Invite user</button></div>}</div>
      {error && <LoadError error={error} onRetry={load} what="the user list" />}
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
                { label: "Create password reset link…", onClick: () => void api<{ url: string; emailedTo: string | null }>(`admin/users/${u.id}/password-reset`, { method: "POST" }).then((r) => setResetLink({ address: u.email, ...r }), (e: Error) => toast({ text: e.message, kind: "error" })) },
                { label: "Require password change", onClick: () => void run(() => api(`admin/users/${u.id}/require-password-change`, { method: "POST" }), "They will choose a new password next time they open Mail") },
                { label: "Sign out of all devices", onClick: () => void run(() => api(`admin/users/${u.id}/sign-out`, { method: "POST" }), "Signed out everywhere") },
                { label: "Reset two-factor…", onClick: async () => { if (await askConfirm(`Reset two-factor for ${u.displayName}? Their authenticator app, passkeys and recovery codes are removed and they are signed out everywhere. Only do this after confirming who is asking (for example by phone): anyone with their password could then sign in with it alone.`)) void run(() => api(`admin/users/${u.id}/reset-mfa`, { method: "POST" }), "Two-factor reset. They were emailed and can set it up again."); } },
                { label: "Change storage quota…", onClick: async () => { const gb = await askPrompt("Mailbox quota in GB", String(Math.round(u.quotaBytes / 1024 ** 3)), { title: `Storage quota for ${u.displayName}` }); if (gb && !(Number(gb) > 0)) { toast({ text: "Enter a number of GB greater than 0" }); return; } if (gb && Number(gb) > 0) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { quotaBytes: Math.round(Number(gb) * 1024 ** 3) } }), "Quota updated"); } },
                { divider: true, label: "" },
                { label: "Delete user", danger: true, onClick: async () => { if (await askConfirm(`Delete ${u.displayName}? They can no longer sign in and their mailbox stops receiving mail. Data is kept.`)) void run(() => api(`admin/users/${u.id}`, { method: "DELETE" }), "User deleted"); } },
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
                <button className="btn" onClick={() => void api<{ url: string; emailed: boolean }>(`admin/invitations/${v.id}/resend`, { method: "POST" }).then((r) => { setLink({ address: v.address, ...r }); load(); }, (e: Error) => toast({ text: e.message, kind: "error" }))}><RefreshCw {...I} />New link</button>{" "}
                <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Revoke the invitation for ${v.address}?`)) void run(() => api(`admin/invitations/${v.id}`, { method: "DELETE" }), "Invitation revoked"); }}><X {...I} />Revoke</button>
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
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Domain[]>("admin/domains").then((d) => { setDomains(d); setF((x) => ({ ...x, domainId: d.find((y) => y.isPrimary)?.id ?? d[0]?.id ?? "" })); }, (e) => setError(`Couldn't load domains: ${errText(e)}`)); }, []);
  const domain = domains.find((d) => d.id === f.domainId);
  return (
    <Modal title="Invite user" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); if (busy) return; setError(null); setBusy(true);
        try { onCreated(await api("admin/invitations", { body: f })); } catch (err) { setError(err instanceof ApiError ? err.message : String(err)); } finally { setBusy(false); }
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
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}><MailPlus {...I} />{busy ? "Creating…" : "Create invitation"}</button></div>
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
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), () => void showAlert("Couldn't copy the link. Select it and copy it yourself."))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? "Copied" : "Copy"}</button></div>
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
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), () => void showAlert("Couldn't copy the link. Select it and copy it yourself."))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? "Copied" : "Copy"}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>Anyone with this link can take over the account, so share it privately (in person or by phone, not to their Relaymail inbox). It works once, expires in 24 hours, and cancels earlier reset links. Their current password keeps working until they use it.</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

type RecordStatus = "ok" | "warning" | "missing" | "wrong" | "error";
const RECORD_STATUS: Record<RecordStatus, [string, string]> = {
  ok: ["Found", "accepted"], warning: ["Found, see note", "tentative"], missing: ["Missing", "declined"], wrong: ["Needs fixing", "declined"], error: ["Couldn't check", "tentative"],
};

function DkimSummary({ d, chk }: { d: Domain; chk: DnsCheck }) {
  const k = d.dkim;
  const line = (key: string, text: React.ReactNode) => <div key={key} className="muted" style={{ fontSize: 12 }}>{text}</div>;
  return (
    <div style={{ display: "grid", gap: 4, margin: "8px 0" }}>
      {k.status === "none" && line("none", <>Outgoing mail isn&apos;t signed. Generate a DKIM key and publish it so receivers can tell your mail is genuine.</>)}
      {k.status === "waiting" && line("waiting", <>Signing starts as soon as the <strong>{k.selector}._domainkey</strong> record is found{d.verifiedAt ? "" : " and the domain is verified"}. Publish it, then press Check DNS (Relaymail also checks every hour).</>)}
      {k.status === "signing" && line("signing", <><ShieldCheck size={13} style={{ verticalAlign: -2 }} /> Outgoing mail is signed with DKIM key <strong>{k.selector}</strong>.</>)}
      {k.nextSelector && line("next", <>Key rotation in progress: publish the new signing key record. Mail stays signed with <strong>{k.selector}</strong> until the record for <strong>{k.nextSelector}</strong> is found{chk.details?.dkimNext?.status === "missing" ? " (not found yet)" : ""}.</>)}
      {k.retired && line("retired", new Date(k.retired.removableAfter) <= new Date()
        ? <>You can now delete the old key&apos;s record <code>{k.retired.name}</code>.</>
        : <>Keep the old key&apos;s record <code>{k.retired.name}</code> until {fmtDate(k.retired.removableAfter)}, then delete it.</>)}
    </div>
  );
}

/** Footer added to mail sent from the domain. */
function Disclaimer({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: string) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(d.disclaimer?.text ?? "");
  const [externalOnly, setExternalOnly] = useState(d.disclaimer?.externalOnly ?? true);
  if (!open) return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>Disclaimer</span>
      <span>{d.disclaimer ? `${d.disclaimer.externalOnly ? "Added when someone outside the organization receives the mail" : "Added to all mail"}: "${d.disclaimer.text.slice(0, 60)}${d.disclaimer.text.length > 60 ? "…" : ""}"` : "None"}</span>
      <button className="btn" onClick={() => setOpen(true)}>{d.disclaimer ? "Edit" : "Add"}</button>
    </div>
  );
  return (
    <div style={{ display: "grid", gap: 6, margin: "8px 0", fontSize: 12.5 }}>
      <label className="muted">Disclaimer for mail sent from @{d.name} (plain text, up to 2,000 characters)
        <textarea className="input" rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} placeholder="This email and any attachments are confidential…" />
      </label>
      <label className="row muted"><input type="checkbox" checked={externalOnly} onChange={(e) => setExternalOnly(e.target.checked)} /> Only when someone outside the organization receives the message</label>
      <div className="row">
        <button className="btn btn-primary" disabled={busy} onClick={() => { run(() => api(`admin/domains/${d.id}/disclaimer`, { method: "PUT", body: { disclaimer: { text, externalOnly } } }), text.trim() ? "Disclaimer saved" : "Disclaimer removed"); setOpen(false); }}>Save</button>
        {d.disclaimer && <button className="btn" disabled={busy} onClick={() => { run(() => api(`admin/domains/${d.id}/disclaimer`, { method: "PUT", body: { disclaimer: null } }), "Disclaimer removed"); setText(""); setOpen(false); }}>Remove</button>}
        <button className="btn btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      <span className="muted" style={{ fontSize: 11.5 }}>Added below the message, whether it's sent from Relaymail on the web or from a desktop or phone app. Signed or encrypted mail from apps is left unchanged.</span>
    </div>
  );
}

/** BIMI: the brand logo receivers show next to mail from this domain. */
function BrandLogo({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => void }) {
  const [open, setOpen] = useState(false);
  const [svg, setSvg] = useState<string | null>(null);
  const [certUrl, setCertUrl] = useState(d.bimi?.certUrl ?? "");
  const saved = (r: unknown) => { const w = (r as { warnings?: string[] }).warnings ?? []; return `Brand logo saved — publish the BIMI record below${w.length ? `. ${w.join(" ")}` : ""}`; };
  if (!open) return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>Brand logo</span>
      {d.bimi
        ? <><img src={`${d.bimi.url}?v=${d.bimi.sha256.slice(0, 12)}`} alt="" width={28} height={28} style={{ borderRadius: "50%", border: "1px solid var(--border)", background: "#fff" }} /><span>BIMI logo{d.bimi.certUrl ? " with a mark certificate" : ""}</span></>
        : <span>None — receivers such as Gmail, Yahoo and Apple Mail can show your logo next to your mail (BIMI)</span>}
      <button className="btn" onClick={() => { setSvg(null); setCertUrl(d.bimi?.certUrl ?? ""); setOpen(true); }}>{d.bimi ? "Change" : "Add"}</button>
    </div>
  );
  const pick = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 32 * 1024) { await showAlert(`"${f.name}" is ${Math.ceil(f.size / 1024)} KB. BIMI logos can be at most 32 KB.`, { title: "Logo too large" }); return; }
    setSvg(await f.text());
  };
  return (
    <div style={{ display: "grid", gap: 6, margin: "8px 0", fontSize: 12.5 }}>
      <div className="muted">Brand logo for @{d.name}: a square SVG in the SVG Tiny PS profile (baseProfile=&quot;tiny-ps&quot;, a &lt;title&gt;, no scripts, links or embedded images), up to 32 KB. Most design tools can export it; the file is checked when you save.</div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <label className="btn"><Upload {...I} />{svg ? "Choose another file" : d.bimi ? "Replace logo" : "Choose SVG file"}<input type="file" accept=".svg,image/svg+xml" hidden onChange={(e) => void pick(e.target.files?.[0])} /></label>
        {svg && <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} alt="Preview" width={48} height={48} style={{ borderRadius: "50%", border: "1px solid var(--border)", background: "#fff" }} />}
      </div>
      <label className="muted">Mark certificate address (optional: a VMC or CMC .pem from a certificate authority; Gmail and Apple Mail need one)
        <input className="input" type="url" placeholder="https://example.com/bimi/vmc.pem" value={certUrl} onChange={(e) => setCertUrl(e.target.value)} />
      </label>
      <div className="row">
        <button className="btn btn-primary" disabled={busy || (!svg && !d.bimi)} onClick={() => { run(() => api(`admin/domains/${d.id}/bimi`, { method: "PUT", body: { ...(svg ? { svg } : {}), certUrl: certUrl.trim() } }), saved); setOpen(false); }}>Save</button>
        {d.bimi && <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm("Remove the brand logo? Delete the BIMI record from DNS too, or receivers will keep looking for it.")) { run(() => api(`admin/domains/${d.id}/bimi`, { method: "PUT", body: { svg: null } }), () => "Brand logo removed"); setOpen(false); } }}>Remove</button>}
        <button className="btn btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      <span className="muted" style={{ fontSize: 11.5 }}>Receivers show the logo only when DMARC for the domain is enforced (p=quarantine or p=reject). The logo is published at a public address so receivers can fetch it.</span>
    </div>
  );
}

/** Warm-up: caps mail to outside recipients per day, doubling daily, for a new domain or server. */
function Warmup({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => void }) {
  const on = Boolean(d.warmup && d.warmup.capToday !== null);
  return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>Warm-up</span>
      <span>{on ? `On: up to ${d.warmup!.capToday!.toLocaleString()} outside recipients today, doubling every day` : d.warmup ? "Finished" : "Off"}</span>
      <button className="btn" disabled={busy} onClick={() => run(() => api(`admin/domains/${d.id}/warmup`, { method: "PUT", body: { on: !on } }), () => (on ? "Warm-up turned off" : "Warm-up started: 50 outside recipients today, doubling daily"))}>{on ? "Stop" : "Start warm-up"}</button>
      {!on && <span style={{ fontSize: 11.5 }}>For a new domain or a new sending server: starts at 50 outside recipients a day and doubles daily, so receivers learn to trust it.</span>}
    </div>
  );
}

/** MTA-STS: tells other mail servers to deliver to this domain only over verified TLS. */
function MtaSts({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => void }) {
  const mode = d.mtaSts?.mode ?? "off";
  const change = async (next: "off" | "testing" | "enforce") => {
    if (next === mode) return;
    const confirm = next === "enforce" ? `Enforce MTA-STS for ${d.name}? Servers that honour it will only deliver over TLS with a valid certificate for this server, and keep doing so for a week even if you turn it off. Try "Testing" first and check the TLS reports.`
      : next === "off" ? `Turn off MTA-STS for ${d.name}? Delete the _mta-sts record too. Senders that cached the policy keep applying it until it expires (up to a week).` : null;
    if (confirm && !await askConfirm(confirm)) return;
    run(() => api(`admin/domains/${d.id}/mta-sts`, { method: "PUT", body: { mode: next } }), (r) => {
      const w = (r as { warnings?: string[] }).warnings ?? [];
      return `${next === "off" ? "MTA-STS turned off" : "MTA-STS policy updated — publish the records below"}${w.length ? `. ${w.join(" ")}` : ""}`;
    });
  };
  return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>MTA-STS</span>
      <select className="input" style={{ width: "auto" }} disabled={busy || (!d.verifiedAt && mode === "off")} value={mode} onChange={(e) => void change(e.target.value as "off" | "testing" | "enforce")} aria-label="MTA-STS policy">
        <option value="off">Off</option><option value="testing">Testing: report problems, still deliver</option><option value="enforce">Enforce: refuse delivery without verified TLS</option>
      </select>
      <span>{!d.verifiedAt && mode === "off" ? "Verify the domain first." : mode === "off" ? "Other servers may deliver mail to you without encryption." : "Publish the MTA-STS records below. mta-sts." + d.name + " needs a TLS certificate on the web server."}</span>
    </div>
  );
}

type ReportSummary = {
  days: number;
  dmarc: { total: number; passed: number; failed: number; reports: { reporter: string; beginAt: string; endAt: string; messages: number; policy: Record<string, string> }[];
    sources: { sourceIp: string; hostName: string | null; total: number; passed: number; failed: number; quarantined: number; rejected: number; dkimDomains: string[]; spfDomains: string[] }[] };
  tls: { success: number; failure: number; failuresByType: { resultType: string; count: number }[]; reports: { reporter: string; beginAt: string; endAt: string; policyType: string; success: number; failure: number }[] };
  addresses: { dmarc: string; tls: string };
};
const pct = (n: number, of: number) => (of ? `${Math.round((n / of) * 1000) / 10}%` : "–");
const day = (s: string) => new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** DMARC aggregate reports and TLS reports received for one domain. */
function DomainReports({ d, onClose }: { d: Domain; onClose: () => void }) {
  const [days, setDays] = useState(30);
  const [r, setR] = useState<ReportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); setR(null); api<ReportSummary>(`admin/domains/${d.id}/reports?days=${days}`).then(setR, (e) => setError(errText(e))); }, [d.id, days]);
  useEffect(load, [load]);
  const n = (x: number) => x.toLocaleString();
  return (
    <Modal title={`Reports for ${d.name}`} onClose={onClose}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <select className="input" style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">
          <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option><option value={365}>Last year</option>
        </select>
      </div>
      {error && <LoadError error={error} onRetry={load} what="the reports" />}
      {!r && !error && <div className="muted">Loading…</div>}
      {r && <>
        <h3 style={{ margin: "8px 0 2px" }}>Who sends mail as @{d.name} (DMARC)</h3>
        {r.dmarc.total === 0
          ? <div className="muted" style={{ fontSize: 12.5 }}>No DMARC reports in this period. Receivers such as Gmail, Yahoo and Microsoft send them daily to the rua= address of your DMARC record; make sure it includes <code>mailto:{r.addresses.dmarc}</code>.</div>
          : <>
            <div className="row" style={{ gap: 18, flexWrap: "wrap", fontSize: 13 }}>
              <span><strong>{n(r.dmarc.total)}</strong> messages reported</span>
              <span className="att-status accepted">{pct(r.dmarc.passed, r.dmarc.total)} passed DMARC</span>
              {r.dmarc.failed > 0 && <span className="att-status declined">{n(r.dmarc.failed)} failed</span>}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>A source that fails is either a service you use that isn&apos;t set up to sign for your domain (add it to SPF or give it a DKIM key), or someone forging your address.</div>
            <table className="table" style={{ fontSize: 11.5 }}>
              <thead><tr><th>Sending server</th><th>Messages</th><th>Passed</th><th>Failed</th><th>Authenticated as</th></tr></thead>
              <tbody>{r.dmarc.sources.map((s) => (
                <tr key={s.sourceIp}>
                  <td style={{ wordBreak: "break-all" }}>{s.sourceIp}{s.hostName && <div className="muted">{s.hostName}</div>}</td>
                  <td>{n(s.total)}</td>
                  <td>{pct(s.passed, s.total)}</td>
                  <td className={s.failed ? "error" : ""}>{n(s.failed)}{s.failed > 0 && (s.quarantined || s.rejected) ? <div className="muted">{s.rejected ? `${n(s.rejected)} rejected` : ""}{s.rejected && s.quarantined ? ", " : ""}{s.quarantined ? `${n(s.quarantined)} sent to spam` : ""}</div> : null}</td>
                  <td className="muted" style={{ wordBreak: "break-all" }}>{s.dkimDomains.length ? `DKIM: ${s.dkimDomains.join(", ")}` : "No DKIM"}{" · "}{s.spfDomains.length ? `SPF: ${s.spfDomains.join(", ")}` : "No SPF"}</td>
                </tr>
              ))}</tbody>
            </table>
            <details><summary className="muted" style={{ fontSize: 12 }}>{r.dmarc.reports.length} most recent reports</summary>
              <table className="table" style={{ fontSize: 11.5 }}><tbody>{r.dmarc.reports.map((x, i) => <tr key={i}><td>{x.reporter}</td><td className="muted">{day(x.beginAt)} – {day(x.endAt)}</td><td>{n(x.messages)} messages</td><td className="muted">p={x.policy.p ?? "?"}</td></tr>)}</tbody></table>
            </details>
          </>}
        <h3 style={{ margin: "14px 0 2px" }}>Encrypted delivery to you (TLS reports)</h3>
        {r.tls.success + r.tls.failure === 0
          ? <div className="muted" style={{ fontSize: 12.5 }}>No TLS reports in this period. Senders such as Google and Microsoft send them to the address in your TLS-RPT record (<code>mailto:{r.addresses.tls}</code>).</div>
          : <>
            <div className="row" style={{ gap: 18, flexWrap: "wrap", fontSize: 13 }}>
              <span><strong>{n(r.tls.success + r.tls.failure)}</strong> connections reported</span>
              <span className="att-status accepted">{pct(r.tls.success, r.tls.success + r.tls.failure)} encrypted successfully</span>
              {r.tls.failure > 0 && <span className="att-status declined">{n(r.tls.failure)} failed</span>}
            </div>
            {r.tls.failuresByType.length > 0 && <div className="muted" style={{ fontSize: 12 }}>Failures: {r.tls.failuresByType.map((f) => `${f.resultType} (${n(f.count)})`).join(", ")}. With MTA-STS enforced, these messages weren&apos;t delivered by senders that honour it.</div>}
            <details><summary className="muted" style={{ fontSize: 12 }}>{r.tls.reports.length} most recent reports</summary>
              <table className="table" style={{ fontSize: 11.5 }}><tbody>{r.tls.reports.map((x, i) => <tr key={i}><td>{x.reporter}</td><td className="muted">{day(x.beginAt)} – {day(x.endAt)}</td><td>{x.policyType}</td><td>{n(x.success)} ok · {n(x.failure)} failed</td></tr>)}</tbody></table>
            </details>
          </>}
      </>}
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Close</button></div>
    </Modal>
  );
}

/** Domain alias and catch-all settings for one domain. */
function DomainRouting({ d, domains, targets, busy, run }: { d: Domain; domains: Domain[]; targets: MailboxTarget[]; busy: boolean; run: (fn: () => Promise<unknown>, ok: string) => void }) {
  const [aliasTarget, setAliasTarget] = useState("");
  const pending = d.verifiedAt ? "" : " It takes effect once the domain is verified.";
  if (d.aliasOf) {
    return (
      <div className="muted row" style={{ fontSize: 12.5, margin: "10px 0", flexWrap: "wrap" }}>
        <span>Mail to <strong>name@{d.name}</strong> is delivered to <strong>name@{d.aliasOf.name}</strong>, including its aliases, groups and catch-all.{pending}</span>
        <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(`Stop delivering mail for ${d.name} to ${d.aliasOf!.name}? Mail to ${d.name} will be refused.`)) run(() => api(`admin/domains/${d.id}/alias`, { method: "PUT", body: { targetId: null } }), "Domain alias removed"); }}>Remove alias</button>
      </div>
    );
  }
  const aliasCandidates = domains.filter((x) => x.id !== d.id && !x.aliasOf);
  const canBeAlias = !d.isPrimary && d.mailboxes === 0 && d.aliases.length === 0 && !d.catchAll && aliasCandidates.length > 0;
  const current = d.catchAll;
  return (
    <div style={{ fontSize: 12.5, margin: "10px 0", display: "grid", gap: 8 }}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <span style={{ minWidth: 92 }}>Catch-all</span>
        <select className="input" style={{ maxWidth: 320 }} disabled={busy} value={current?.mailboxId ?? ""}
          onChange={(e) => { const v = e.target.value || null; run(() => api(`admin/domains/${d.id}/catch-all`, { method: "PUT", body: { mailboxId: v } }), v ? "Catch-all address set" : "Catch-all turned off"); }}>
          <option value="">Off: mail to unknown addresses is refused</option>
          {current && !targets.some((t) => t.id === current.mailboxId) && <option value={current.mailboxId}>{current.address || "Unknown mailbox"}{current.disabled ? " (turned off)" : ""}</option>}
          {targets.map((t) => <option key={t.id} value={t.id}>{t.displayName} ({t.address}){t.kind === "shared" ? " · shared" : ""}</option>)}
        </select>
        <span className="muted">{current ? `Mail to any unknown address @${d.name} goes to ${current.address}.${current.disabled ? " That mailbox is turned off, so this mail is refused." : ""}${pending}` : ""}</span>
      </div>
      {d.aliases.length > 0 && <div className="muted">Domain aliases: {d.aliases.join(", ")} (mail to name@alias arrives as name@{d.name})</div>}
      {canBeAlias && (
        <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
          e.preventDefault();
          const t = domains.find((x) => x.id === aliasTarget);
          if (t && await askConfirm(`Make ${d.name} an alias of ${t.name}? Mail to name@${d.name} will be delivered to name@${t.name}.`)) run(() => api(`admin/domains/${d.id}/alias`, { method: "PUT", body: { targetId: t.id } }), `${d.name} is now an alias of ${t.name}`);
        }}>
          <span style={{ minWidth: 92 }}>Domain alias</span>
          <select className="input" style={{ maxWidth: 240 }} value={aliasTarget} onChange={(e) => setAliasTarget(e.target.value)}>
            <option value="">Make this an alias of…</option>
            {aliasCandidates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <button className="btn" disabled={busy || !aliasTarget}>Make alias</button>
        </form>
      )}
    </div>
  );
}

function DomainsSection() {
  const toast = useToast();
  const [domains, setDomains] = useState<Domain[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [targets, setTargets] = useState<MailboxTarget[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reportsFor, setReportsFor] = useState<Domain | null>(null);
  const load = useCallback(() => api<Domain[]>("admin/domains").then((d) => { setDomains(d); setError(null); }, (e) => setError(errText(e))), []);
  useEffect(() => { void load(); void api<MailboxTarget[]>("admin/domains/catch-all-targets").then(setTargets).catch(() => undefined); }, [load]);
  const run = async (id: string, fn: () => Promise<unknown>, ok?: (r: unknown) => string) => {
    setBusy(id);
    try { const r = await fn(); if (ok) toast({ text: ok(r) }); await load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(null); }
  };
  const checked = (r: unknown) => {
    if (resolverDown(r as DnsCheck)) return "DNS couldn't be checked: the server can't reach its DNS resolver";
    const bad = Object.values((r as DnsCheck).details ?? {}).filter((x) => x.status !== "ok").length;
    return bad ? `DNS checked: ${bad} record${bad === 1 ? " needs" : "s need"} attention` : "DNS checked: everything is set up";
  };
  return (
    <div className="admin-page">
      <h2>Domains</h2>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (busy === "new") return; void run("new", () => api("admin/domains", { body: { name } }), () => "Domain added — publish the records below, then check DNS").then(() => setName("")); }}>
        <input className="input" style={{ maxWidth: 320 }} placeholder="example.com" aria-label="Domain name" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={!name.trim() || busy === "new"}>{busy === "new" ? "Adding…" : "Add domain"}</button>
      </form>
      {error && <LoadError error={error} onRetry={() => void load()} what="the domains" />}
      {reportsFor && <DomainReports d={reportsFor} onClose={() => setReportsFor(null)} />}
      {domains.map((d) => {
        const chk: DnsCheck = d.lastDnsCheck ?? {};
        const keyLabel = d.dkim.status === "none" ? "Generate DKIM key" : d.dkim.status === "waiting" ? "New DKIM key" : "Rotate DKIM key";
        const keyConfirm = d.dkim.status === "signing"
          ? (d.dkim.nextSelector ? "Replace the new key that is waiting to be published? You will need to publish the replacement's record instead." : "Start a key rotation? Mail stays signed with the current key until you publish the new key's record.")
          : d.dkim.status === "waiting" ? "Replace the key? If you already published its record, you will have to publish the new value." : null;
        return (
          <div key={d.id} className="post-card" style={{ marginTop: 14 }}>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <div className="row" style={{ flexWrap: "wrap" }}><Globe {...I} /><strong style={{ fontSize: 14.5 }}>{d.name}</strong>{d.isPrimary && <span className="tag-pill">Primary</span>}{d.aliasOf && <span className="tag-pill">Alias of {d.aliasOf.name}</span>}
                <span className={d.verifiedAt ? "att-status accepted" : "att-status declined"}>{d.verifiedAt ? "Verified" : "Not verified"}</span>
                <span className={`att-status ${d.dkim.status === "signing" ? "accepted" : d.dkim.status === "waiting" ? "tentative" : ""}`}>{d.dkim.status === "signing" ? "DKIM signing" : d.dkim.status === "waiting" ? "DKIM waiting for DNS" : "No DKIM"}</span>
                <span className="muted" style={{ fontSize: 11.5 }}>{d.mailboxes} mailboxes</span></div>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <button className="btn" disabled={busy === d.id} onClick={() => void run(d.id, () => api(`admin/domains/${d.id}/verify`, { method: "POST" }), checked)}><RefreshCw {...I} />Check DNS</button>
                {!d.aliasOf && <button className="btn" onClick={() => setReportsFor(d)}><BarChart3 {...I} />Reports</button>}
                <button className="btn" disabled={busy === d.id} onClick={async () => { if (!keyConfirm || await askConfirm(keyConfirm)) void run(d.id, () => api(`admin/domains/${d.id}/dkim`, { method: "POST" }), (r) => ((r as { rotation: boolean }).rotation ? "New key created — publish the new signing key record" : "DKIM key generated — publish the signing key record")); }}><KeyRound {...I} />{keyLabel}</button>
                {d.dkim.nextSelector && <button className="btn" disabled={busy === d.id} onClick={async () => { if (await askConfirm("Cancel the key rotation? The current key keeps signing.")) void run(d.id, () => api(`admin/domains/${d.id}/dkim/next`, { method: "DELETE" }), () => "Key rotation cancelled"); }}><X {...I} />Cancel rotation</button>}
                {!d.isPrimary && !d.aliasOf && d.verifiedAt && <button className="btn" disabled={busy === d.id} onClick={() => void run(d.id, () => api(`admin/domains/${d.id}/primary`, { method: "POST" }), () => "Primary domain changed")}>Make primary</button>}
                {!d.isPrimary && d.mailboxes === 0 && <button className="btn btn-danger" title={`Remove ${d.name}`} aria-label={`Remove ${d.name}`} disabled={busy === d.id} onClick={async () => { if (await askConfirm(`Remove ${d.name}?`)) void run(d.id, () => api(`admin/domains/${d.id}`, { method: "DELETE" }), () => "Domain removed"); }}><Trash2 {...I} /></button>}
              </div>
            </div>
            <DomainRouting d={d} domains={domains} targets={targets} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, () => ok)} />
            {!d.aliasOf && <Disclaimer d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, () => ok)} />}
            {!d.aliasOf && <BrandLogo d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, ok)} />}
            {!d.aliasOf && <MtaSts d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, ok)} />}
            {!d.aliasOf && <Warmup d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, ok)} />}
            <DkimSummary d={d} chk={chk} />
            {resolverDown(chk) && <div className="banner" role="alert" style={{ margin: "8px 0" }}>None of the records could be looked up. The server can&apos;t reach its DNS resolver. Check DNS_SERVERS in the server&apos;s .env (and that the server can reach those servers on port 53), then press Check DNS again.</div>}
            <table className="table" style={{ fontSize: 11.5 }}>
              <thead><tr><th>Purpose</th><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead>
              <tbody>
                {d.records.map((r) => {
                  // Checks stored before the detailed format only have booleans.
                  const old = chk[r.key];
                  const s = chk.details?.[r.key] ?? (typeof old === "boolean" ? { status: old ? "ok" as const : "missing" as const } : undefined);
                  const [label, cls] = s ? RECORD_STATUS[s.status] : ["Not checked", ""];
                  return (
                    <tr key={r.key}>
                      <td>{r.purpose}</td><td>{r.type}</td><td style={{ wordBreak: "break-all" }}>{r.name}</td>
                      <td style={{ wordBreak: "break-all", maxWidth: 360 }}><code style={{ fontSize: 11 }}>{r.value}</code> <button className="icon-btn sm" title="Copy" onClick={() => void navigator.clipboard.writeText(r.value).then(() => toast({ text: "Copied" }), () => toast({ text: "Couldn't copy; select the value and copy it" }))}><Copy size={14} /></button></td>
                      <td style={{ minWidth: 150 }}><span className={`att-status ${cls}`}>{label}</span>{s?.note && <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>{s.note}</div>}</td>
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

/** Every record's lookup failed (connection refused, timeouts…): the server's resolver is unreachable, not the domain misconfigured. */
function resolverDown(chk: DnsCheck | null | undefined): boolean {
  const all = Object.values(chk?.details ?? {});
  return all.length > 1 && all.every((x) => x?.status === "error");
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
  const toast = useToast();
  const [settings, setSettings] = useState<{ retentionDays: number | null; canChange: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const load = useCallback(() => { setError(null); void api<AuditRow[]>(`admin/audit${filter ? `?action=${filter}` : ""}`).then(setRows, (e) => setError(errText(e))); }, [filter]);
  useEffect(load, [load]);
  useEffect(() => { void api<{ retentionDays: number | null; canChange: boolean }>("admin/audit/settings").then(setSettings).catch(() => undefined); }, []);
  const setRetention = async (v: string) => {
    const retentionDays = v === "" ? null : Number(v);
    if (retentionDays && !await askConfirm(`Delete audit entries older than ${retentionDays} days? Older entries are removed within the hour and can't be recovered.`)) return;
    try { await api("admin/audit/settings", { method: "PUT", body: { retentionDays } }); setSettings((s) => s && { ...s, retentionDays }); toast({ text: "Audit log retention saved" }); }
    catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  };
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}><h2>Audit log</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ width: 220 }} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All activity</option><option value="admin.user">User administration</option><option value="admin.domain">Domains</option><option value="user.">Account security</option><option value="mail.">Mail deletions</option><option value="admin.ediscovery">eDiscovery</option><option value="admin.migration">Migration</option><option value="admin.audit">Audit log</option>
          </select>
          <a className="btn" href={`/api/admin/audit/export${filter ? `?action=${encodeURIComponent(filter)}` : ""}`}>Export CSV</a>
        </div>
      </div>
      {settings && (
        <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0 12px", flexWrap: "wrap" }}>
          <span>Keep entries</span>
          <select className="input" style={{ width: "auto" }} value={settings.retentionDays ?? ""} disabled={!settings.canChange} onChange={(e) => void setRetention(e.target.value)}>
            <option value="">Forever</option><option value="90">90 days</option><option value="180">180 days</option><option value="365">1 year</option><option value="730">2 years</option><option value="1825">5 years</option><option value="3650">10 years</option>
          </select>
          {!settings.canChange && <span>Only the super admin can change this.</span>}
        </div>
      )}
      {error ? <LoadError error={error} onRetry={load} what="the audit log" /> : <AuditTable rows={rows} />}
      {rows.length >= 100 && rows.length % 100 === 0 && <button className="btn" disabled={loadingMore} onClick={() => { setLoadingMore(true); void api<AuditRow[]>(`admin/audit?before=${encodeURIComponent(rows[rows.length - 1]!.createdAt)}${filter ? `&action=${filter}` : ""}`).then((more) => setRows([...rows, ...more]), (e) => toast({ text: errText(e), kind: "error" })).finally(() => setLoadingMore(false)); }}>{loadingMore ? "Loading…" : "Load older"}</button>}
    </div>
  );
}

function OrgSection({ onName }: { onName: (n: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setError(null); api<{ org: { name: string } }>("admin/overview").then((r) => setName(r.org.name), (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <div className="admin-page">
      <h2>Organization</h2>
      {error && <LoadError error={error} onRetry={load} what="the organization" />}
      <form className="row" onSubmit={async (e) => { e.preventDefault(); if (busy) return; setBusy(true); try { await api("admin/org", { method: "PATCH", body: { name } }); onName(name); toast({ text: "Organization updated" }); } catch (err) { toast({ text: (err as Error).message, kind: "error" }); } finally { setBusy(false); } }}>
        <label htmlFor="org-name" className="muted">Name</label>
        <input id="org-name" className="input" style={{ maxWidth: 360 }} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save"}</button>
      </form>
      <Branding />
    </div>
  );
}

/** Logo and announcement banner. */
function Branding() {
  const toast = useToast();
  const [b, setB] = useState<{ logoVersion: string | null; announcement: { text: string; level: "info" | "warning"; until: string | null } | null } | null>(null);
  const [draft, setDraft] = useState({ text: "", level: "info" as "info" | "warning", until: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<NonNullable<typeof b>>("admin/org/branding").then((r) => { setB(r); setError(null); }, (e) => setError(errText(e)));
  useEffect(() => { void load(); }, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => { if (busy) return; setBusy(true); try { await fn(); toast({ text: ok }); await load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); } };
  if (error) return <LoadError error={error} onRetry={() => void load()} what="the logo and announcement" />;
  if (!b) return null;
  return (
    <>
      <h3 style={{ marginTop: 24 }}>Logo</h3>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {b.logoVersion ? <img src={`/api/org/logo?v=${b.logoVersion}`} alt="Current logo" style={{ height: 40, maxWidth: 200, objectFit: "contain", border: "1px solid var(--border)", borderRadius: 6, padding: 4 }} /> : <span className="muted">No logo</span>}
        <label className="btn">Upload…<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => {
          const f = e.target.files?.[0]; e.target.value = "";
          if (f) { const form = new FormData(); form.append("file", f); void run(() => api("admin/org/logo", { method: "PUT", form }), "Logo updated"); }
        }} /></label>
        {b.logoVersion && <button className="btn btn-danger" disabled={busy} onClick={async () => { if (await askConfirm("Remove the organization logo?")) void run(() => api("admin/org/logo", { method: "DELETE" }), "Logo removed"); }}>Remove</button>}
        <span className="muted" style={{ fontSize: 11.5 }}>PNG, JPEG or WebP, up to 256 KB. Shown to everyone in the organization.</span>
      </div>
      <h3 style={{ marginTop: 24 }}>Announcement</h3>
      {b.announcement
        ? <div className="banner" style={{ justifyContent: "space-between" }}><span><strong>{b.announcement.level === "warning" ? "Warning" : "Info"}:</strong> {b.announcement.text}{b.announcement.until ? <span className="muted"> · until {fmtDate(b.announcement.until)}</span> : null}</span>
            <button className="btn" disabled={busy} onClick={() => void run(() => api("admin/org/announcement", { method: "PUT", body: { announcement: null } }), "Announcement ended")}>End now</button></div>
        : <div className="muted">No announcement. People see it at the bottom of Mail until they dismiss it.</div>}
      <div style={{ display: "grid", gap: 8, maxWidth: 560, marginTop: 10 }}>
        <textarea className="input" rows={2} maxLength={500} placeholder="e.g. Mail maintenance on Saturday 22:00–23:00" value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ width: "auto" }} value={draft.level} onChange={(e) => setDraft({ ...draft, level: e.target.value as "info" | "warning" })}><option value="info">Info</option><option value="warning">Warning</option></select>
          <label className="muted row">Until<input className="input" type="datetime-local" value={draft.until} onChange={(e) => setDraft({ ...draft, until: e.target.value })} /></label>
          <button className="btn btn-primary" disabled={busy || !draft.text.trim()} onClick={() => void run(async () => {
            await api("admin/org/announcement", { method: "PUT", body: { announcement: { text: draft.text, level: draft.level, until: draft.until ? fromInput(draft.until)?.toISOString() ?? null : null } } });
            setDraft({ text: "", level: "info", until: "" });
          }, "Announcement posted")}>{b.announcement ? "Replace announcement" : "Post announcement"}</button>
        </div>
      </div>
    </>
  );
}
