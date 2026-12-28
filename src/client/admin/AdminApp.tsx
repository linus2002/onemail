"use client";
import { clearOfflineMail } from "../pwa";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { SideToggle } from "../SideDrawer";
import { Activity, MailSearch, DoorOpen, DatabaseBackup, FolderSync, LogIn, LogOut, Download, Upload, Archive, ArrowLeft, PenLine, Inbox, ArrowLeftRight, FileSearch, AtSign, BarChart3, Building2, FileLock2, LockKeyhole, ShieldAlert, Check, Copy, Globe, KeyRound, LayoutDashboard, MailPlus, RefreshCw, ScrollText, ShieldCheck, Trash2, UserPlus, Users, UsersRound, X } from "lucide-react";
import { AliasesModal, AliasesSection, GroupsSection } from "./GroupsAliases";
import { MailPoliciesSection, SpamControlSection } from "./PoliciesSpam";
import { SignaturesSection, WorkDetailsModal } from "./Signatures";
import { SecuritySection } from "./Security";
import { Logo } from "../Logo";
import { ReportsSection, RetentionSection, TrafficChart, type Counts } from "./ReportsRetention";
import { EdiscoverySection, MigrationSection } from "./MigrationDiscovery";
import { SharedMailboxesSection } from "./SharedMailboxes";
import { BackupsSection } from "./Backups";
import { ResourcesSection } from "./Resources";
import { StatusSection } from "./Status";
import { MailLogSection } from "./MailLog";
import { api } from "../api";
import { Modal, ToastProvider, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { configureRegion, fmt as fmtDate, fromInput, num, regionNow, toInput } from "../time";
import { applyAppearance, type AppearancePrefs } from "../appearance";
import { AssignRoleModal, accessNow, can, RolesSection, setAccess } from "./Roles";
import { ImportUsersModal } from "./UserImport";
import { DirectorySection } from "./Directory";
import { SingleSignOnSection } from "./SingleSignOn";
import { askConfirm, askPrompt, errText, showAlert } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { confirmLeave, hasUnsavedAdminChanges, navigateAdmin, useAdminDirty, useAdminHistoryGuard } from "./dirty";
import { TableScroll, usePaged } from "./listTools";
import { clearAllHistory } from "../mail/search-history";
import { t as tr } from "../i18n";
import { EmptyState } from "./EmptyState";
import { DevicesList } from "../mail/Devices";

type Section = "signatures" | "resources" | "status" | "backups" | "directory" | "sso" | "roles" | "dashboard" | "users" | "groups" | "shared" | "aliases" | "policies" | "spam" | "security" | "reports" | "retention" | "ediscovery" | "migration" | "domains" | "audit" | "mail-log" | "org";
interface UserRow { id: string; email: string; displayName: string; role: "super_admin" | "admin" | "user"; customRoleId: string | null; customRoleName: string | null; status: "active" | "suspended" | "deleted"; mfa: boolean; lastLogin: string | null; usedBytes: number; quotaBytes: number; isSelf: boolean; mailboxId: string | null; aliases: string[]; recovery: boolean; forwarding: boolean; directory: boolean; jobTitle: string | null; department: string | null; mobilePhone: string | null; officePhone: string | null }
interface Invite { id: string; address: string; displayName: string; role: string; notifyEmail: string | null; createdAt: string; expiresAt: string; expired: boolean }
type RecordKey = "ownership" | "mx" | "spf" | "dkim" | "dkimNext" | "dmarc" | "tlsrpt" | "mtaSts" | "mtaStsHost" | "bimi" | "autoconfig" | "autodiscover" | "srvImaps" | "srvSubmission";
interface DnsCheck { checkedAt?: string; details?: Partial<Record<RecordKey, { status: RecordStatus; note?: string }>>; [k: string]: unknown }
interface Domain {
  id: string; name: string; isPrimary: boolean; verifiedAt: string | null; mailboxes: number; lastDnsCheck: DnsCheck | null;
  dkim: { selector: string; status: "none" | "waiting" | "signing"; nextSelector: string | null; retired: { selector: string; name: string; removableAfter: string } | null };
  records: { key: RecordKey; purpose: string; type: string; name: string; value: string; optional?: boolean }[];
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
/** A translated text with `value` shown in bold where `token` (e.g. "{address}") is. */
const boldIn = (text: string, token: string, value: React.ReactNode) => { const i = text.indexOf(token); return i < 0 ? <>{text} <strong>{value}</strong></> : <>{text.slice(0, i)}<strong>{value}</strong>{text.slice(i + token.length)}</>; };
const ROLE: Record<string, string> = { super_admin: "Super admin", admin: "Admin", user: "User" };
const ACTION: Record<string, string> = {
  "org.create": "Created the organization", "admin.user.invite": "Invited a user", "user.invite_accept": "Accepted an invitation", "admin.user.update": "Updated a user",
  "admin.user.delete": "Deleted a user", "admin.user.sign_out": "Signed a user out", "admin.user.invite_resend": "Resent an invitation", "admin.user.invite_revoke": "Revoked an invitation",
  "admin.domain.add": "Added a domain", "admin.domain.verify": "Checked domain DNS", "admin.domain.dkim_generate": "Generated a DKIM key", "admin.domain.dkim_rotate": "Started a DKIM key rotation", "admin.domain.dkim_rotate_cancel": "Cancelled a DKIM key rotation", "admin.domain.dkim_active": "DKIM signing started", "admin.domain.verified": "Domain verified", "admin.domain.primary": "Changed the primary domain",
  "admin.domain.remove": "Removed a domain", "admin.domain.mta_sts": "Changed the MTA-STS policy", "admin.domain.warmup": "Changed sending warm-up", "mail.merge_start": "Started a mail merge", "admin.audit.retention": "Changed audit log retention", "admin.org.logo": "Changed the logo", "admin.org.logo_remove": "Removed the logo", "admin.org.announce": "Posted an announcement", "admin.org.announce_end": "Ended an announcement", "admin.audit.export": "Exported the audit log", "admin.mail_log.export": "Exported the mail log", "mail.share_link": "Created a message link", "mail.share_revoke": "Turned off a message link", "admin.domain.alias_set": "Made a domain an alias", "admin.domain.alias_remove": "Removed a domain alias",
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
  "admin.role.create": "Created an admin role", "admin.role.update": "Changed an admin role", "admin.role.delete": "Deleted an admin role", "admin.role.assign": "Changed someone's admin role", "admin.role.scope_adjusted": "Removed whole-organization areas from a scoped admin role", "admin.domain.claim": "Claimed a domain another organization never verified", "admin.domain.claimed_elsewhere": "Lost an unverified domain to another organization",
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
  "admin.signature.create": "Created an organization signature", "admin.signature.update": "Updated an organization signature", "admin.signature.delete": "Deleted an organization signature", "admin.signature.settings": "Changed signature settings",
  "admin.user.mfa_reset": "Reset someone's two-factor", "admin.shared.delete": "Deleted a shared mailbox", "admin.scim.token_create": "Created a SCIM token", "admin.scim.token_revoke": "Revoked a SCIM token",
  "admin.resource.create": "Added a room or equipment", "admin.resource.archive": "Removed a room or equipment", "admin.resource.approval": "Changed who approves a room", "calendar.resource.approve": "Approved a room booking", "calendar.resource.decline": "Declined a room booking", "mail.phishing_report": "Reported a message as phishing", "admin.phishing.release": "Released a reported message", "admin.phishing.delete": "Deleted a reported message everywhere",
  "admin.domain.disclaimer": "Set a domain disclaimer", "admin.domain.disclaimer_remove": "Removed a domain disclaimer",
  "admin.ai.update": "Changed AI settings", "admin.journal.update": "Changed journaling settings", "admin.group.policies": "Changed a group's policies", "admin.report_schedule_update": "Changed the scheduled report", "admin.report_send_now": "Sent a report now",
  "admin.smime.trust_add": "Added a trusted S/MIME certificate", "admin.smime.trust_remove": "Removed a trusted S/MIME certificate", "admin.spam.learning_reset": "Reset spam learning",
  "admin.ediscovery.review_tag": "Tagged a message in eDiscovery", "admin.ediscovery.preserved_download": "Downloaded a preserved message in eDiscovery",
  "mail.journal_failed": "Journaling a message failed", "mail.recall": "Recalled a message", "mail.send_as_code": "Sent a Send mail as verification code",
  "scim.user_create": "Identity provider created a user", "scim.user_suspend": "Identity provider suspended a user", "scim.user_restore": "Identity provider restored a user",
  "scim.group_create": "Identity provider created a group", "scim.group_delete": "Identity provider deleted a group", "directory.group_create": "Directory sync created a group", "directory.group_delete": "Directory sync deleted a group",
  "group.held_approved": "Approved a held group message", "group.held_rejected": "Rejected a held group message", "sso.single_logout": "Signed out through single sign-on",
  "user.external_account_add": "Added an external mail account", "user.external_account_update": "Changed an external mail account", "user.external_account_remove": "Removed an external mail account",
  "user.folder_share_add": "Shared a folder", "user.folder_share_update": "Changed a folder share", "user.folder_share_remove": "Stopped sharing a folder", "user.folder_share_trash": "Deleted mail in a shared folder",
  "user.large_file_create": "Shared a large file", "user.large_file_revoke": "Stopped sharing a large file", "user.mail_import": "Imported mail",
  "user.mfa_recovery_codes": "Created new two-factor recovery codes", "user.mfa_recovery_code_used": "Signed in with a recovery code", "user.sessions_sign_out_others": "Signed out of other devices",
};
/** An action's label; codes without one (added later) read as words instead of the raw code. */
const actionLabel = (code: string) => {
  const known = ACTION[code];
  if (known) return tr(known);
  const words = code.replace(/^admin\./, "").replace(/[._]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : code;
};

type Overview = { role: string; access: { full: boolean; permissions: string[]; roleName: string | null } };
const applyAccess = (r: Overview) => setAccess({ ...r.access, isSuper: r.role === "super_admin" });

export default function AdminApp() {
  // Dates in the console follow the admin's own Language & region settings.
  const [ready, setReady] = useState(false);
  // Whether this person's admin access loaded; if not, the dashboard's Retry loads it again.
  const [accessLoaded, setAccessLoaded] = useState(false);
  const onAccess = useCallback((r: Overview) => { applyAccess(r); setAccessLoaded(true); }, []);
  useEffect(() => {
    // Region settings and this person's admin access (which sections and actions they get).
    void Promise.all([
      // The person's theme, accent colour and font size, as in Mail.
      api<{ preferences: Parameters<typeof configureRegion>[0] & { appearance?: AppearancePrefs } }>("me").then((r) => { configureRegion(r.preferences); applyAppearance(r.preferences?.appearance); }, () => undefined),
      api<Overview>("admin/overview").then(onAccess, () => undefined),
    ]).finally(() => setReady(true));
  }, [onAccess]);
  if (!ready) return <LoadingMail />;
  return <ToastProvider><Suspense fallback={<LoadingMail />}><Console accessLoaded={accessLoaded} onAccess={onAccess} /></Suspense></ToastProvider>;
}

const SECTIONS: Section[] = ["signatures", "resources", "status", "backups", "directory", "sso", "roles", "dashboard", "users", "groups", "shared", "aliases", "policies", "spam", "security", "reports", "retention", "ediscovery", "migration", "domains", "audit", "mail-log", "org"];

function Console({ accessLoaded, onAccess }: { accessLoaded: boolean; onAccess: (r: Overview) => void }) {
  // The open section lives in the URL (?section=users), so a refresh keeps it and Back/Forward move between sections.
  const params = useSearchParams();
  const fromUrl = params.get("section");
  const ALL: [Section, string, typeof Users][] = [["dashboard", "Dashboard", LayoutDashboard], ["users", "Users", Users], ["groups", "Groups", UsersRound], ["shared", "Shared mailboxes", Inbox], ["aliases", "Email aliases", AtSign], ["policies", "Mail policies", FileLock2], ["signatures", "Signatures", PenLine], ["spam", "Spam control", ShieldAlert], ["security", "Security policies", LockKeyhole], ["reports", "Reports", BarChart3], ["mail-log", "Mail log", MailSearch], ["status", "Status", Activity], ["retention", "Retention", Archive], ["ediscovery", "eDiscovery", FileSearch], ["migration", "Migration", ArrowLeftRight], ["backups", "Backups", DatabaseBackup], ["domains", "Domains", Globe], ["audit", "Audit log", ScrollText], ["org", "Organization", Building2], ["resources", "Rooms and equipment", DoorOpen], ["directory", "Directory sync", FolderSync], ["sso", "Single sign-on", LogIn], ["roles", "Admin roles", KeyRound]];
  // Each section needs a permission; the server checks the same table for every request.
  const NEED: Record<Section, string | null> = { dashboard: null, users: "users", groups: "groups", aliases: "groups", shared: "shared", policies: "policies", signatures: "policies", spam: "spam", security: "security",
    reports: "reports", "mail-log": "reports", status: "reports", retention: "retention", ediscovery: "ediscovery", migration: "migration", backups: "backups", domains: "domains", audit: "audit", org: "org", resources: "org", roles: "__full", directory: "directory", sso: "__full" };
  const NAV = ALL.filter(([k]) => { const n = NEED[k]; return n === null || (n === "__full" ? accessNow().full : can(n)); });
  // A section this admin can't use (an old link, or a scoped role) opens the dashboard instead of a page of errors.
  const section: Section = SECTIONS.includes(fromUrl as Section) && NAV.some(([k]) => k === fromUrl) ? (fromUrl as Section) : "dashboard";
  useAdminHistoryGuard();
  // ...and the address says so too, so the Dashboard button isn't a no-op. Not while access failed to load: a Retry may bring the section back.
  useEffect(() => {
    if (!fromUrl || section === fromUrl || !accessLoaded) return;
    const q = new URLSearchParams(window.location.search);
    q.delete("section"); q.delete("id");
    navigateAdmin(`${window.location.pathname}${q.size ? `?${q}` : ""}`, { replace: true });
  }, [fromUrl, section, accessLoaded]);
  const setSection = useCallback((s: Section) => {
    const q = new URLSearchParams(window.location.search);
    q.delete("id"); // a section's open item (urlParam.ts) belongs to that section
    if (s === "dashboard") q.delete("section"); else q.set("section", s);
    if (q.toString() === new URLSearchParams(window.location.search).toString()) return;
    navigateAdmin(`${window.location.pathname}${q.size ? `?${q}` : ""}`);
  }, []);
  const [orgName, setOrgName] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const toast = useToast();
  const signOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      clearAllHistory(); await clearOfflineMail();
      const r = await api<{ next: { email: string } | null; redirect?: string | null }>("auth/logout", { method: "POST" });
      window.location.href = r.redirect ?? (r.next ? "/mail" : "/login");
    } catch (e) { setSigningOut(false); toast({ text: tr("Couldn't sign out: {error}", { error: errText(e) }), kind: "error" }); }
  };
  // Switching sections drops what a section holds: ask first when something is unsaved.
  const go = useCallback((s: Section) => {
    if (s === section && !new URLSearchParams(window.location.search).has("id")) return;
    void confirmLeave().then((ok) => { if (ok) setSection(s); });
  }, [section, setSection]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (hasUnsavedAdminChanges()) e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  // A new section starts at the top, with focus on its heading (screen readers announce where they are).
  const bodyRef = useRef<HTMLDivElement>(null);
  const firstSection = useRef(true);
  useEffect(() => {
    if (firstSection.current) { firstSection.current = false; return; }
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = 0;
    const focus = () => {
      const h = body.querySelector<HTMLElement>(".admin-page h2");
      if (!h) return false;
      if (!h.hasAttribute("tabindex")) h.tabIndex = -1;
      h.focus({ preventScroll: true });
      return true;
    };
    if (focus()) return;
    // Sections that load first show their heading a moment later.
    const obs = new MutationObserver(() => { if (focus()) obs.disconnect(); });
    obs.observe(body, { childList: true, subtree: true });
    const stop = setTimeout(() => obs.disconnect(), 5000);
    return () => { obs.disconnect(); clearTimeout(stop); };
  }, [section]);
  // The navigation in groups (headings are English keys); the section keys and URLs stay as they were.
  const GROUPS: [string | null, Section[]][] = [
    [null, ["dashboard"]],
    ["People", ["users", "groups", "shared", "aliases", "roles"]],
    ["Mail", ["policies", "signatures", "spam", "mail-log", "domains", "resources"]],
    ["Security & compliance", ["security", "retention", "ediscovery", "audit", "reports"]],
    ["Organization", ["org", "status", "backups", "migration", "directory", "sso"]],
  ];
  useEffect(() => { const l = ALL.find(([k]) => k === section)?.[1]; document.title = `${l ? `${tr(l)} · ` : ""}${tr("Admin console")} · Bishnoi`; }, [section]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="admin-shell">
      <header className="admin-head">
        <SideToggle layout=".admin-shell .app-layout" />
        <Logo size={22} /><span style={{ fontSize: 17 }}>{tr("Admin console")}</span><span className="muted">{orgName}</span>{accessNow().roleName && <span className="tag-pill">{accessNow().roleName}</span>}
        <a className="btn" style={{ marginLeft: "auto" }} href="/mail"><ArrowLeft {...I} />{tr("Back to Mail")}</a>
        <button className="btn" onClick={() => void signOut()} disabled={signingOut} title={tr("Sign out of Bishnoi")}><LogOut {...I} />{signingOut ? tr("Signing out…") : tr("Sign out")}</button>
      </header>
      <div className="app-layout" style={{ minHeight: 0 }}>
        <aside className="app-side admin-nav" style={{ paddingTop: 10 }}>
          <nav aria-label={tr("Admin console")}>
            {GROUPS.map(([head, keys]) => {
              const items = NAV.filter(([k]) => keys.includes(k));
              if (!items.length) return null;
              return (
                <div key={head ?? "top"} role="group" aria-label={head ? tr(head) : undefined}>
                  {head && <div className="section-title admin-nav-head" aria-hidden="true">{tr(head)}</div>}
                  {items.map(([k, l, Icon]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} aria-current={section === k ? "page" : undefined} onClick={() => go(k)}><Icon {...I} />{tr(l)}</button>)}
                </div>
              );
            })}
          </nav>
        </aside>
        <div className="app-main"><div className="app-body" ref={bodyRef}>
          {section === "dashboard" && <Dashboard onName={setOrgName} onAccess={onAccess} go={go} />}
          {section === "users" && <UsersSection />}
          {section === "groups" && <GroupsSection />}
          {section === "shared" && <SharedMailboxesSection />}
          {section === "aliases" && <AliasesSection />}
          {section === "policies" && <MailPoliciesSection />}
          {section === "signatures" && <SignaturesSection />}
          {section === "spam" && <SpamControlSection />}
          {section === "security" && <SecuritySection />}
          {section === "reports" && <ReportsSection />}
          {section === "retention" && <RetentionSection />}
          {section === "ediscovery" && <EdiscoverySection />}
          {section === "migration" && <MigrationSection />}
          {section === "backups" && <BackupsSection />}
          {section === "resources" && <ResourcesSection />}
          {section === "status" && <StatusSection />}
          {section === "domains" && <DomainsSection />}
          {section === "audit" && <AuditSection />}
          {section === "mail-log" && <MailLogSection />}
          {section === "org" && <OrgSection onName={setOrgName} />}
          {section === "roles" && <RolesSection />}
          {section === "directory" && <DirectorySection />}
          {section === "sso" && <SingleSignOnSection />}
        </div></div>
      </div>
    </div>
  );
}

function Dashboard({ onName, onAccess, go }: { onName: (n: string) => void; onAccess: (r: Overview) => void; go: (s: Section) => void }) {
  const [d, setD] = useState<Overview & { org: { name: string }; users: { active: number; suspended: number; admins: number; invited: number }; storage: { used: number; quota: number; n: number }; domains: { id: string; name: string; verified: boolean; dkim: "none" | "waiting" | "signing"; isPrimary: boolean }[]; recent: AuditRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The same request carries this person's access: a Retry after a failed start also brings back their sections.
  const load = useCallback(() => { setError(null); api<NonNullable<typeof d>>("admin/overview").then((r) => { setD(r); onName(r.org.name); onAccess(r); }, (e) => setError(errText(e))); }, [onName, onAccess]);
  useEffect(load, [load]);
  if (error) return <div className="admin-page"><h2>{tr("Dashboard")}</h2><LoadError error={error} onRetry={load} what="the dashboard" /></div>;
  if (!d) return <LoadingMail />;
  const tiles: [string, string | number, Section][] = [["Active users", d.users.active, "users"], ["Pending invitations", d.users.invited, "users"], ["Administrators", d.users.admins, "users"], ["Suspended", d.users.suspended, "users"]];
  return (
    <div className="admin-page">
      <h2>{tr("Dashboard")}</h2>
      <div className="tiles">
        {/* A tile leads to its section only for an admin who may open it; otherwise it just shows the number. */}
        {tiles.map(([l, v, s]) => can(s) ? <button key={l} className="tile" onClick={() => go(s)}><span className="muted">{tr(l)}</span><span className="tile-num">{v}</span></button>
          : <div key={l} className="tile"><span className="muted">{tr(l)}</span><span className="tile-num">{v}</span></div>)}
        <div className="tile"><span className="muted">{tr("Storage used")}</span><span className="tile-num" style={{ fontSize: 18 }}>{formatSize(d.storage.used)}</span><span className="muted" style={{ fontSize: 11 }}>{tr("of {quota} across {n} mailboxes", { quota: formatSize(d.storage.quota), n: d.storage.n })}</span></div>
      </div>
      {can("reports") && <DashboardTraffic go={go} />}
      <h3>{tr("Domains")}</h3>
      <TableScroll><table className="table"><tbody>
        {d.domains.map((x) => <tr key={x.id}><td>{x.name}{x.isPrimary && <span className="tag-pill" style={{ marginLeft: 8 }}>{tr("Primary")}</span>}</td><td className={x.verified ? "" : "error"}>{x.verified ? tr("Verified") : tr("Not verified")}</td><td className="muted">{x.dkim === "signing" ? tr("DKIM signing") : x.dkim === "waiting" ? tr("DKIM waiting for DNS") : tr("No DKIM key")}</td><td>{can("domains") && <button className="btn" onClick={() => go("domains")}>{tr("Manage")}</button>}</td></tr>)}
      </tbody></table></TableScroll>
      <h3>{tr("Recent activity")}</h3>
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
    ["Moved to spam", t.spam, tr("{n}% of incoming mail", { n: spamShare })], ["Held in quarantine", t.quarantined], ["Refused", t.rejected], ["Bounced", t.bounced],
  ];
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}><h3>{tr("Mail in the last 7 days")}</h3><button className="btn" onClick={() => go("reports")}>{tr("Full report")}</button></div>
      <div className="tiles">
        {tiles.map(([l, v, sub]) => {
          const to: Section = (l === "Moved to spam" || l === "Held in quarantine") && can("spam") ? "spam" : "reports";
          return <button key={l} className="tile" onClick={() => go(to)}><span className="muted">{tr(l)}</span><span className="tile-num">{num(v)}</span>{sub && <span className="muted" style={{ fontSize: 11 }}>{sub}</span>}</button>;
        })}
      </div>
      <TrafficChart daily={r.daily} />
    </>
  );
}

type StatusFilter = "all" | UserRow["status"];
type RoleFilter = "all" | "admins" | "users";

function UsersSection() {
  const toast = useToast();
  const menu = useMenu();
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [inviting, setInviting] = useState(false);
  const [link, setLink] = useState<{ address: string; url: string; emailed: boolean } | null>(null);
  const [aliasUser, setAliasUser] = useState<UserRow | null>(null);
  const [devicesUser, setDevicesUser] = useState<UserRow | null>(null);
  const [roleUser, setRoleUser] = useState<UserRow | null>(null);
  const [workUser, setWorkUser] = useState<UserRow | null>(null);
  const [importing, setImporting] = useState(false);
  const [resetLink, setResetLink] = useState<{ address: string; url: string; emailedTo: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    setError(null);
    void api<UserRow[]>("admin/users").then(setUsers, (e) => setError(errText(e)));
    if (can("users")) void api<Invite[]>("admin/invitations").then(setInvites, (e) => setError(errText(e)));
  }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  // Search and filters (client-side: the whole list is already loaded), 50 people a page.
  const [q, setQ] = useState("");
  const [statusF, setStatusF] = useState<StatusFilter>("all");
  const [roleF, setRoleF] = useState<RoleFilter>("all");
  const needle = q.trim().toLowerCase();
  const isAdmin = (u: UserRow) => u.role !== "user" || Boolean(u.customRoleId);
  const filtered = (users ?? []).filter((u) => (statusF === "all" || u.status === statusF) && (roleF === "all" || (roleF === "admins") === isAdmin(u))
    && (!needle || [u.displayName, u.email, ...u.aliases, u.department ?? "", u.jobTitle ?? ""].join(" ").toLowerCase().includes(needle)));
  const { rows: shown, pager } = usePaged(filtered, `${needle}|${statusF}|${roleF}`);

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{tr("Users")}</h2>{can("users") && <div className="row"><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: tr("All users"), onClick: () => { window.location.href = "/api/admin/users/export"; } },
                  { label: tr("All users and pending invitations"), onClick: () => { window.location.href = "/api/admin/users/export?invitations=1"; } },
                ])}><Download {...I} />{tr("Export CSV")}</button><button className="btn" onClick={() => setImporting(true)}><Upload {...I} />{tr("Import CSV")}</button><button className="btn btn-primary" onClick={() => setInviting(true)}><UserPlus {...I} />{tr("Invite user")}</button></div>}</div>
      {error && <LoadError error={error} onRetry={load} what="the user list" />}
      <div className="row admin-filters">
        <input className="input" type="search" placeholder={tr("Search by name, address or department")} aria-label={tr("Search users")} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" aria-label={tr("Status")} value={statusF} onChange={(e) => setStatusF(e.target.value as StatusFilter)}>
          <option value="all">{tr("All statuses")}</option><option value="active">{tr("Active")}</option><option value="suspended">{tr("Suspended")}</option><option value="deleted">{tr("Deleted")}</option>
        </select>
        <select className="input" aria-label={tr("Role")} value={roleF} onChange={(e) => setRoleF(e.target.value as RoleFilter)}>
          <option value="all">{tr("All roles")}</option><option value="admins">{tr("Administrators")}</option><option value="users">{tr("Regular users")}</option>
        </select>
      </div>
      <TableScroll><table className="table">
        <thead><tr><th>{tr("Name")}</th><th>{tr("Role")}</th><th>{tr("Status")}</th><th>{tr("Storage")}</th><th>{tr("Last sign-in")}</th><th /></tr></thead>
        <tbody>
          {!users && !error && <tr><td colSpan={6} className="muted">{tr("Loading…")}</td></tr>}
          {users && users.length > 0 && filtered.length === 0 && <tr><td colSpan={6}><EmptyState compact kind="search" text={tr("No one matches the search or filters.")} /></td></tr>}
          {shown.map((u) => (
            <tr key={u.id} style={u.status === "deleted" ? { opacity: 0.55 } : undefined}>
              <td><div>{u.displayName}{u.isSelf && <span className="muted"> {tr("(you)")}</span>}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.email}{u.mfa && ` · ${tr("2FA on")}`}{u.aliases.length > 0 && ` · ${tr(u.aliases.length === 1 ? "{n} alias" : "{n} aliases", { n: u.aliases.length })}`}{u.status === "active" && !u.recovery && ` · ${tr("no recovery email")}`}{u.forwarding && ` · ${tr("forwarding mail")}`}{u.directory && ` · ${tr("from directory")}`}</div></td>
              <td>{tr(ROLE[u.role] ?? u.role)}{u.role === "user" && u.customRoleName && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Admin role: {name}", { name: u.customRoleName })}</div>}</td>
              <td className={u.status === "active" ? "" : "error"}>{u.status === "active" ? tr("Active") : u.status === "suspended" ? tr("Suspended") : tr("Deleted")}</td>
              <td className="muted">{formatSize(u.usedBytes)} / {formatSize(u.quotaBytes)}</td>
              <td className="muted">{u.lastLogin ? fmtDate(u.lastLogin) : tr("Never")}</td>
              <td>{u.status === "deleted" && can("backups") && can("users") && <button className="btn" onClick={async () => { if (await askConfirm(tr("Restore {email}? Their account and mailbox are turned back on; they sign in with their old password.", { email: u.email }), { ok: "Restore" })) void run(() => api(`admin/backups/deleted-users/${u.id}/restore`, { method: "POST" }), tr("{email} restored", { email: u.email })); }}>{tr("Restore…")}</button>}
                {u.status === "deleted" && !can("backups") && <span className="muted" style={{ fontSize: 11.5 }}>{tr("Can be restored under Backups")}</span>}
                {!u.isSelf && u.status !== "deleted" && u.role !== "super_admin" && can("users") && (accessNow().full || (u.role === "user" && !u.customRoleId)) && <button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                ...(accessNow().full ? [
                  u.role === "user" ? { label: tr("Make admin"), onClick: async () => { if (await askConfirm(tr("Make {name} an admin? They get full access to the admin console.", { name: u.displayName }), { ok: "Make admin" })) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { role: "admin" } }), tr("Role updated")); } }
                    : { label: tr("Make regular user"), onClick: async () => { if (await askConfirm(tr("Make {name} a regular user? They lose access to the admin console.", { name: u.displayName }), { ok: "Make regular user" })) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { role: "user" } }), tr("Role updated")); } },
                  ...(u.role === "user" ? [{ label: tr("Admin role…"), onClick: () => setRoleUser(u) }] : []),
                ] : []),
                u.status === "active" ? { label: tr("Suspend (signs them out)"), onClick: async () => { if (await askConfirm(tr("Suspend {name}? They are signed out everywhere and can't sign in until you restore access.", { name: u.displayName }), { ok: "Suspend", danger: true })) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { status: "suspended" } }), tr("User suspended")); } }
                  : { label: tr("Restore access"), onClick: () => void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { status: "active" } }), tr("Access restored")) },
                ...(u.mailboxId ? [{ label: tr("Email aliases…"), onClick: () => setAliasUser(u) }] : []),
                { label: tr("Create password reset link…"), onClick: () => void api<{ url: string; emailedTo: string | null }>(`admin/users/${u.id}/password-reset`, { method: "POST" }).then((r) => setResetLink({ address: u.email, ...r }), (e: Error) => toast({ text: e.message, kind: "error" })) },
                { label: tr("Require password change"), onClick: () => void run(() => api(`admin/users/${u.id}/require-password-change`, { method: "POST" }), tr("They will choose a new password next time they open Mail")) },
                { label: tr("Phones and tablets…"), onClick: () => setDevicesUser(u) },
                { label: tr("Sign out of all devices"), onClick: async () => { if (await askConfirm(tr("Sign {name} out of all devices? They will have to sign in again everywhere.", { name: u.displayName }), { ok: "Sign out", danger: true })) void run(() => api(`admin/users/${u.id}/sign-out`, { method: "POST" }), tr("Signed out everywhere")); } },
                { label: tr("Reset two-factor…"), onClick: async () => { if (await askConfirm(tr("Reset two-factor for {name}? Their authenticator app, passkeys and recovery codes are removed and they are signed out everywhere. Only do this after confirming who is asking (for example by phone): anyone with their password could then sign in with it alone.", { name: u.displayName }), { ok: "Reset", danger: true })) void run(() => api(`admin/users/${u.id}/reset-mfa`, { method: "POST" }), tr("Two-factor reset. They were emailed and can set it up again.")); } },
                { label: tr("Edit work details…"), onClick: () => setWorkUser(u) },
                { label: tr("Change storage quota…"), onClick: async () => { const gb = await askPrompt(tr("Mailbox quota in GB"), String(Math.round(u.quotaBytes / 1024 ** 3)), { title: tr("Storage quota for {name}", { name: u.displayName }) }); if (gb && !(Number(gb) > 0)) { toast({ text: tr("Enter a number of GB greater than 0"), kind: "error" }); return; } if (gb && Number(gb) > 0) void run(() => api(`admin/users/${u.id}`, { method: "PATCH", body: { quotaBytes: Math.round(Number(gb) * 1024 ** 3) } }), tr("Quota updated")); } },
                { divider: true, label: "" },
                { label: tr("Delete user"), danger: true, onClick: async () => { if (await askConfirm(`${tr("Delete {name}? They can no longer sign in and their mailbox stops receiving mail. Data is kept.", { name: u.displayName })} ${tr("You can restore them later under Backups → Deleted people.")}`, { ok: "Delete user", danger: true })) void run(() => api(`admin/users/${u.id}`, { method: "DELETE" }), tr("User deleted")); } },
              ])}>{tr("Manage")}</button>}</td>
            </tr>
          ))}
        </tbody>
      </table></TableScroll>
      {pager}

      <h3>{tr("Pending invitations")}</h3>
      {invites.length === 0 ? <EmptyState compact text={tr("No pending invitations.")} /> : (
        <TableScroll><table className="table"><tbody>
          {invites.map((v) => (
            <tr key={v.id}>
              <td><div>{v.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{v.address}{v.notifyEmail && ` · ${tr("sent to {email}", { email: v.notifyEmail })}`}</div></td>
              <td>{tr(ROLE[v.role] ?? v.role)}</td>
              <td className={v.expired ? "error" : "muted"}>{v.expired ? tr("Expired") : tr("Expires {date}", { date: fmtDate(v.expiresAt, "dateLong") })}</td>
              <td style={{ whiteSpace: "nowrap" }}>
                <button className="btn" onClick={() => void api<{ url: string; emailed: boolean }>(`admin/invitations/${v.id}/resend`, { method: "POST" }).then((r) => { setLink({ address: v.address, ...r }); load(); }, (e: Error) => toast({ text: e.message, kind: "error" }))}><RefreshCw {...I} />{tr("New link")}</button>{" "}
                <button className="btn btn-danger" onClick={async () => { if (await askConfirm(tr("Revoke the invitation for {address}?", { address: v.address }), { ok: "Revoke", danger: true })) void run(() => api(`admin/invitations/${v.id}`, { method: "DELETE" }), tr("Invitation revoked")); }}><X {...I} />{tr("Revoke")}</button>
              </td>
            </tr>
          ))}
        </tbody></table></TableScroll>
      )}
      {inviting && <InviteModal onClose={() => setInviting(false)} onCreated={(r) => { setInviting(false); setLink(r); load(); }} />}
      {link && <LinkModal {...link} onClose={() => setLink(null)} />}
      {importing && <ImportUsersModal onClose={() => setImporting(false)} onDone={load} />}
      {roleUser && <AssignRoleModal user={roleUser} onClose={() => setRoleUser(null)} onSaved={() => { setRoleUser(null); toast({ text: tr("Admin role updated") }); load(); }} />}
      {resetLink && <ResetLinkModal {...resetLink} onClose={() => setResetLink(null)} />}
      {workUser && <WorkDetailsModal user={workUser} onClose={() => setWorkUser(null)} onSaved={() => { setWorkUser(null); load(); }} />}
      {aliasUser && <AliasesModal user={aliasUser} onClose={() => setAliasUser(null)} onChanged={load} />}
      {devicesUser && (
        <Modal title={tr("Phones and tablets of {name}", { name: devicesUser.displayName })} onClose={() => setDevicesUser(null)}>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Devices syncing with Exchange ActiveSync. If one is lost or stolen, wipe it: the next time it connects it erases its data.")}</div>
          <DevicesList base={`admin/users/${devicesUser.id}/devices`} admin />
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn" onClick={() => setDevicesUser(null)}>{tr("Close")}</button></div>
        </Modal>
      )}
      {menu.node}
    </div>
  );
}

function InviteModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: { address: string; url: string; emailed: boolean }) => void }) {
  const [domains, setDomains] = useState<Domain[]>([]);
  const [f, setF] = useState({ displayName: "", localPart: "", domainId: "", role: "user", notifyEmail: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Domain[]>("admin/domains").then((d) => { setDomains(d); setF((x) => ({ ...x, domainId: d.find((y) => y.isPrimary)?.id ?? d[0]?.id ?? "" })); }, (e) => setError(tr("Couldn't load domains: {error}", { error: errText(e) }))); }, []);
  const domain = domains.find((d) => d.id === f.domainId);
  const dirty = Boolean(f.displayName.trim() || f.localPart.trim() || f.notifyEmail.trim()) || f.role !== "user";
  useAdminDirty(dirty && !busy);
  return (
    <Modal title={tr("Invite user")} onClose={onClose} dirty={dirty && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); if (busy) return; setError(null); setBusy(true);
        try { onCreated(await api("admin/invitations", { body: f })); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{tr("Full name")}<input className="input" required value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} autoFocus /></label>
        <label className="muted">{tr("New email address")}
          <div className="row" style={{ flexWrap: "wrap" }}><input className="input" required placeholder={tr("firstname")} value={f.localPart} onChange={(e) => setF({ ...f, localPart: e.target.value })} />
            <span className="muted">@</span>
            <select className="input" value={f.domainId} onChange={(e) => setF({ ...f, domainId: e.target.value })}>{domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
        </label>
        <label className="muted">{tr("Role")}<select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option value="user">{tr("User")}</option>{accessNow().full && <option value="admin">{tr("Admin")}</option>}</select></label>
        <label className="muted">{tr("Send the invitation to (their current email, optional)")}<input className="input" type="email" placeholder={tr("name@personal-email.com")} value={f.notifyEmail} onChange={(e) => setF({ ...f, notifyEmail: e.target.value })} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("You will also get a link to copy and share yourself. It works once and expires in 7 days.")}{domain && !domain.verifiedAt && ` ${tr("Note: this domain is not verified yet, so external mail to the new address may not arrive until DNS is set up.")}`}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}><MailPlus {...I} />{busy ? tr("Creating…") : tr("Create invitation")}</button></div>
      </form>
    </Modal>
  );
}

function LinkModal({ address, url, emailed, onClose }: { address: string; url: string; emailed: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title={tr("Invitation ready")} onClose={onClose}>
      <div>{boldIn(tr("Share this link with the person who will use {address}."), "{address}", address)}{emailed && ` ${tr("It was also emailed to them.")}`}</div>
      <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} />
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), () => void showAlert(tr("Couldn't copy the link. Select it and copy it yourself.")))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? tr("Copied") : tr("Copy")}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Anyone with this link can create the account, so send it privately. Creating a new link invalidates this one.")}</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>{tr("Done")}</button></div>
    </Modal>
  );
}

function ResetLinkModal({ address, url, emailedTo, onClose }: { address: string; url: string; emailedTo: string | null; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title={tr("Password reset link")} onClose={onClose}>
      <div>{boldIn(tr("Give this link to the person who uses {address} so they can choose a new password."), "{address}", address)}{emailedTo && ` ${tr("It was also emailed to their recovery address ({email}).", { email: emailedTo })}`}</div>
      <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} />
        <button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), () => void showAlert(tr("Couldn't copy the link. Select it and copy it yourself.")))}>{copied ? <Check {...I} /> : <Copy {...I} />}{copied ? tr("Copied") : tr("Copy")}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Anyone with this link can take over the account, so share it privately (in person or by phone, not to their Bishnoi inbox). It works once, expires in 24 hours, and cancels earlier reset links. Their current password keeps working until they use it.")}</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>{tr("Done")}</button></div>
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
      {k.status === "none" && line("none", <>{tr("Outgoing mail isn't signed. Generate a DKIM key and publish it so receivers can tell your mail is genuine.")}</>)}
      {k.status === "waiting" && line("waiting", <>{boldIn(d.verifiedAt ? tr("Signing starts as soon as the {record} record is found. Publish it, then press Check DNS (Bishnoi also checks every hour).") : tr("Signing starts as soon as the {record} record is found and the domain is verified. Publish it, then press Check DNS (Bishnoi also checks every hour)."), "{record}", `${k.selector}._domainkey`)}</>)}
      {k.status === "signing" && line("signing", <><ShieldCheck size={13} style={{ verticalAlign: -2 }} /> {boldIn(tr("Outgoing mail is signed with DKIM key {selector}."), "{selector}", k.selector)}</>)}
      {k.nextSelector && line("next", <>{tr(chk.details?.dkimNext?.status === "missing" ? "Key rotation in progress: publish the new signing key record. Mail stays signed with {current} until the record for {next} is found (not found yet)." : "Key rotation in progress: publish the new signing key record. Mail stays signed with {current} until the record for {next} is found.", { current: k.selector, next: k.nextSelector })}</>)}
      {k.retired && line("retired", new Date(k.retired.removableAfter) <= new Date()
        ? <>{tr("You can now delete the old key's record {name}.", { name: k.retired.name })}</>
        : <>{tr("Keep the old key's record {name} until {date}, then delete it.", { name: k.retired.name, date: fmtDate(k.retired.removableAfter) })}</>)}
    </div>
  );
}

/** Footer added to mail sent from the domain. */
/** `run` resolves true once saved: the form closes only then, so a refused save keeps what was typed. */
function Disclaimer({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(d.disclaimer?.text ?? "");
  const [externalOnly, setExternalOnly] = useState(d.disclaimer?.externalOnly ?? true);
  if (!open) return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>{tr("Disclaimer")}</span>
      <span>{d.disclaimer ? `${d.disclaimer.externalOnly ? tr("Added when someone outside the organization receives the mail") : tr("Added to all mail")}: "${d.disclaimer.text.slice(0, 60)}${d.disclaimer.text.length > 60 ? "…" : ""}"` : tr("None")}</span>
      <button className="btn" onClick={() => setOpen(true)}>{d.disclaimer ? tr("Edit") : tr("Add")}</button>
    </div>
  );
  return (
    <div style={{ display: "grid", gap: 6, margin: "8px 0", fontSize: 12.5 }}>
      <label className="muted">{tr("Disclaimer for mail sent from @{domain} (plain text, up to 2,000 characters)", { domain: d.name })}
        <textarea className="input" rows={3} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} placeholder={tr("This email and any attachments are confidential…")} />
      </label>
      <label className="row muted"><input type="checkbox" checked={externalOnly} onChange={(e) => setExternalOnly(e.target.checked)} /> {tr("Only when someone outside the organization receives the message")}</label>
      <div className="row">
        <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => api(`admin/domains/${d.id}/disclaimer`, { method: "PUT", body: { disclaimer: { text, externalOnly } } }), text.trim() ? tr("Disclaimer saved") : tr("Disclaimer removed")).then((ok) => { if (ok) setOpen(false); })}>{tr("Save")}</button>
        {d.disclaimer && <button className="btn" disabled={busy} onClick={() => void run(() => api(`admin/domains/${d.id}/disclaimer`, { method: "PUT", body: { disclaimer: null } }), tr("Disclaimer removed")).then((ok) => { if (ok) { setText(""); setOpen(false); } })}>{tr("Remove")}</button>}
        <button className="btn btn-ghost" onClick={() => setOpen(false)}>{tr("Cancel")}</button>
      </div>
      <span className="muted" style={{ fontSize: 11.5 }}>{tr("Added below the message, whether it's sent from Bishnoi on the web or from a desktop or phone app. Signed or encrypted mail from apps is left unchanged.")}</span>
    </div>
  );
}

/** BIMI: the brand logo receivers show next to mail from this domain. */
function BrandLogo({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [svg, setSvg] = useState<string | null>(null);
  const [certUrl, setCertUrl] = useState(d.bimi?.certUrl ?? "");
  const saved = (r: unknown) => { const w = (r as { warnings?: string[] }).warnings ?? []; return `${tr("Brand logo saved — publish the BIMI record below")}${w.length ? `. ${w.join(" ")}` : ""}`; };
  if (!open) return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>{tr("Brand logo")}</span>
      {d.bimi
        ? <><img src={`${d.bimi.url}?v=${d.bimi.sha256.slice(0, 12)}`} alt="" width={28} height={28} style={{ borderRadius: "50%", border: "1px solid var(--border)", background: "#fff" }} /><span>{d.bimi.certUrl ? tr("BIMI logo with a mark certificate") : tr("BIMI logo")}</span></>
        : <span>{tr("None — receivers such as Gmail, Yahoo and Apple Mail can show your logo next to your mail (BIMI)")}</span>}
      <button className="btn" onClick={() => { setSvg(null); setCertUrl(d.bimi?.certUrl ?? ""); setOpen(true); }}>{d.bimi ? tr("Change") : tr("Add")}</button>
    </div>
  );
  const pick = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 32 * 1024) { await showAlert(tr("\"{name}\" is {size} KB. BIMI logos can be at most 32 KB.", { name: f.name, size: Math.ceil(f.size / 1024) }), { title: tr("Logo too large") }); return; }
    setSvg(await f.text());
  };
  return (
    <div style={{ display: "grid", gap: 6, margin: "8px 0", fontSize: 12.5 }}>
      <div className="muted">{tr("Brand logo for @{domain}: a square SVG in the SVG Tiny PS profile (baseProfile=\"tiny-ps\", a <title>, no scripts, links or embedded images), up to 32 KB. Most design tools can export it; the file is checked when you save.", { domain: d.name })}</div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <label className="btn"><Upload {...I} />{svg ? tr("Choose another file") : d.bimi ? tr("Replace logo") : tr("Choose SVG file")}<input type="file" accept=".svg,image/svg+xml" hidden onChange={(e) => void pick(e.target.files?.[0])} /></label>
        {svg && <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} alt={tr("Preview")} width={48} height={48} style={{ borderRadius: "50%", border: "1px solid var(--border)", background: "#fff" }} />}
      </div>
      <label className="muted">{tr("Mark certificate address (optional: a VMC or CMC .pem from a certificate authority; Gmail and Apple Mail need one)")}
        <input className="input" type="url" placeholder="https://example.com/bimi/vmc.pem" value={certUrl} onChange={(e) => setCertUrl(e.target.value)} />
      </label>
      <div className="row">
        <button className="btn btn-primary" disabled={busy || (!svg && !d.bimi)} onClick={() => void run(() => api(`admin/domains/${d.id}/bimi`, { method: "PUT", body: { ...(svg ? { svg } : {}), certUrl: certUrl.trim() } }), saved).then((ok) => { if (ok) setOpen(false); })}>{tr("Save")}</button>
        {d.bimi && <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(tr("Remove the brand logo? Delete the BIMI record from DNS too, or receivers will keep looking for it."), { ok: "Remove", danger: true })) { if (await run(() => api(`admin/domains/${d.id}/bimi`, { method: "PUT", body: { svg: null } }), () => tr("Brand logo removed"))) setOpen(false); } }}>{tr("Remove")}</button>}
        <button className="btn btn-ghost" onClick={() => setOpen(false)}>{tr("Cancel")}</button>
      </div>
      <span className="muted" style={{ fontSize: 11.5 }}>{tr("Receivers show the logo only when DMARC for the domain is enforced (p=quarantine or p=reject). The logo is published at a public address so receivers can fetch it.")}</span>
    </div>
  );
}

/** Warm-up: caps mail to outside recipients per day, doubling daily, for a new domain or server. */
function Warmup({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => void }) {
  const on = Boolean(d.warmup && d.warmup.capToday !== null);
  return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>{tr("Warm-up")}</span>
      <span>{on ? tr("On: up to {n} outside recipients today, doubling every day", { n: num(d.warmup!.capToday!) }) : d.warmup ? tr("Finished: sending at full volume") : tr("Off")}</span>
      <button className="btn" disabled={busy} onClick={() => run(() => api(`admin/domains/${d.id}/warmup`, { method: "PUT", body: { on: !on } }), () => (on ? tr("Warm-up turned off") : tr("Warm-up started: 50 outside recipients today, doubling daily")))}>{on ? tr("Stop") : tr("Start warm-up")}</button>
      {!on && <span style={{ fontSize: 11.5 }}>{tr("For a new domain or a new sending server: starts at 50 outside recipients a day and doubles daily, so receivers learn to trust it.")}</span>}
    </div>
  );
}

/** MTA-STS: tells other mail servers to deliver to this domain only over verified TLS. */
function MtaSts({ d, busy, run }: { d: Domain; busy: boolean; run: (fn: () => Promise<unknown>, ok: (r: unknown) => string) => void }) {
  const mode = d.mtaSts?.mode ?? "off";
  const change = async (next: "off" | "testing" | "enforce") => {
    if (next === mode) return;
    const confirm = next === "enforce" ? tr("Enforce MTA-STS for {domain}? Servers that honour it will only deliver over TLS with a valid certificate for this server, and keep doing so for a week even if you turn it off. Try \"Testing\" first and check the TLS reports.", { domain: d.name })
      : next === "off" ? tr("Turn off MTA-STS for {domain}? Delete the _mta-sts record too. Senders that cached the policy keep applying it until it expires (up to a week).", { domain: d.name }) : null;
    if (confirm && !await askConfirm(confirm, { ok: next === "off" ? "Turn off" : "Continue", danger: next === "off" })) return;
    run(() => api(`admin/domains/${d.id}/mta-sts`, { method: "PUT", body: { mode: next } }), (r) => {
      const w = (r as { warnings?: string[] }).warnings ?? [];
      return `${next === "off" ? tr("MTA-STS turned off") : tr("MTA-STS policy updated — publish the records below")}${w.length ? `. ${w.join(" ")}` : ""}`;
    });
  };
  return (
    <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0", flexWrap: "wrap" }}>
      <span style={{ minWidth: 92 }}>MTA-STS</span>
      <select className="input" style={{ width: "auto" }} disabled={busy || (!d.verifiedAt && mode === "off")} value={mode} onChange={(e) => void change(e.target.value as "off" | "testing" | "enforce")} aria-label={tr("MTA-STS policy")}>
        <option value="off">{tr("Off")}</option><option value="testing">{tr("Testing: report problems, still deliver")}</option><option value="enforce">{tr("Enforce: refuse delivery without verified TLS")}</option>
      </select>
      <span>{!d.verifiedAt && mode === "off" ? tr("Verify the domain first.") : mode === "off" ? tr("Other servers may deliver mail to you without encryption.") : tr("Publish the MTA-STS records below. {host} needs a TLS certificate on the web server.", { host: `mta-sts.${d.name}` })}</span>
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
const day = (s: string) => new Date(s).toLocaleDateString(regionNow().locale, { month: "short", day: "numeric", timeZone: regionNow().timeZone });

/** DMARC aggregate reports and TLS reports received for one domain. */
function DomainReports({ d, onClose }: { d: Domain; onClose: () => void }) {
  const [days, setDays] = useState(30);
  const [r, setR] = useState<ReportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); setR(null); api<ReportSummary>(`admin/domains/${d.id}/reports?days=${days}`).then(setR, (e) => setError(errText(e))); }, [d.id, days]);
  useEffect(load, [load]);
  const n = num;
  return (
    <Modal title={tr("Reports for {domain}", { domain: d.name })} onClose={onClose}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <select className="input" style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label={tr("Period")}>
          <option value={7}>{tr("Last 7 days")}</option><option value={30}>{tr("Last 30 days")}</option><option value={90}>{tr("Last 90 days")}</option><option value={365}>{tr("Last year")}</option>
        </select>
      </div>
      {error && <LoadError error={error} onRetry={load} what="the reports" />}
      {!r && !error && <div className="muted">{tr("Loading…")}</div>}
      {r && <>
        <h3 style={{ margin: "8px 0 2px" }}>{tr("Who sends mail as @{domain} (DMARC)", { domain: d.name })}</h3>
        {r.dmarc.total === 0
          ? <div className="muted" style={{ fontSize: 12.5 }}>{tr("No DMARC reports in this period. Receivers such as Gmail, Yahoo and Microsoft send them daily to the rua= address of your DMARC record; make sure it includes {address}.", { address: `mailto:${r.addresses.dmarc}` })}</div>
          : <>
            <div className="row" style={{ gap: 18, flexWrap: "wrap", fontSize: 13 }}>
              <span>{boldIn(tr("{n} messages reported"), "{n}", n(r.dmarc.total))}</span>
              <span className="att-status accepted">{tr("{percent} passed DMARC", { percent: pct(r.dmarc.passed, r.dmarc.total) })}</span>
              {r.dmarc.failed > 0 && <span className="att-status declined">{tr("{n} failed", { n: n(r.dmarc.failed) })}</span>}
            </div>
            <div className="muted" style={{ fontSize: 11.5 }}>{tr("A source that fails is either a service you use that isn't set up to sign for your domain (add it to SPF or give it a DKIM key), or someone forging your address.")}</div>
            <TableScroll><table className="table" style={{ fontSize: 11.5 }}>
              <thead><tr><th>{tr("Sending server")}</th><th>{tr("Messages")}</th><th>{tr("Passed")}</th><th>{tr("Failed")}</th><th>{tr("Authenticated as")}</th></tr></thead>
              <tbody>{r.dmarc.sources.map((s) => (
                <tr key={s.sourceIp}>
                  <td style={{ wordBreak: "break-all" }}>{s.sourceIp}{s.hostName && <div className="muted">{s.hostName}</div>}</td>
                  <td>{n(s.total)}</td>
                  <td>{pct(s.passed, s.total)}</td>
                  <td className={s.failed ? "error" : ""}>{n(s.failed)}{s.failed > 0 && (s.quarantined || s.rejected) ? <div className="muted">{s.rejected ? tr("{n} rejected", { n: n(s.rejected) }) : ""}{s.rejected && s.quarantined ? ", " : ""}{s.quarantined ? tr("{n} sent to spam", { n: n(s.quarantined) }) : ""}</div> : null}</td>
                  <td className="muted" style={{ wordBreak: "break-all" }}>{s.dkimDomains.length ? `DKIM: ${s.dkimDomains.join(", ")}` : tr("No DKIM")}{" · "}{s.spfDomains.length ? `SPF: ${s.spfDomains.join(", ")}` : tr("No SPF")}</td>
                </tr>
              ))}</tbody>
            </table></TableScroll>
            <details><summary className="muted" style={{ fontSize: 12 }}>{tr("{n} most recent reports", { n: r.dmarc.reports.length })}</summary>
              <table className="table" style={{ fontSize: 11.5 }}><tbody>{r.dmarc.reports.map((x, i) => <tr key={i}><td>{x.reporter}</td><td className="muted">{day(x.beginAt)} – {day(x.endAt)}</td><td>{tr("{n} messages", { n: n(x.messages) })}</td><td className="muted">p={x.policy.p ?? "?"}</td></tr>)}</tbody></table>
            </details>
          </>}
        <h3 style={{ margin: "14px 0 2px" }}>{tr("Encrypted delivery to you (TLS reports)")}</h3>
        {r.tls.success + r.tls.failure === 0
          ? <div className="muted" style={{ fontSize: 12.5 }}>{tr("No TLS reports in this period. Senders such as Google and Microsoft send them to the address in your TLS-RPT record ({address}).", { address: `mailto:${r.addresses.tls}` })}</div>
          : <>
            <div className="row" style={{ gap: 18, flexWrap: "wrap", fontSize: 13 }}>
              <span>{boldIn(tr("{n} connections reported"), "{n}", n(r.tls.success + r.tls.failure))}</span>
              <span className="att-status accepted">{tr("{percent} encrypted successfully", { percent: pct(r.tls.success, r.tls.success + r.tls.failure) })}</span>
              {r.tls.failure > 0 && <span className="att-status declined">{tr("{n} failed", { n: n(r.tls.failure) })}</span>}
            </div>
            {r.tls.failuresByType.length > 0 && <div className="muted" style={{ fontSize: 12 }}>{tr("Failures: {list}. With MTA-STS enforced, these messages weren't delivered by senders that honour it.", { list: r.tls.failuresByType.map((f) => `${f.resultType} (${n(f.count)})`).join(", ") })}</div>}
            <details><summary className="muted" style={{ fontSize: 12 }}>{tr("{n} most recent reports", { n: r.tls.reports.length })}</summary>
              <table className="table" style={{ fontSize: 11.5 }}><tbody>{r.tls.reports.map((x, i) => <tr key={i}><td>{x.reporter}</td><td className="muted">{day(x.beginAt)} – {day(x.endAt)}</td><td>{x.policyType}</td><td>{tr("{ok} ok · {failed} failed", { ok: n(x.success), failed: n(x.failure) })}</td></tr>)}</tbody></table>
            </details>
          </>}
      </>}
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>{tr("Close")}</button></div>
    </Modal>
  );
}

/** Domain alias and catch-all settings for one domain. */
function DomainRouting({ d, domains, targets, busy, run }: { d: Domain; domains: Domain[]; targets: MailboxTarget[]; busy: boolean; run: (fn: () => Promise<unknown>, ok: string) => void }) {
  const [aliasTarget, setAliasTarget] = useState("");
  const pending = d.verifiedAt ? "" : ` ${tr("It takes effect once the domain is verified.")}`;
  if (d.aliasOf) {
    return (
      <div className="muted row" style={{ fontSize: 12.5, margin: "10px 0", flexWrap: "wrap" }}>
        <span>{tr("Mail to {from} is delivered to {to}, including its aliases, groups and catch-all.", { from: `name@${d.name}`, to: `name@${d.aliasOf.name}` })}{pending}</span>
        <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(tr("Stop delivering mail for {domain} to {target}? Mail to {domain} will be refused.", { domain: d.name, target: d.aliasOf!.name }), { ok: "Remove alias", danger: true })) run(() => api(`admin/domains/${d.id}/alias`, { method: "PUT", body: { targetId: null } }), tr("Domain alias removed")); }}>{tr("Remove alias")}</button>
      </div>
    );
  }
  const aliasCandidates = domains.filter((x) => x.id !== d.id && !x.aliasOf);
  const canBeAlias = !d.isPrimary && d.mailboxes === 0 && d.aliases.length === 0 && !d.catchAll && aliasCandidates.length > 0;
  const current = d.catchAll;
  return (
    <div style={{ fontSize: 12.5, margin: "10px 0", display: "grid", gap: 8 }}>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <span style={{ minWidth: 92 }}>{tr("Catch-all")}</span>
        <select className="input" style={{ maxWidth: 320 }} disabled={busy} value={current?.mailboxId ?? ""}
          onChange={async (e) => {
            // Rerouting mail takes effect at once: say what will happen and ask first.
            const v = e.target.value || null;
            const target = targets.find((t) => t.id === v);
            const question = v ? tr("Deliver mail sent to any unknown address @{domain} to {address}?", { domain: d.name, address: target?.address ?? "" }) : tr("Turn off the catch-all for {domain}? Mail to unknown addresses will be refused.", { domain: d.name });
            if (!await askConfirm(question, { ok: v ? "Continue" : "Turn off", danger: !v })) return;
            run(() => api(`admin/domains/${d.id}/catch-all`, { method: "PUT", body: { mailboxId: v } }), v ? tr("Catch-all address set") : tr("Catch-all turned off"));
          }}>
          <option value="">{tr("Off: mail to unknown addresses is refused")}</option>
          {current && !targets.some((t) => t.id === current.mailboxId) && <option value={current.mailboxId}>{current.address || tr("Unknown mailbox")}{current.disabled ? ` ${tr("(turned off)")}` : ""}</option>}
          {targets.map((t) => <option key={t.id} value={t.id}>{t.displayName} ({t.address}){t.kind === "shared" ? ` · ${tr("shared")}` : ""}</option>)}
        </select>
        <span className="muted">{current ? `${tr("Mail to any unknown address @{domain} goes to {address}.", { domain: d.name, address: current.address })}${current.disabled ? ` ${tr("That mailbox is turned off, so this mail is refused.")}` : ""}${pending}` : ""}</span>
      </div>
      {d.aliases.length > 0 && <div className="muted">{tr("Domain aliases: {list} (mail to name@alias arrives as name@{domain})", { list: d.aliases.join(", "), domain: d.name })}</div>}
      {canBeAlias && (
        <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
          e.preventDefault();
          const t = domains.find((x) => x.id === aliasTarget);
          if (t && await askConfirm(tr("Make {domain} an alias of {target}? Mail to name@{domain} will be delivered to name@{target}.", { domain: d.name, target: t.name }), { ok: "Make alias" })) run(() => api(`admin/domains/${d.id}/alias`, { method: "PUT", body: { targetId: t.id } }), tr("{domain} is now an alias of {target}", { domain: d.name, target: t.name }));
        }}>
          <span style={{ minWidth: 92 }}>{tr("Domain alias")}</span>
          <select className="input" style={{ maxWidth: 240 }} value={aliasTarget} onChange={(e) => setAliasTarget(e.target.value)}>
            <option value="">{tr("Make this an alias of…")}</option>
            {aliasCandidates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          <button className="btn" disabled={busy || !aliasTarget}>{tr("Make alias")}</button>
        </form>
      )}
    </div>
  );
}

function DomainsSection() {
  const toast = useToast();
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [targets, setTargets] = useState<MailboxTarget[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reportsFor, setReportsFor] = useState<Domain | null>(null);
  const load = useCallback(() => api<Domain[]>("admin/domains").then((d) => { setDomains(d); setError(null); }, (e) => setError(errText(e))), []);
  useEffect(() => { void load(); void api<MailboxTarget[]>("admin/domains/catch-all-targets").then(setTargets).catch(() => undefined); }, [load]);
  /** Resolves true when the change was made (errors are shown as a toast). */
  const run = async (id: string, fn: () => Promise<unknown>, ok?: (r: unknown) => string): Promise<boolean> => {
    setBusy(id);
    try { const r = await fn(); if (ok) toast({ text: ok(r) }); await load(); return true; } catch (e) { toast({ text: errText(e), kind: "error" }); return false; } finally { setBusy(null); }
  };
  const checked = (r: unknown) => {
    if (resolverDown(r as DnsCheck)) return tr("DNS couldn't be checked: the server can't reach its DNS resolver");
    const bad = Object.values((r as DnsCheck).details ?? {}).filter((x) => x.status !== "ok").length;
    return bad ? tr(bad === 1 ? "DNS checked: {n} record needs attention" : "DNS checked: {n} records need attention", { n: bad }) : tr("DNS checked: everything is set up");
  };
  return (
    <div className="admin-page">
      <h2>{tr("Domains")}</h2>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (busy === "new") return; void run("new", () => api("admin/domains", { body: { name } }), () => tr("Domain added — publish the records below, then check DNS")).then((ok) => { if (ok) setName(""); }); }}>
        <input className="input" style={{ maxWidth: 320 }} placeholder="example.com" aria-label={tr("Domain name")} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={!name.trim() || busy === "new"}>{busy === "new" ? tr("Adding…") : tr("Add domain")}</button>
      </form>
      {error && <LoadError error={error} onRetry={() => void load()} what="the domains" />}
      {reportsFor && <DomainReports d={reportsFor} onClose={() => setReportsFor(null)} />}
      {!domains && !error && <LoadingMail />}
      {(domains ?? []).map((d) => {
        const chk: DnsCheck = d.lastDnsCheck ?? {};
        const keyLabel = d.dkim.status === "none" ? tr("Generate DKIM key") : d.dkim.status === "waiting" ? tr("New DKIM key") : tr("Rotate DKIM key");
        const keyConfirm = d.dkim.status === "signing"
          ? (d.dkim.nextSelector ? tr("Replace the new key that is waiting to be published? You will need to publish the replacement's record instead.") : tr("Start a key rotation? Mail stays signed with the current key until you publish the new key's record."))
          : d.dkim.status === "waiting" ? tr("Replace the key? If you already published its record, you will have to publish the new value.") : null;
        return (
          <div key={d.id} className="post-card" style={{ marginTop: 14 }}>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <div className="row" style={{ flexWrap: "wrap" }}><Globe {...I} /><strong style={{ fontSize: 14.5 }}>{d.name}</strong>{d.isPrimary && <span className="tag-pill">{tr("Primary")}</span>}{d.aliasOf && <span className="tag-pill">{tr("Alias of {domain}", { domain: d.aliasOf.name })}</span>}
                <span className={d.verifiedAt ? "att-status accepted" : "att-status declined"}>{d.verifiedAt ? tr("Verified") : tr("Not verified")}</span>
                <span className={`att-status ${d.dkim.status === "signing" ? "accepted" : d.dkim.status === "waiting" ? "tentative" : ""}`}>{d.dkim.status === "signing" ? tr("DKIM signing") : d.dkim.status === "waiting" ? tr("DKIM waiting for DNS") : tr("No DKIM")}</span>
                <span className="muted" style={{ fontSize: 11.5 }}>{tr(d.mailboxes === 1 ? "{n} mailbox" : "{n} mailboxes", { n: d.mailboxes })}</span></div>
              <div className="row" style={{ flexWrap: "wrap" }}>
                <button className="btn" disabled={busy === d.id} onClick={() => void run(d.id, () => api(`admin/domains/${d.id}/verify`, { method: "POST" }), checked)}><RefreshCw {...I} />{tr("Check DNS")}</button>
                {!d.aliasOf && <button className="btn" onClick={() => setReportsFor(d)}><BarChart3 {...I} />{tr("Reports")}</button>}
                <button className="btn" disabled={busy === d.id} onClick={async () => { if (!keyConfirm || await askConfirm(keyConfirm, { ok: "Continue" })) void run(d.id, () => api(`admin/domains/${d.id}/dkim`, { method: "POST" }), (r) => ((r as { rotation: boolean }).rotation ? tr("New key created — publish the new signing key record") : tr("DKIM key generated — publish the signing key record"))); }}><KeyRound {...I} />{keyLabel}</button>
                {d.dkim.nextSelector && <button className="btn" disabled={busy === d.id} onClick={async () => { if (await askConfirm(tr("Cancel the key rotation? The current key keeps signing."), { ok: "Cancel rotation" })) void run(d.id, () => api(`admin/domains/${d.id}/dkim/next`, { method: "DELETE" }), () => tr("Key rotation cancelled")); }}><X {...I} />{tr("Cancel rotation")}</button>}
                {!d.isPrimary && !d.aliasOf && d.verifiedAt && <button className="btn" disabled={busy === d.id} onClick={async () => { if (await askConfirm(tr("Make {domain} the primary domain? New addresses use it unless another domain is chosen, including imported users given only the part before @.", { domain: d.name }), { title: tr("Make primary"), ok: tr("Make primary") })) void run(d.id, () => api(`admin/domains/${d.id}/primary`, { method: "POST" }), () => tr("Primary domain changed")); }}>{tr("Make primary")}</button>}
                {!d.isPrimary && d.mailboxes === 0 && <button className="btn btn-danger" title={tr("Remove {domain}", { domain: d.name })} aria-label={tr("Remove {domain}", { domain: d.name })} disabled={busy === d.id} onClick={async () => { if (await askConfirm(tr("Remove {domain}?", { domain: d.name }), { ok: "Remove", danger: true })) void run(d.id, () => api(`admin/domains/${d.id}`, { method: "DELETE" }), () => tr("Domain removed")); }}><Trash2 {...I} /></button>}
              </div>
            </div>
            <DomainRouting d={d} domains={domains ?? []} targets={targets} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, () => ok)} />
            {!d.aliasOf && <Disclaimer d={d} busy={busy === d.id} run={(fn, ok) => run(d.id, fn, () => ok)} />}
            {!d.aliasOf && <BrandLogo d={d} busy={busy === d.id} run={(fn, ok) => run(d.id, fn, ok)} />}
            {!d.aliasOf && <MtaSts d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, ok)} />}
            {!d.aliasOf && <Warmup d={d} busy={busy === d.id} run={(fn, ok) => void run(d.id, fn, ok)} />}
            <DkimSummary d={d} chk={chk} />
            {resolverDown(chk) && <div className="banner" role="alert" style={{ margin: "8px 0" }}>{tr("None of the records could be looked up. The server can't reach its DNS resolver. Check DNS_SERVERS in the server's .env (and that the server can reach those servers on port 53), then press Check DNS again.")}</div>}
            <TableScroll><table className="table" style={{ fontSize: 11.5 }}>
              <thead><tr><th>{tr("Purpose")}</th><th>{tr("Type")}</th><th>{tr("Name")}</th><th>{tr("Value")}</th><th>{tr("Status")}</th></tr></thead>
              <tbody>
                {d.records.map((r) => {
                  // Checks stored before the detailed format only have booleans.
                  const old = chk[r.key];
                  const s = chk.details?.[r.key] ?? (typeof old === "boolean" ? { status: old ? "ok" as const : "missing" as const } : undefined);
                  const [label, cls] = s ? RECORD_STATUS[s.status] : [r.optional ? "Optional" : "Not checked", ""];
                  return (
                    <tr key={r.key}>
                      <td>{tr(r.purpose)}</td><td>{r.type}</td><td style={{ wordBreak: "break-all" }}>{r.name}</td>
                      <td style={{ wordBreak: "break-all", maxWidth: 360 }}><code style={{ fontSize: 11 }}>{r.value}</code> <button className="icon-btn sm" title={tr("Copy")} onClick={() => void navigator.clipboard.writeText(r.value).then(() => toast({ text: tr("Copied") }), () => toast({ text: tr("Couldn't copy; select the value and copy it"), kind: "error" }))}><Copy size={14} /></button></td>
                      <td style={{ minWidth: 150 }}><span className={`att-status ${cls}`}>{tr(label)}</span>{s?.note && <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>{s.note}</div>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table></TableScroll>
            {typeof chk.checkedAt === "string" && <div className="muted" style={{ fontSize: 11 }}>{tr("Last checked {time}", { time: fmtDate(chk.checkedAt) })}</div>}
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
  if (!rows.length) return <EmptyState text={tr("No activity yet.")} />;
  return (
    <TableScroll><table className="table"><tbody>
      {rows.map((r) => (
        <tr key={r.id}>
          <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
          <td>{r.actor ?? tr("System")}</td>
          <td>{actionLabel(r.action)}{r.meta && typeof r.meta.address === "string" ? <span className="muted"> · {r.meta.address}</span> : typeof r.meta?.name === "string" ? <span className="muted"> · {r.meta.name}</span> : null}</td>
        </tr>
      ))}
    </tbody></table></TableScroll>
  );
}

function AuditSection() {
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [filter, setFilter] = useState("");
  const toast = useToast();
  const [settings, setSettings] = useState<{ retentionDays: number | null; canChange: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Older entries may exist: the last page came back full (100). */
  const [hasMore, setHasMore] = useState(false);
  // Only the latest request may fill the table: a slow answer for an earlier filter is dropped.
  const version = useRef(0);
  const load = useCallback(() => {
    const v = ++version.current;
    setError(null); setRows(null);
    void api<AuditRow[]>(`admin/audit${filter ? `?action=${encodeURIComponent(filter)}` : ""}`).then((r) => { if (v === version.current) { setRows(r); setHasMore(r.length >= 100); } }, (e) => { if (v === version.current) setError(errText(e)); });
  }, [filter]);
  useEffect(load, [load]);
  useEffect(() => { void api<{ retentionDays: number | null; canChange: boolean }>("admin/audit/settings").then(setSettings).catch(() => undefined); }, []);
  const setRetention = async (v: string) => {
    const retentionDays = v === "" ? null : Number(v);
    if (retentionDays && !await askConfirm(tr("Delete audit entries older than {n} days? Older entries are removed within the hour and can't be recovered.", { n: retentionDays }), { ok: "Save", danger: true })) return;
    try { await api("admin/audit/settings", { method: "PUT", body: { retentionDays } }); setSettings((s) => s && { ...s, retentionDays }); toast({ text: tr("Audit log retention saved") }); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}><h2>{tr("Audit log")}</h2>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ width: 220 }} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{tr("All activity")}</option><option value="admin.user">{tr("User administration")}</option><option value="admin.domain">{tr("Domains")}</option><option value="user.">{tr("Account security")}</option><option value="mail.">{tr("Mail activity (deleting, sharing, forwarding, sending as)")}</option><option value="admin.ediscovery">{tr("eDiscovery")}</option><option value="admin.migration">{tr("Migration")}</option><option value="admin.audit">{tr("Audit log")}</option>
            <option value="admin.signature">{tr("Signatures")}</option><option value="admin.group">{tr("Groups")}</option><option value="admin.shared">{tr("Shared mailboxes")}</option><option value="admin.alias">{tr("Email aliases")}</option><option value="admin.policy">{tr("Mail policies")}</option><option value="admin.spam">{tr("Spam control")}</option><option value="admin.security">{tr("Security policies")}</option><option value="admin.retention">{tr("Retention")}</option><option value="admin.backup">{tr("Backups")}</option><option value="admin.resource">{tr("Rooms and equipment")}</option><option value="admin.role">{tr("Admin roles")}</option><option value="admin.directory">{tr("Directory sync")}</option><option value="admin.sso">{tr("Single sign-on")}</option><option value="admin.org">{tr("Organization")}</option>
          </select>
          <a className="btn" href={`/api/admin/audit/export${filter ? `?action=${encodeURIComponent(filter)}` : ""}`}>{tr("Export CSV")}</a>
        </div>
      </div>
      {settings && (
        <div className="row muted" style={{ fontSize: 12.5, margin: "6px 0 12px", flexWrap: "wrap" }}>
          <span>{tr("Keep entries")}</span>
          <select className="input" style={{ width: "auto" }} value={settings.retentionDays ?? ""} disabled={!settings.canChange} onChange={(e) => void setRetention(e.target.value)}>
            <option value="">{tr("Forever")}</option><option value="90">{tr("{n} days", { n: 90 })}</option><option value="180">{tr("{n} days", { n: 180 })}</option><option value="365">{tr("1 year")}</option><option value="730">{tr("{n} years", { n: 2 })}</option><option value="1825">{tr("{n} years", { n: 5 })}</option><option value="3650">{tr("{n} years", { n: 10 })}</option>
          </select>
          {!settings.canChange && <span>{tr("Only the super admin can change this.")}</span>}
        </div>
      )}
      {error ? <LoadError error={error} onRetry={load} what="the audit log" /> : rows ? <AuditTable rows={rows} /> : <div className="muted">{tr("Loading…")}</div>}
      {rows && hasMore && <button className="btn" disabled={loadingMore} onClick={() => { setLoadingMore(true); const v = version.current; void api<AuditRow[]>(`admin/audit?before=${encodeURIComponent(rows[rows.length - 1]!.createdAt)}${filter ? `&action=${encodeURIComponent(filter)}` : ""}`).then((more) => { if (v === version.current) { setRows([...rows, ...more]); setHasMore(more.length >= 100); } }, (e) => toast({ text: errText(e), kind: "error" })).finally(() => setLoadingMore(false)); }}>{loadingMore ? tr("Loading…") : tr("Load older")}</button>}
    </div>
  );
}

function OrgSection({ onName }: { onName: (n: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [savedName, setSavedName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useAdminDirty(name !== savedName);
  const load = useCallback(() => { setError(null); api<{ org: { name: string } }>("admin/overview").then((r) => { setName(r.org.name); setSavedName(r.org.name); }, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <div className="admin-page">
      <h2>{tr("Organization")}</h2>
      {error && <LoadError error={error} onRetry={load} what="the organization" />}
      <form className="row" onSubmit={async (e) => { e.preventDefault(); if (busy) return; setBusy(true); try { await api("admin/org", { method: "PATCH", body: { name } }); onName(name); setSavedName(name); toast({ text: tr("Organization updated") }); } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); } }}>
        <label htmlFor="org-name" className="muted">{tr("Name")}</label>
        <input id="org-name" className="input" style={{ maxWidth: 360 }} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={busy || !name.trim()}>{busy ? tr("Saving…") : tr("Save")}</button>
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
  useAdminDirty(Boolean(draft.text.trim()));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<NonNullable<typeof b>>("admin/org/branding").then((r) => { setB(r); setError(null); }, (e) => setError(errText(e))), []);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { if (busy) return; setBusy(true); try { await fn(); toast({ text: ok }); await load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
  if (error) return <LoadError error={error} onRetry={() => void load()} what="the logo and announcement" />;
  if (!b) return null;
  return (
    <>
      <h3 style={{ marginTop: 24 }}>{tr("Logo")}</h3>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {b.logoVersion ? <img src={`/api/org/logo?v=${b.logoVersion}`} alt={tr("Current logo")} style={{ height: 40, maxWidth: 200, objectFit: "contain", border: "1px solid var(--border)", borderRadius: 6, padding: 4 }} /> : <span className="muted">{tr("No logo")}</span>}
        <label className="btn">{tr("Upload…")}<input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => {
          const f = e.target.files?.[0]; e.target.value = "";
          if (f) { const form = new FormData(); form.append("file", f); void run(() => api("admin/org/logo", { method: "PUT", form }), tr("Logo updated")); }
        }} /></label>
        {b.logoVersion && <button className="btn btn-danger" disabled={busy} onClick={async () => { if (await askConfirm(tr("Remove the organization logo?"), { ok: "Remove", danger: true })) void run(() => api("admin/org/logo", { method: "DELETE" }), tr("Logo removed")); }}>{tr("Remove")}</button>}
        <span className="muted" style={{ fontSize: 11.5 }}>{tr("PNG, JPEG or WebP, up to 256 KB. Shown to everyone in the organization.")}</span>
      </div>
      <h3 style={{ marginTop: 24 }}>{tr("Announcement")}</h3>
      {b.announcement
        ? <div className="banner" style={{ justifyContent: "space-between" }}><span><strong>{b.announcement.level === "warning" ? tr("Warning") : tr("Info")}:</strong> {b.announcement.text}{b.announcement.until ? <span className="muted"> · {tr("until {time}", { time: fmtDate(b.announcement.until) })}</span> : null}</span>
            <button className="btn" disabled={busy} onClick={() => void run(() => api("admin/org/announcement", { method: "PUT", body: { announcement: null } }), tr("Announcement ended"))}>{tr("End now")}</button></div>
        : <div className="muted">{tr("No announcement. People see it at the bottom of Mail until they dismiss it.")}</div>}
      <div style={{ display: "grid", gap: 8, maxWidth: 560, marginTop: 10 }}>
        <textarea className="input" rows={2} maxLength={500} placeholder={tr("e.g. Mail maintenance on Saturday 22:00–23:00")} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ width: "auto" }} value={draft.level} onChange={(e) => setDraft({ ...draft, level: e.target.value as "info" | "warning" })}><option value="info">{tr("Info")}</option><option value="warning">{tr("Warning")}</option></select>
          <label className="muted row">{tr("Until")}<input className="input" type="datetime-local" min={toInput(new Date())} value={draft.until} onChange={(e) => setDraft({ ...draft, until: e.target.value })} /></label>
          <button className="btn btn-primary" disabled={busy || !draft.text.trim()} onClick={() => {
            const until = draft.until ? fromInput(draft.until) : null;
            if (until && until.getTime() <= Date.now()) { toast({ text: tr("Choose an end time in the future, or leave it empty to show the announcement until you end it."), kind: "error" }); return; }
            void run(async () => {
            await api("admin/org/announcement", { method: "PUT", body: { announcement: { text: draft.text, level: draft.level, until: draft.until ? fromInput(draft.until)?.toISOString() ?? null : null } } });
            setDraft({ text: "", level: "info", until: "" });
          }, tr("Announcement posted"));
          }}>{b.announcement ? tr("Replace announcement") : tr("Post announcement")}</button>
        </div>
      </div>
    </>
  );
}
