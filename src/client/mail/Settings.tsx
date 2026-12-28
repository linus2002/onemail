"use client";
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { deviceName, TwoFactorSettings } from "./TwoFactor";
import { ArrowDown, ArrowUp, Check, Search, X } from "lucide-react";
import { api, ApiError, hasUnsavedWork, registerUnsavedWork } from "../api";
import { currentHistoryIndex, historyIndexOf } from "./history-index";
import type { Folder, Preferences, Tag } from "./types";
import { useToast, LoadingMail } from "./ui";
import { ExternalAccounts, ImportFromAccount } from "./ExternalAccounts";
import { Forwarding } from "./Forwarding";
import { Delegation } from "./Delegation";
import { SendAs } from "./SendAs";
import { LanguageRegion } from "./Region";
import { StorageView } from "./Storage";
import { ImportMail } from "./ImportMail";
import { LargeFiles } from "./LargeFiles";
import { MailApps } from "./MailApps";
import { LockedArea, ManagedNote, modeOf, type Managed, type ManagedArea } from "./Managed";
import { PushNotifications } from "./PushNotifications";
import { ApiSettings } from "./ApiSettings";
import { SmimeSettings } from "./SmimeSettings";
import { PgpSettings } from "./PgpSettings";
import { MailMerges } from "./MailMerge";
import { FolderSettings } from "./FolderSettings";
import { SendWarningSettings } from "./SendWarnings";
import { SnippetSettings } from "./Snippets";
import { fmt as fmtDate, fromInput, toInput } from "../time";
import { mailMoveTargets, templateFolderIds } from "./folders";
import { PasswordStrength } from "../PasswordStrength";
import { askConfirm, askPassword, errText } from "../apps/dialogs";
import { t } from "../i18n";
import { WorkDetailsFields, type WorkDetails } from "../admin/Signatures";
import { SignatureDesigner, type DesignField } from "../admin/SignatureDesigner";
import { fillPersonalSignature, loadSignatureProfile } from "./personal-signature";

/** Extra words the settings search matches, so "password" finds Security. */
const KEYWORDS: Partial<Record<string, string>> = {
  appearance: "theme dark night colour color density reading pane font size keyboard shortcuts notifications",
  notifications: "push phone mobile alerts devices install app",
  region: "time zone language locale date format week",
  reading: "mark as read images conversation thread snooze",
  compose: "editor undo send font cc bcc signature placement warning forgot attachment external outside subject reply all",
  signatures: "signature",
  filters: "rules sort move auto",
  autoarchive: "archive old mail",
  moderation: "groups approve",
  vacation: "out of office auto reply away holiday",
  antispam: "block allow sender spam junk",
  sendas: "alias from address",
  forwarding: "forward redirect",
  external: "pop gmail fetch accounts",
  mailapps: "imap pop smtp app password outlook thunderbird caldav carddav calendar contacts sync iphone ipad mac android phone mobile exchange activesync eas jmap profile apple",
  api: "api token webhook integration zapier make n8n developer automation",
  merges: "mail merge bulk personalized csv spreadsheet campaign",
  smime: "s/mime smime certificate sign signature encrypt encryption p12 pfx",
  pgp: "openpgp pgp gpg gnupg key sign signature encrypt encryption autocrypt wkd",
  storage: "quota space trash",
  folders: "folder folders unread size notifications bell alerts conversation thread create new manage",
  import: "mbox eml upload",
  largefiles: "attachments links",
  snippets: "text templates quick text canned responses #",
  security: "password two-factor 2fa passkey sessions recovery email sign out devices login history",
  delegation: "delegate assistant access share mailbox send on behalf send as",
};

type Section = "appearance" | "notifications" | "region" | "reading" | "compose" | "snippets" | "signatures" | "folders" | "filters" | "autoarchive" | "moderation" | "vacation" | "antispam" | "sendas" | "forwarding" | "delegation" | "external" | "mailapps" | "api" | "smime" | "pgp" | "merges" | "storage" | "import" | "largefiles" | "security";
const SECTIONS: [Section, string][] = [
  ["appearance", "Appearance & layout"], ["notifications", "Notifications"], ["region", "Language & region"], ["reading", "Mail view options"], ["compose", "Compose"], ["snippets", "Snippets"], ["signatures", "Signatures"],
  ["folders", "Folders"], ["filters", "Filters"], ["autoarchive", "Auto-archive"], ["moderation", "Group moderation"], ["vacation", "Vacation reply"], ["antispam", "Anti-spam lists"], ["sendas", "Send mail as"], ["forwarding", "Forwarding"], ["delegation", "Delegation"], ["external", "External accounts"], ["mailapps", "Mail apps and sync"], ["api", "API & webhooks"], ["smime", "S/MIME"], ["pgp", "OpenPGP"], ["merges", "Mail merges"], ["storage", "Storage"], ["import", "Import mail"], ["largefiles", "Large files"], ["security", "Security & sessions"],
];

/** Settings sections an administrator can lock or hide (the server's areas, mail/managed-areas.ts). */
const SECTION_AREA: Partial<Record<Section, ManagedArea>> = { signatures: "signatures", filters: "filters", vacation: "autoReply", forwarding: "forwarding", delegation: "delegation" };

interface Props {
  mailboxId: string;
  mailboxAddress: string;
  mailboxName?: string;
  /** Set when the open mailbox is a shared one: its mailbox-level settings affect every member. */
  sharedMailbox?: { displayName: string; canChange: boolean };
  /** The open mailbox's kind and the person's permission on it (which folders can notify: FolderSettings). */
  mailboxKind?: string;
  mailboxPermission?: string;
  prefs: Preferences;
  folders: Folder[];
  tags: Tag[];
  onPrefs: (p: Preferences) => void;
  /** Open a folder in the mail view, largest messages first. */
  onShowFolder?: (folderId: string) => void;
  /** Open a folder in the mail view (Settings → Folders). */
  onOpenFolder?: (folderId: string) => void;
  /** Whether the person can change this mailbox's folders (create one). */
  canWrite?: boolean;
  /** The open section, when the parent keeps it (otherwise Settings keeps it itself). */
  section?: string | null;
  onSection?: (section: string) => void;
  /** Whether Settings is the tab in front (it stays mounted, hidden, behind other tabs). Default true. */
  visible?: boolean;
}

/** Runs an action and shows a toast if it fails (so a click never fails silently). */
function useAttempt() {
  const toast = useToast();
  return async (fn: () => Promise<unknown>, failPrefix = "") => { try { await fn(); } catch (e) { toast({ text: `${failPrefix}${errText(e)}`, kind: "error" }); } };
}

/**
 * One setting: a name and its control(s). With `htmlFor` the name is the control's <label>;
 * otherwise the row is a group named by it (radio buttons, several controls).
 */
function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  const id = useId();
  // Labels are English; they're translated here (an already translated label passes through unchanged).
  if (htmlFor) return <div className="setting"><label htmlFor={htmlFor}>{t(label)}</label><div>{children}</div></div>;
  return <div className="setting" role="group" aria-labelledby={id}><div id={id}>{t(label)}</div><div>{children}</div></div>;
}

/** Options are [value, English label]; the labels are translated here. */
function Radio<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  const name = useId();
  return (
    <div role="radiogroup" style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
      {options.map(([v, l]) => <label key={String(v)} className="row"><input type="radio" name={name} checked={value === v} onChange={() => onChange(v)} />{t(l)}</label>)}
    </div>
  );
}

// ---------------------------------------------------------------- unsaved changes
/**
 * Sections with a form (vacation reply, signatures, filters, snooze options, auto-archive) report unsaved changes
 * here, so Settings can ask before another section, Back or closing the page throws them away.
 */
const DirtyCtx = createContext<(key: string, dirty: boolean) => void>(() => undefined);
function useDirty(key: string, dirty: boolean) {
  const report = useContext(DirtyCtx);
  useEffect(() => { report(key, dirty); }, [report, key, dirty]);
  useEffect(() => () => report(key, false), [report, key]);
}
const askDiscard = () => askConfirm(t("You have unsaved changes in this section. Leave without saving them?"), { title: "Discard changes?", ok: "Discard changes", danger: true });

/**
 * Save / Discard for a form, kept in view at the bottom of the section while there is something to save.
 * `isNew`: a new item (signature, filter) that can be saved before anything is changed. `cancel`: the second
 * button closes the editor (Cancel), so it works with nothing changed; a Discard only does when there is something to discard.
 */
function SaveBar({ dirty, isNew = false, cancel = false, saving = false, canSave = true, onSave, onDiscard, saveLabel = "Save", discardLabel = "Discard", always = false }: {
  dirty: boolean; isNew?: boolean; cancel?: boolean; saving?: boolean; canSave?: boolean; onSave: () => void; onDiscard: () => void; saveLabel?: string; discardLabel?: string; always?: boolean;
}) {
  if (!dirty && !isNew && !always) return null;
  return (
    <div className={`save-bar${dirty ? " dirty" : ""}`} role="group" aria-label={t("Save changes")}>
      <span className={dirty ? undefined : "muted"} role="status">{dirty ? t("You have unsaved changes.") : isNew ? t("Not saved yet.") : t("No changes to save.")}</span>
      <span className="tb-spacer" />
      <button type="button" className="btn" disabled={saving || !(dirty || cancel)} onClick={onDiscard}>{t(discardLabel)}</button>
      <button type="button" className="btn btn-primary" disabled={saving || !(dirty || isNew) || !canSave} onClick={onSave}>{saving ? t("Saving…") : t(saveLabel)}</button>
    </div>
  );
}

export const SETTINGS_SECTIONS = SECTIONS.map(([k]) => k) as readonly string[];
export const isSettingsSection = (s: string | null | undefined): s is Section => !!s && SETTINGS_SECTIONS.includes(s);

/** Whether an open Settings page has unsaved changes (MailApp asks before closing the Settings tab). */
let settingsDirty: () => boolean = () => false;
export const settingsHaveUnsavedChanges = () => settingsDirty();
/** Moves the open Settings page to a section through its unsaved-changes question (set while Settings is mounted). */
let settingsGo: ((s: string) => Promise<boolean>) | null = null;
/**
 * Opens a section of the Settings page that is already open, asking first when the open section has unsaved
 * changes. Resolves true when it moved (or was there already), false when the person stayed; null when no
 * Settings page is open (the caller then picks the section itself).
 */
export const goToSettingsSection = (s: string): Promise<boolean> | null => (settingsGo ? settingsGo(s) : null);

export function Settings(p: Props) {
  // The open section can live with the parent (MailApp keeps it in the address: ?settings=filters).
  const [ownSection, setOwnSection] = useState<Section>("appearance");
  const section: Section = isSettingsSection(p.section) ? p.section : ownSection;
  const setSection = (s: Section) => { if (p.onSection) p.onSection(s); else setOwnSection(s); };
  const [find, setFind] = useState("");
  const [integrations, setIntegrations] = useState<{ apiTokens: boolean; webhooks: boolean; smime: boolean } | null>(null);
  // Settings areas the person's administrator locked or hid (Managed.tsx).
  const [managed, setManaged] = useState<Managed | null>(null);
  useEffect(() => { void api<{ integrations: { apiTokens: boolean; webhooks: boolean; smime: boolean }; managed?: Managed }>("me").then((r) => { setIntegrations(r.integrations); setManaged(r.managed ?? null); }, () => undefined); }, []);
  const managedMode = (k: Section) => k === "mailapps" ? (modeOf(managed, "mailApps") === "hidden" && modeOf(managed, "appPasswords") === "hidden" ? "hidden" : "open")
    : SECTION_AREA[k] ? modeOf(managed, SECTION_AREA[k]) : "open";
  const off = (k: Section) => (k === "api" && integrations && !integrations.apiTokens && !integrations.webhooks) || (k === "smime" && integrations && !integrations.smime) || managedMode(k) === "hidden";
  const shown = SECTIONS.filter(([k]) => !off(k)).filter(([k, l]) => !find.trim() || `${l} ${t(l)} ${KEYWORDS[k] ?? ""}`.toLowerCase().includes(find.trim().toLowerCase()));
  const toast = useToast();
  // Changes that take effect at once get a short "Saved" (one for a burst of changes, such as typing a number).
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
  const update = async (patch: Record<string, unknown>) => {
    try {
      p.onPrefs(await api<Preferences>("me/preferences", { method: "PATCH", body: patch }));
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => toast({ text: t("Saved"), ttl: 1800 }), 350);
    } catch (e) {
      toast({ text: errText(e), kind: "error" });
    }
  };

  // Unsaved changes in a form section: asked about before switching section, going Back or leaving the page.
  const dirtyKeys = useRef(new Set<string>());
  /** Bumped after unsaved changes are discarded from Back/Forward: remounts the section's forms. */
  const [formEpoch, setFormEpoch] = useState(0);
  const reportDirty = useCallback((key: string, dirty: boolean) => { if (dirty) dirtyKeys.current.add(key); else dirtyKeys.current.delete(key); }, []);
  const go = async (s: Section) => {
    if (s === section) return true;
    if (dirtyKeys.current.size && !(await askDiscard())) return false;
    dirtyKeys.current.clear();
    setSection(s);
    return true;
  };
  const goRef = useRef(go);
  useEffect(() => { goRef.current = go; });
  const sectionNow = useRef(section);
  sectionNow.current = section;
  const mailboxNow = useRef(p.mailboxId);
  mailboxNow.current = p.mailboxId;
  useEffect(() => {
    const off = registerUnsavedWork(() => dirtyKeys.current.size > 0, "mail");
    settingsDirty = () => dirtyKeys.current.size > 0;
    settingsGo = async (s) => (isSettingsSection(s) ? goRef.current(s) : false);
    // Through hasUnsavedWork(), so after "Leave anyway" (signing out, switching account) the browser doesn't ask again.
    const warn = (e: BeforeUnloadEvent) => { if (hasUnsavedWork() && dirtyKeys.current.size) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    // Back/Forward: this capture listener runs before the app's own (which would switch the section and lose the
    // changes), asks, and then either hands the move on or undoes it. Leaving Settings for the mail view loses
    // nothing (it stays open in its tab), so only a move to another section asks.
    let passThrough = false, swallowReturn = false;
    const onPop = (e: PopStateEvent) => {
      if (passThrough) { passThrough = false; return; }
      if (swallowReturn) { swallowReturn = false; e.stopImmediatePropagation(); return; }
      if (!dirtyKeys.current.size) return;
      const q = new URLSearchParams(window.location.search), target = q.get("settings"), mb = q.get("mb");
      if ((!target || target === sectionNow.current) && (!mb || mb === mailboxNow.current)) return;
      e.stopImmediatePropagation();
      const state = e.state as unknown;
      // Which way the browser moved, and how far (an entry without a position counts as one step back).
      const to = historyIndexOf(state), from = currentHistoryIndex();
      const delta = to !== from ? to - from : -1;
      void askDiscard().then((leave) => {
        // Discarded: the edited form starts again from what is saved (it may stay on screen, e.g. when the
        // move doesn't change the section), rather than keeping the edits with nothing marked unsaved.
        if (leave) { dirtyKeys.current.clear(); setFormEpoch((n) => n + 1); passThrough = true; window.dispatchEvent(new PopStateEvent("popstate", { state })); }
        else { swallowReturn = true; window.history.go(-delta); }
      });
    };
    window.addEventListener("popstate", onPop, { capture: true });
    return () => { off(); settingsDirty = () => false; settingsGo = null; window.removeEventListener("beforeunload", warn); window.removeEventListener("popstate", onPop, { capture: true }); };
  }, []);

  // The open section stays in view in the list (it scrolls sideways on small screens).
  const navRef = useRef<HTMLElement>(null);
  useEffect(() => { navRef.current?.querySelector(".navitem.active")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [section]);
  const pr = p.prefs;
  return (
    <DirtyCtx.Provider value={reportDirty}>
    <div className="settings">
      <aside aria-label={t("Settings sections")}>
        <div className="search settings-search">
          <Search size={15} strokeWidth={1.6} aria-hidden />
          <input type="search" placeholder={t("Find a setting")} aria-label={t("Find a setting")} value={find} onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && shown[0]) void go(shown[0][0]); if (e.key === "Escape") setFind(""); }} />
        </div>
        <nav className="settings-nav" ref={navRef} aria-label={t("Settings sections")}>
          {shown.map(([k, l]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} aria-current={section === k ? "page" : undefined} onClick={() => void go(k)}>{t(l)}</button>)}
          {shown.length === 0 && <div className="muted" style={{ padding: "4px 16px", fontSize: 12 }}>{t("No settings match “{query}”.", { query: find })}</div>}
        </nav>
      </aside>
      <section key={formEpoch}>
        {p.sharedMailbox && ["filters", "vacation", "antispam", "sendas", "forwarding", "external"].includes(section) && (
          <div className="banner" style={{ marginBottom: 12 }}>
            {section === "external" ? t("External accounts can only be connected to your own mailbox. Switch to My mailbox to manage them.")
              : `${t("These settings belong to the shared mailbox {name} ({address}) and apply for everyone who uses it.", { name: p.sharedMailbox.displayName, address: p.mailboxAddress })}${p.sharedMailbox.canChange ? "" : ` ${t("You can view them, but only members who can send from it can change them.")}`}`}
          </div>
        )}
        {section === "appearance" && (
          <>
            <h2>{t("Appearance & layout")}</h2>
            <Row label="Theme"><Radio value={pr.appearance.theme} options={[["system", "Use system setting"], ["light", "Light"], ["white", "White"], ["vintage", "Vintage"], ["dark", "Night"]]} onChange={(theme) => update({ appearance: { theme } })} /></Row>
            <Row label="Accent colour"><Radio value={pr.appearance.accent} options={[["blue", "Blue"], ["green", "Green"], ["yellow", "Yellow"], ["red", "Red"], ["grey", "Grey"]]} onChange={(accent) => update({ appearance: { accent } })} /></Row>
            <Row label="Message list density"><Radio value={pr.appearance.density} options={[["classic", "Classic"], ["compact", "Compact"], ["super_compact", "Super compact"]]} onChange={(density) => update({ appearance: { density } })} /></Row>
            <Row label="Reading pane"><Radio value={pr.appearance.readingPane} options={[["vertical", "Vertical preview"], ["horizontal", "Horizontal preview"], ["off", "Open in new tab"]]} onChange={(readingPane) => update({ appearance: { readingPane } })} /></Row>
            <Row label="Show messages with"><Radio value={pr.appearance.showSnippet ? "s" : "o"} options={[["s", "Subject and summary"], ["o", "Subject only"]]} onChange={(v) => update({ appearance: { showSnippet: v === "s" } })} /></Row>
            <Row label="Font size"><Radio value={pr.appearance.fontSize} options={[["small", "Small"], ["medium", "Medium"], ["large", "Large"]]} onChange={(fontSize) => update({ appearance: { fontSize } })} /></Row>
            <Row label="Keyboard shortcuts"><label className="row"><input type="checkbox" checked={pr.general.keyboardShortcuts} onChange={(e) => update({ general: { keyboardShortcuts: e.target.checked } })} /> {t("Enabled (press ? in the mail view for the list)")}</label></Row>
            <Row label="Desktop notifications"><label className="row"><input type="checkbox" checked={pr.general.desktopNotifications} onChange={async (e) => {
              if (e.target.checked && "Notification" in window && (await Notification.requestPermission()) !== "granted") return toast({ text: t("Notifications are blocked by the browser") });
              void update({ general: { desktopNotifications: e.target.checked } });
            }} /> {t("Notify me about new mail while this tab is open")}</label></Row>
          </>
        )}
        {section === "notifications" && <PushNotifications prefs={pr} update={update} Row={Row} />}
        {section === "region" && <LanguageRegion prefs={pr} update={update} Row={Row} />}
        {section === "reading" && (
          <>
            <h2>{t("Mail view options")}</h2>
            <Row label="Mark as read"><Radio value={pr.reading.markRead} options={[["on_open", "When I open the email"], ["after_delay", "After a delay"], ["on_change", "When I move to another email"], ["never", "Never automatically"]]} onChange={(markRead) => update({ reading: { markRead } })} /></Row>
            {pr.reading.markRead === "after_delay" && <Row label="Delay (seconds)" htmlFor="set-markread-delay"><input id="set-markread-delay" className="input" style={{ width: 80 }} type="number" min={1} max={10} value={pr.reading.markReadDelaySeconds} onChange={(e) => update({ reading: { markReadDelaySeconds: Number(e.target.value) } })} /></Row>}
            <Row label="Load external images"><Radio value={pr.reading.remoteImages} options={[["ask", "Ask me"], ["always", "Always"]]} onChange={(remoteImages) => update({ reading: { remoteImages } })} /></Row>
            <Row label="Conversation view"><label className="row"><input type="checkbox" checked={pr.conversation.enabled} onChange={(e) => update({ conversation: { enabled: e.target.checked } })} /> {t("Group emails into conversations")}</label></Row>
            <Row label="Conversation order"><Radio value={pr.conversation.latestOnTop ? "l" : "o"} options={[["l", "Latest on top"], ["o", "Oldest on top"]]} onChange={(v) => update({ conversation: { latestOnTop: v === "l" } })} /></Row>
            <Row label="Subject-based grouping"><label className="row"><input type="checkbox" checked={pr.conversation.subjectGrouping} onChange={(e) => update({ conversation: { subjectGrouping: e.target.checked } })} /> {t("Also group emails with the same subject (within 30 days)")}</label></Row>
            <Row label="Snooze presets"><SnoozePresets presets={pr.snoozePresets} onSave={(snoozePresets) => update({ snoozePresets })} /></Row>
          </>
        )}
        {section === "compose" && (
          <>
            <h2>{t("Compose")}</h2>
            <Row label="Default editor"><Radio value={pr.compose.editor} options={[["rich", "Rich text"], ["plain", "Plain text"]]} onChange={(editor) => update({ compose: { editor } })} /></Row>
            <Row label="Signature in replies"><Radio value={pr.compose.signaturePlacement} options={[["above_quote", "Above the quoted message"], ["below_quote", "At the end, below the quoted message"]]} onChange={(signaturePlacement) => update({ compose: { signaturePlacement } })} /></Row>
            <Row label="Undo send"><Radio value={pr.compose.undoSendSeconds} options={[[0, "Off"], [5, "5 s"], [10, "10 s"], [20, "20 s"], [30, "30 s"]]} onChange={(undoSendSeconds) => update({ compose: { undoSendSeconds } })} /></Row>
            <Row label="Default font" htmlFor="set-font"><select id="set-font" className="input" style={{ width: 200 }} value={pr.compose.fontFamily} onChange={(e) => update({ compose: { fontFamily: e.target.value } })}>{["Arial", "Verdana", "Georgia", "Times New Roman", "Courier New", "Tahoma"].map((f) => <option key={f}>{f}</option>)}</select></Row>
            <Row label="Default font size" htmlFor="set-font-size"><select id="set-font-size" className="input" style={{ width: 120 }} value={pr.compose.fontSize} onChange={(e) => update({ compose: { fontSize: e.target.value } })}>{["9pt", "10pt", "11pt", "12pt", "14pt"].map((f) => <option key={f}>{f}</option>)}</select></Row>
            <Row label="Bcc field"><label className="row"><input type="checkbox" checked={pr.compose.showCcBcc} onChange={(e) => update({ compose: { showCcBcc: e.target.checked } })} /> {t("Always show")}</label></Row>
            <SendWarningSettings prefs={pr} update={update} Row={Row} />
          </>
        )}
        {section === "snippets" && <SnippetSettings />}
        {managedMode(section) === "hidden" && <ManagedNote hidden />}
        {section === "signatures" && managedMode(section) !== "hidden" && <LockedArea locked={managedMode(section) === "locked"}><Signatures address={p.mailboxAddress} mailboxId={p.mailboxId} /></LockedArea>}
        {section === "folders" && <FolderSettings mailboxId={p.mailboxId} folders={p.folders} prefs={pr} update={update} canWrite={p.canWrite ?? true} mailbox={{ kind: p.mailboxKind ?? "personal", permission: p.mailboxPermission ?? "owner" }} onOpenFolder={p.onOpenFolder} onNotificationSettings={() => void go("notifications")} />}
        {section === "filters" && managedMode(section) !== "hidden" && <LockedArea locked={managedMode(section) === "locked"}><Filters mailboxId={p.mailboxId} folders={p.folders} tags={p.tags} /></LockedArea>}
        {section === "autoarchive" && <AutoArchive mailboxId={p.mailboxId} folders={p.folders} />}
        {section === "moderation" && <GroupModeration />}
        {section === "vacation" && managedMode(section) !== "hidden" && <LockedArea locked={managedMode(section) === "locked"}><Vacation mailboxId={p.mailboxId} /></LockedArea>}
        {section === "antispam" && <AntiSpam mailboxId={p.mailboxId} />}
        {section === "sendas" && <SendAs mailboxId={p.mailboxId} defaultName={p.mailboxName ?? ""} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "forwarding" && managedMode(section) !== "hidden" && <LockedArea locked={managedMode(section) === "locked"}><Forwarding mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} visible={p.visible ?? true} /></LockedArea>}
        {section === "delegation" && managedMode(section) !== "hidden" && <LockedArea locked={managedMode(section) === "locked"}><Delegation mailboxId={p.mailboxId} isOwnPersonal={(p.mailboxPermission ?? "owner") === "owner" && (p.mailboxKind ?? "user") === "user"} /></LockedArea>}
        {section === "external" && !p.sharedMailbox && <ExternalAccounts mailboxId={p.mailboxId} visible={p.visible ?? true} />}
        {section === "mailapps" && managedMode(section) !== "hidden" && <MailApps access={{ mailApps: modeOf(managed, "mailApps"), appPasswords: modeOf(managed, "appPasswords") }} />}
        {section === "api" && <ApiSettings />}
        {section === "smime" && <SmimeSettings />}
        {section === "pgp" && <PgpSettings address={p.mailboxAddress} />}
        {section === "merges" && <MailMerges mailboxId={p.mailboxId} visible={p.visible ?? true} />}
        {section === "largefiles" && <><h2>{t("Large files")}</h2><LargeFiles mailboxId={p.mailboxId} /></>}
        {section === "import" && <ImportMail mailboxId={p.mailboxId} folders={p.folders} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} visible={p.visible ?? true} />}
        {section === "import" && !p.sharedMailbox && <ImportFromAccount mailboxId={p.mailboxId} />}
        {section === "storage" && <StorageView mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} onShowFolder={p.onShowFolder} />}
        {section === "security" && <Security />}
      </section>
    </div>
    </DirtyCtx.Provider>
  );
}

// ---------------------------------------------------------------- signatures
type Sig = { id: string; name: string; html: string; defaultForNew: string[]; defaultForReply: string[] };
function Signatures({ address, mailboxId }: { address: string; mailboxId: string }) {
  const [list, setList] = useState<Sig[]>([]);
  const [edit, setEdit] = useState<Partial<Sig> | null>(null);
  // Every address this mailbox sends from: primary, aliases, alias-domain spellings, Send mail as.
  const [addresses, setAddresses] = useState<string[]>([address]);
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const load = () => api<Sig[]>("signatures").then(setList, (e) => toast({ text: t("Couldn't load signatures: {error}", { error: errText(e) }), kind: "error" }));
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // What the open signature looked like when opened, to tell whether there are unsaved changes.
  const snap = (s: Partial<Sig>) => JSON.stringify([s.name ?? "", s.html ?? "", s.defaultForNew ?? [], s.defaultForReply ?? []]);
  const [orig, setOrig] = useState("");
  const dirty = edit !== null && snap(edit) !== orig;
  useDirty("signatures", dirty);
  /** Opens a signature (or a new one) in the editor; switching away from unsaved changes asks first. */
  const open = async (s: Partial<Sig> | null) => {
    if (dirty && !(await askDiscard())) return;
    setEdit(s);
    setOrig(s ? snap(s) : "");
    setOpened((n) => n + 1);
  };
  // The editor opens below the list: bring it into view and put the cursor in the name.
  const formRef = useRef<HTMLDivElement>(null);
  /** Counts openings: the editor below is keyed by it, so every opening starts from that signature's own HTML. */
  const [opened, setOpened] = useState(0);
  const editKey = edit ? `${edit.id ?? "new"}-${opened}` : null;
  useEffect(() => {
    if (!editKey) return;
    formRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    formRef.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [editKey]);
  useEffect(() => {
    void api<{ mailboxes: { id: string; address: string; aliases?: string[]; domainAliasAddresses?: string[]; sendAs?: string[] }[] }>("me").then((r) => {
      const m = r.mailboxes.find((x) => x.id === mailboxId);
      if (m) setAddresses([...new Set([m.address, ...(m.aliases ?? []), ...(m.domainAliasAddresses ?? []), ...(m.sendAs ?? [])].map((a) => a.toLowerCase()))]);
    }).catch(() => undefined);
  }, [mailboxId]);
  const toggle = (list: string[] | undefined, a: string, on: boolean) => (on ? [...new Set([...(list ?? []), a])] : (list ?? []).filter((x) => x !== a));
  /** The person's details: signatures keep {{fields}}, shown here filled in for the mailbox's main address. */
  const [profile, setProfile] = useState<Awaited<ReturnType<typeof loadSignatureProfile>>>(null);
  useEffect(() => { void loadSignatureProfile().then(setProfile); }, []);
  /** The designer, with the person's own details for its preview, starting from the signature being edited. */
  const [designing, setDesigning] = useState<{ personal: Partial<Record<DesignField, string>>; current: string } | null>(null);
  const openDesigner = async () => {
    try {
      const [me, work] = await Promise.all([
        api<{ user: { displayName: string } }>("me"),
        api<WorkDetails & { company?: string | null }>("me/profile").catch(() => null),
      ]);
      // Only for the preview: the signature keeps {{email}} and the other fields, filled in for the From address of each message.
      setDesigning({ current: edit?.html ?? "", personal: {
        name: me.user.displayName, email: address, company: work?.company ?? "",
        job_title: work?.jobTitle ?? "", department: work?.department ?? "", mobile: work?.mobilePhone ?? "", phone: work?.officePhone ?? "",
      } });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const applyDesign = async (html: string) => {
    if (!edit) return;
    if ((edit.html ?? "").replace(/<[^>]*>|&nbsp;/g, "").trim() && !await askConfirm(t("Replace the current signature with this design?"), { title: t("Use this design"), ok: t("Replace") })) return;
    setEdit({ ...edit, html, name: edit.name || t("My signature") });
    setOpened((n) => n + 1); // a fresh editor with the design in it
    setDesigning(null);
  };
  async function save() {
    if (!edit || saving) return;
    const body = { name: edit.name ?? "", html: edit.html ?? "", defaultForNew: edit.defaultForNew ?? [], defaultForReply: edit.defaultForReply ?? [] };
    setSaving(true);
    try {
      await api(edit.id ? `signatures/${edit.id}` : "signatures", { method: edit.id ? "PUT" : "POST", body });
      setEdit(null);
      setOrig("");
      toast({ text: t("Signature saved") });
      await load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSaving(false); }
  }
  return (
    <>
      <h2>{t("Signatures")}</h2>
      <table className="table"><tbody>
        {list.map((s) => (
          <tr key={s.id}>
            {/* The signature as it shows in a message: on white paper, also in the dark theme. */}
            <td><strong>{s.name}</strong><div className="sig-list-preview" dangerouslySetInnerHTML={{ __html: fillPersonalSignature(s.html, profile, address) }} /></td>
            <td className="muted" style={{ fontSize: 11.5 }}>
              {addresses.filter((a) => s.defaultForNew.includes(a) || s.defaultForReply.includes(a)).map((a) => (
                <div key={a}>{s.defaultForNew.includes(a) && s.defaultForReply.includes(a) ? t("{address}: new mail and replies", { address: a })
                  : s.defaultForNew.includes(a) ? t("{address}: new mail", { address: a }) : t("{address}: replies", { address: a })}</div>
              ))}
            </td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn" aria-pressed={edit?.id === s.id} onClick={() => void open(s)}>{t("Edit")}</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (!await askConfirm(t("Delete the signature \"{name}\"?", { name: s.name }), { ok: "Delete", danger: true })) return; try { await api(`signatures/${s.id}`, { method: "DELETE" }); if (edit?.id === s.id) { setEdit(null); setOrig(""); } await load(); toast({ text: t("Signature deleted") }); } catch (e) { toast({ text: t("Couldn't delete the signature: {error}", { error: errText(e) }), kind: "error" }); } }}>{t("Delete")}</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">{t("No signatures yet.")}</td></tr>}
      </tbody></table>
      {edit ? (
        <div ref={formRef} style={{ display: "grid", gap: 8, marginTop: 12 }}>
          <h3 style={{ margin: "4px 0 0" }}>{edit.id ? t("Edit signature") : t("New signature")}</h3>
          <input className="input" placeholder={t("Signature name")} aria-label={t("Signature name")} value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <div className="row"><button type="button" className="btn" onClick={() => void openDesigner()}>{t("Design with a logo and colours…")}</button></div>
          {/* Keyed by the signature: opening another one starts a fresh editor with that signature's HTML. */}
          <div key={editKey ?? undefined} className="input editor sig-edit" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={t("Signature")} style={{ minHeight: 100 }}
            ref={(el) => { if (el && !el.dataset.init) { el.innerHTML = edit.html ?? ""; el.dataset.init = "1"; } }}
            onInput={(e) => setEdit({ ...edit, html: (e.target as HTMLDivElement).innerHTML })} />
          {/\{\{\s*[a-z_]+\s*\}\}/i.test(edit.html ?? "") && <span className="muted" style={{ fontSize: 11.5 }}>{t("Fields such as {field} are filled in with your details and the address you send from.", { field: "{{email}}" })}</span>}
          <div className="table-scroll">
          <table className="table" style={{ fontSize: 12.5 }}>
            <thead><tr><th>{t("Use automatically when sending from")}</th><th>{t("New mail")}</th><th>{t("Replies and forwards")}</th></tr></thead>
            <tbody>
              {addresses.map((a) => (
                <tr key={a}>
                  <td style={{ wordBreak: "break-all" }}>{a}</td>
                  <td><input type="checkbox" aria-label={t("New mail from {address}", { address: a })} checked={(edit.defaultForNew ?? []).includes(a)} onChange={(e) => setEdit({ ...edit, defaultForNew: toggle(edit.defaultForNew, a, e.target.checked) })} /></td>
                  <td><input type="checkbox" aria-label={t("Replies from {address}", { address: a })} checked={(edit.defaultForReply ?? []).includes(a)} onChange={(e) => setEdit({ ...edit, defaultForReply: toggle(edit.defaultForReply, a, e.target.checked) })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <span className="muted" style={{ fontSize: 11.5 }}>{t("An address has one default signature: choosing it here takes it off your other signatures.")}</span>
          <SaveBar always cancel dirty={dirty} isNew={!edit.id} saving={saving} canSave={Boolean((edit.name ?? "").trim())} onSave={() => void save()} onDiscard={() => { setEdit(null); setOrig(""); }} discardLabel="Cancel" />
        </div>
      ) : <button className="btn" style={{ marginTop: 12 }} onClick={() => void open({})}>{t("+ New signature")}</button>}
      <OrgSignature address={address} mailboxId={mailboxId} />
      {designing && <SignatureDesigner personal={designing.personal} current={designing.current} onApply={(html) => void applyDesign(html)} onClose={() => setDesigning(null)} />}
    </>
  );
}

const ORG_MODE_NOTE: Record<string, string> = {
  default: "Put in new messages for you. You can change or remove it in each message.",
  auto: "Added to every message when you send it.",
  locked: "Shown in every message and added when you send it. It can't be changed.",
};
/** The organization's signature for this address, and the work details it is filled in with. */
function OrgSignature({ address, mailboxId }: { address: string; mailboxId: string }) {
  const toast = useToast();
  const [sig, setSig] = useState<{ name: string; mode: string; html: string } | null>(null);
  const [details, setDetails] = useState<WorkDetails | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [saving, setSaving] = useState(false);
  const loadSig = useCallback(() => api<{ name: string; mode: string; html: string } | null>(`mailboxes/${mailboxId}/org-signature?from=${encodeURIComponent(address)}`).then(setSig, () => setSig(null)), [address, mailboxId]);
  useEffect(() => { void loadSig(); }, [loadSig]);
  useEffect(() => {
    void api<WorkDetails & { canEdit: boolean }>("me/profile").then((r) => {
      setDetails({ jobTitle: r.jobTitle ?? "", department: r.department ?? "", mobilePhone: r.mobilePhone ?? "", officePhone: r.officePhone ?? "" });
      setCanEdit(r.canEdit);
    }).catch(() => undefined);
  }, []);
  if (!sig && !details) return null;
  return (
    <section style={{ marginTop: 28 }}>
      {sig && <>
        <h3>{t("Organization signature")}</h3>
        <p className="muted">{t(ORG_MODE_NOTE[sig.mode] ?? "")}</p>
        <div className="sig-preview-mail" style={{ maxWidth: 620 }} dangerouslySetInnerHTML={{ __html: sig.html }} />
      </>}
      {details && <>
        <h3 style={{ marginTop: 20 }}>{t("Your work details")}</h3>
        <p className="muted">{t(canEdit ? "Used to fill in your organization's signature." : "Your administrator manages these details.")}</p>
        <form className="stack" style={{ maxWidth: 420 }} onSubmit={async (e) => {
          e.preventDefault();
          if (saving || !canEdit) return;
          setSaving(true);
          try { await api("me/profile", { method: "PATCH", body: details }); toast({ text: t("Work details saved") }); await loadSig(); }
          catch (err) { toast({ text: errText(err), kind: "error" }); }
          finally { setSaving(false); }
        }}>
          <WorkDetailsFields v={details} onChange={setDetails} disabled={!canEdit} />
          {canEdit && <div className="row"><button className="btn btn-primary" disabled={saving}>{saving ? t("Saving…") : t("Save")}</button></div>}
        </form>
      </>}
    </section>
  );
}

// ---------------------------------------------------------------- filters
type Cond = { field: string; op: string; value?: string | string[] };
type Act = { type: string; [k: string]: unknown };
type FilterRow = { id: string; name: string; direction: "incoming" | "outgoing"; match: "all" | "any" | "always" | "pattern"; pattern?: string | null; conditions: Cond[]; actions: Act[]; stopProcessing: boolean; enabled: boolean; matchCount: number; sieveScriptId?: string | null };

const FIELDS: [string, string][] = [["from", "From"], ["to", "To"], ["cc", "Cc"], ["to_cc", "To or Cc"], ["subject", "Subject"], ["content", "Content"], ["sender_domain", "Sender domain"], ["delivered_to", "Delivered to"], ["has_attachment", "Has attachment"], ["attachment_name", "Attachment name"], ["priority", "Priority"], ["received_at", "When it arrives"]];
const TEXT_OPS: [string, string][] = [["contains", "contains"], ["not_contains", "does not contain"], ["begins_with", "begins with"], ["ends_with", "ends with"], ["is", "is"], ["is_not", "is not"], ["is_empty", "is empty"]];
const opsFor = (field: string): [string, string][] =>
  field === "received_at" ? [["between", "is between"], ["not_between", "is not between"]]
  : field === "has_attachment" ? [["is_true", "is true"], ["is_false", "is false"]]
    : field === "priority" ? [["is", "is"], ["is_higher_than", "is higher than"], ["is_lower_than", "is lower than"]]
      : ["to", "cc", "to_cc"].includes(field) ? [...TEXT_OPS, ["only_me", "is only me"]] : TEXT_OPS;
const IN_ACTIONS: [string, string][] = [["move", "Move to folder"], ["tag", "Tag as"], ["flag", "Flag as"], ["mark_read", "Mark as read"], ["archive", "Archive"], ["snooze", "Snooze for (hours)"], ["forward", "Forward to"], ["auto_reply", "Send auto response"], ["delete", "Delete"], ["delete_after", "Delete after (days)"], ["spam", "Move to spam"], ["add_task", "Add a ToDo task"], ["add_note", "Save as a note"]];
const OUT_ACTIONS: [string, string][] = [["move", "Move to folder"], ["tag", "Tag as"], ["flag", "Flag as"], ["archive", "Archive"], ["auto_cc", "Auto Cc"], ["auto_bcc", "Auto Bcc"], ["ask_receipt", "Ask receipt"], ["set_priority", "Change priority"], ["add_signature", "Add signature"], ["add_template", "Add template text"]];

const ACTION_LABELS: Record<string, string> = Object.fromEntries([...IN_ACTIONS, ...OUT_ACTIONS]);
/** An action's name as the editor shows it ("Mark as read"), not its id ("mark_read"). */
const actionLabel = (type: string) => t(ACTION_LABELS[type] ?? type.replace(/_/g, " "));

function Filters({ mailboxId, folders, tags }: { mailboxId: string; folders: Folder[]; tags: Tag[] }) {
  const [rows, setRows] = useState<FilterRow[]>([]);
  const [dir, setDir] = useState<"incoming" | "outgoing">("incoming");
  const [edit, setEdit] = useState<Omit<FilterRow, "id" | "matchCount"> & { id?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runFor, setRunFor] = useState<{ id: string; name: string; folderId: string; busy: boolean } | null>(null);
  // For the outgoing actions "Add signature" / "Add template text".
  const [sigOptions, setSigOptions] = useState<{ id: string; name: string }[]>([]);
  const [tplOptions, setTplOptions] = useState<{ id: string; subject: string }[]>([]);
  // Keyed by which folders hold templates, not the folder list itself: that is new after every live update (unread counts).
  const tplFolders = [...templateFolderIds(folders)].sort().join(",");
  useEffect(() => {
    if (dir !== "outgoing") return;
    void api<{ id: string; name: string }[]>("signatures").then(setSigOptions).catch(() => undefined);
    const ids = tplFolders ? tplFolders.split(",") : [];
    void Promise.all(ids.map((fid) => api<{ items: { id: string; subject: string }[] }>(`mailboxes/${mailboxId}/messages?folderId=${fid}&conversation=false&limit=100`).then((r) => r.items)))
      .then((lists) => setTplOptions(lists.flat())).catch(() => undefined);
  }, [dir, mailboxId, tplFolders]);
  const toast = useToast();
  const attempt = useAttempt();
  const [saving, setSaving] = useState(false);
  const load = () => api<FilterRow[]>(`mailboxes/${mailboxId}/filters`).then(setRows, (e) => toast({ text: t("Couldn't load filters: {error}", { error: errText(e) }), kind: "error" }));
  async function runNow() {
    if (!runFor) return;
    setRunFor({ ...runFor, busy: true });
    try {
      const r = await api<{ checked: number; matched: number; skippedActions: string[]; limited: boolean }>(`mailboxes/${mailboxId}/filters/${runFor.id}/run`, { body: { folderId: runFor.folderId } });
      const skipped = r.skippedActions.length ? ` ${t("Skipped for existing mail: {actions}.", { actions: r.skippedActions.map(actionLabel).join(", ") })}` : "";
      toast({ text: `${t(r.limited ? "\"{name}\" matched {matched} of {checked} messages (newest only)." : "\"{name}\" matched {matched} of {checked} messages.", { name: runFor.name, matched: r.matched, checked: r.checked })}${skipped}` });
      setRunFor(null);
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : String(e), kind: "error" }); setRunFor((x) => (x ? { ...x, busy: false } : x)); }
  }
  // Unsaved changes in the open filter; opening another one (or leaving) asks first.
  const [orig, setOrig] = useState("");
  const dirty = edit !== null && JSON.stringify(edit) !== orig;
  useDirty("filters", dirty);
  // The form opens below a possibly long list: bring it into view and put the cursor in the name.
  const formRef = useRef<HTMLDivElement>(null);
  const open = async (f: typeof edit) => {
    if (dirty && !(await askDiscard())) return;
    setEdit(f);
    setOrig(f ? JSON.stringify(f) : "");
    setError(null);
    if (f) requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
      formRef.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    });
  };
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = rows.filter((r) => r.direction === dir);
  const custom = mailMoveTargets(folders);

  async function save() {
    if (!edit || saving) return;
    setError(null);
    const actions = edit.actions.map((a) => (a.type === "snooze" ? { type: "snooze", minutes: Math.round(Number(a.hours ?? 1) * 60) } : a.type === "delete_after" ? { type: "delete_after", days: Number(a.days ?? 30) } : a));
    const { id, ...body } = { ...edit, actions, conditions: edit.match === "always" ? [] : edit.conditions };
    setSaving(true);
    try {
      await api(`mailboxes/${mailboxId}/filters${id ? `/${id}` : ""}`, { method: id ? "PUT" : "POST", body });
      setEdit(null);
      setOrig("");
      toast({ text: t("Filter saved") });
      await load();
    } catch (e) { setError(e instanceof ApiError ? errText(e) : String(e)); }
    finally { setSaving(false); }
  }
  async function move(idx: number, delta: number) {
    const ids = list.map((r) => r.id);
    const j = idx + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j]!, ids[idx]!];
    await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/reorder`, { body: { ids } }); await load(); }, `${t("Couldn't reorder:")} `);
  }
  const setAct = (i: number, patch: Partial<Act>) => edit && setEdit({ ...edit, actions: edit.actions.map((a, k) => (k === i ? { ...a, ...patch } as Act : a)) });
  const setCond = (i: number, patch: Partial<Cond>) => edit && setEdit({ ...edit, conditions: edit.conditions.map((c, k) => (k === i ? { ...c, ...patch } : c)) });

  return (
    <>
      <h2>{t("Filters")}</h2>
      <div className="row" style={{ marginBottom: 10 }}>
        <Radio value={dir} options={[["incoming", "Incoming"], ["outgoing", "Outgoing"]]} onChange={setDir} />
        <button className="btn" style={{ marginLeft: "auto" }} onClick={() => void open({ name: "", direction: dir, match: "all", conditions: [{ field: "from", op: "contains", value: "" }], actions: [{ type: dir === "incoming" ? "move" : "tag" }], stopProcessing: false, enabled: true })}>{t("+ New filter")}</button>
      </div>
      <p className="muted">{t("Filters run from top to bottom. The first filter that moves, deletes, flags, forwards or marks a message wins; tags accumulate.")}</p>
      <div className="table-scroll">
      <table className="table"><tbody>
        {list.map((r, i) => (
          <tr key={r.id}>
            <td><input type="checkbox" checked={r.enabled} title={t("Enabled")} aria-label={t("Filter \"{name}\" turned on", { name: r.name })} onChange={(e) => { const enabled = e.target.checked; void attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "PUT", body: { ...r, enabled } }); await load(); }); }} /></td>
            <td><strong>{r.name}</strong>{r.sieveScriptId && <span className="tag-pill" style={{ marginLeft: 6 }} title={t("Made from the Sieve script your mail app manages; changing the script there replaces it")}>Sieve</span>}
              <div className="muted">{r.match === "always" ? t("All messages") : t(r.match === "any" ? "{n} condition(s), match any" : r.match === "pattern" ? "{n} condition(s), advanced pattern" : "{n} condition(s), match all", { n: r.conditions.length })} · {r.actions.map((a) => actionLabel(a.type)).join(", ")}{r.stopProcessing ? ` · ${t("then stop")}` : ""}</div></td>
            <td className="muted" style={{ whiteSpace: "nowrap" }}>{t(r.matchCount === 1 ? "{n} match" : "{n} matches", { n: r.matchCount })}
              {r.matchCount > 0 && <button className="btn btn-ghost" style={{ fontSize: 11.5, padding: "0 6px" }} title={t("Start counting again from zero")} onClick={async () => { if (await askConfirm(t("Reset the match count of \"{name}\" to 0?", { name: r.name }), { ok: "Reset", danger: true })) await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}/reset-count`, { method: "POST" }); await load(); }); }}>{t("Reset")}</button>}
            </td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn btn-ghost" onClick={() => void move(i, -1)} aria-label={t("Move up")}><ArrowUp size={16} /></button>
              <button className="btn btn-ghost" onClick={() => void move(i, 1)} aria-label={t("Move down")}><ArrowDown size={16} /></button>
              {r.direction === "incoming" && <button className="btn" title={t("Apply this filter to mail you already have")} onClick={() => setRunFor({ id: r.id, name: r.name, folderId: folders.find((f) => f.kind === "inbox")?.id ?? "", busy: false })}>{t("Run now")}</button>}{" "}
              <button className="btn" aria-pressed={edit?.id === r.id} onClick={() => void open({ ...r, actions: r.actions.map((a) => (a.type === "snooze" ? { ...a, hours: Number(a.minutes) / 60 } : a)) })}>{t("Edit")}</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete filter \"{name}\"?", { name: r.name }), { ok: "Delete", danger: true })) await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "DELETE" }); await load(); }, `${t("Couldn't delete the filter:")} `); }}>{t("Delete")}</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">{t(dir === "incoming" ? "No incoming filters." : "No outgoing filters.")}</td></tr>}
      </tbody></table>
      </div>
      {runFor && (
        <div className="post-card row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <label className="row" style={{ flexWrap: "wrap" }}>{t("Run \"{name}\" on", { name: runFor.name })}
            <select className="input" style={{ width: "auto" }} value={runFor.folderId} onChange={(e) => setRunFor({ ...runFor, folderId: e.target.value })}>
              {folders.filter((f) => !["drafts", "outbox", "trash"].includes(f.kind) && !templateFolderIds(folders).has(f.id)).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" disabled={runFor.busy || !runFor.folderId} onClick={() => void runNow()}>{runFor.busy ? t("Running…") : t("Run")}</button>
          <button className="btn btn-ghost" onClick={() => setRunFor(null)}>{t("Cancel")}</button>
          <span className="muted" style={{ fontSize: 11.5 }}>{t("Moves, tags, flags, read state, archive, Spam and delete apply. Forwarding, auto responses and snooze don't run on existing mail.")}</span>
        </div>
      )}

      {edit && (
        <div ref={formRef} className="filter-form" style={{ display: "grid", gap: 10, marginTop: 16, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
          <h3 style={{ margin: 0 }}>{edit.id ? t("Edit filter") : t("New filter")}</h3>
          <input className="input" placeholder={t("Filter name")} aria-label={t("Filter name")} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <Radio value={edit.match} options={[["all", "All conditions (AND)"], ["any", "Any condition (OR)"], ["pattern", "Advanced pattern"], ["always", "No conditions — all messages"]]} onChange={(match) => setEdit({ ...edit, match, pattern: match === "pattern" ? (edit.pattern || edit.conditions.map((_, k) => k + 1).join(" and ")) : edit.pattern })} />
          {edit.match === "pattern" && (
            <label className="muted">{t("Pattern (numbers are the conditions below; use and, or, not and brackets)")}
              <input className="input" placeholder="(1 or 2) and not 3" value={edit.pattern ?? ""} onChange={(e) => setEdit({ ...edit, pattern: e.target.value })} />
            </label>
          )}
          {edit.match !== "always" && edit.conditions.map((c, i) => (
            <div className="row filter-line" key={i} role="group" aria-label={t("Condition {n}", { n: i + 1 })}>
              {edit.match === "pattern" && <span className="tag-pill" title={t("Condition {n}", { n: i + 1 })} style={{ minWidth: 22, textAlign: "center" }}>{i + 1}</span>}
              <select className="input" aria-label={t("Field")} value={c.field} onChange={(e) => setCond(i, { field: e.target.value, op: opsFor(e.target.value)[0]![0], value: e.target.value === "received_at" ? ["18:00", "08:00"] : "" })}>{FIELDS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}</select>
              <select className="input" aria-label={t("Comparison")} value={c.op} onChange={(e) => setCond(i, { op: e.target.value })}>{opsFor(c.field).map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}</select>
              {c.field === "received_at" ? (() => {
                const [a = "", b = ""] = Array.isArray(c.value) ? c.value : [];
                const dates = a.includes("-");
                const type = dates ? "date" : "time";
                return (
                  <>
                    <select className="input" style={{ width: "auto" }} aria-label={t("Range kind")} value={dates ? "date" : "time"} onChange={(e) => setCond(i, { value: e.target.value === "date" ? [toInput(new Date(), false), toInput(new Date(Date.now() + 7 * 86400_000), false)] : ["18:00", "08:00"] })}>
                      <option value="time">{t("times of day")}</option><option value="date">{t("dates")}</option>
                    </select>
                    <input className="input" type={type} aria-label={t("From")} value={a} onChange={(e) => setCond(i, { value: [e.target.value, b] })} />
                    <span className="muted">{t("and")}</span>
                    <input className="input" type={type} aria-label={t("To")} value={b} onChange={(e) => setCond(i, { value: [a, e.target.value] })} />
                  </>
                );
              })() : !["is_empty", "only_me", "is_true", "is_false"].includes(c.op) && (c.field === "priority"
                ? <select className="input" aria-label={t("Value")} value={typeof c.value === "string" ? c.value : "normal"} onChange={(e) => setCond(i, { value: e.target.value })}><option value="high">{t("High")}</option><option value="normal">{t("Normal")}</option><option value="low">{t("Low")}</option></select>
                : <input className="input" aria-label={t("Value")} value={typeof c.value === "string" ? c.value : (c.value ?? []).join(", ")} onChange={(e) => setCond(i, { value: e.target.value })} />)}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, conditions: edit.conditions.filter((_, k) => k !== i) })} aria-label={t("Remove condition")}><X size={16} /></button>
            </div>
          ))}
          {edit.match !== "always" && <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, conditions: [...edit.conditions, { field: "subject", op: "contains", value: "" }] })}>{t("+ Condition")}</button>}
          <strong>{t("Then")}</strong>
          {edit.actions.map((a, i) => (
            <div className="row filter-line" key={i} role="group" aria-label={t("Action {n}", { n: i + 1 })}>
              <select className="input" aria-label={t("Action")} value={a.type} onChange={(e) => setAct(i, { type: e.target.value })}>{(edit.direction === "incoming" ? IN_ACTIONS : OUT_ACTIONS).map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}</select>
              {a.type === "move" && <select className="input" aria-label={t("Folder")} value={String(a.folderId ?? "")} onChange={(e) => setAct(i, { folderId: e.target.value })}><option value="">{t("Choose folder…")}</option>{custom.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>}
              {a.type === "tag" && <select className="input" aria-label={t("Tag")} value={String(a.tagId ?? "")} onChange={(e) => setAct(i, { tagId: e.target.value })}><option value="">{t("Choose tag…")}</option>{tags.map((tg) => <option key={tg.id} value={tg.id}>{tg.name}</option>)}</select>}
              {a.type === "flag" && <select className="input" aria-label={t("Flag")} value={String(a.flag ?? "")} onChange={(e) => setAct(i, { flag: e.target.value })}><option value="">{t("Choose flag…")}</option><option value="important">{t("Important")}</option><option value="info">{t("Info")}</option><option value="followup">{t("Follow-up")}</option></select>}
              {a.type === "add_task" && <>
                <input className="input" style={{ width: 110 }} type="number" min={0} max={365} placeholder={t("Due in days")} aria-label={t("Due in this many days (optional)")} title={t("Due in this many days (optional)")} value={a.dueInDays === undefined ? "" : String(a.dueInDays)} onChange={(e) => setAct(i, { dueInDays: e.target.value === "" ? undefined : Number(e.target.value) })} />
                <input className="input" style={{ width: 130 }} type="number" min={1} max={8760} placeholder={t("Remind in hours")} aria-label={t("Remind me after this many hours (optional)")} title={t("Remind me after this many hours (optional)")} value={a.remindInHours === undefined ? "" : String(a.remindInHours)} onChange={(e) => setAct(i, { remindInHours: e.target.value === "" ? undefined : Number(e.target.value) })} />
              </>}
              {a.type === "add_signature" && <select className="input" aria-label={t("Signature")} value={String(a.signatureId ?? "")} onChange={(e) => setAct(i, { signatureId: e.target.value })}><option value="">{t("Choose a signature…")}</option>{sigOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
              {a.type === "add_template" && <select className="input" aria-label={t("Template")} value={String(a.templateId ?? "")} onChange={(e) => setAct(i, { templateId: e.target.value })}><option value="">{t("Choose a template…")}</option>{tplOptions.map((tp) => <option key={tp.id} value={tp.id}>{tp.subject || t("(no subject)")}</option>)}</select>}
              {a.type === "set_priority" && <select className="input" aria-label={t("Priority")} value={String(a.priority ?? "")} onChange={(e) => setAct(i, { priority: e.target.value })}><option value="">{t("Choose…")}</option><option value="high">{t("High")}</option><option value="normal">{t("Normal")}</option><option value="low">{t("Low")}</option></select>}
              {a.type === "snooze" && <input className="input" type="number" min={1} aria-label={t("Hours")} value={String(a.hours ?? 1)} onChange={(e) => setAct(i, { hours: e.target.value })} />}
              {a.type === "delete_after" && <input className="input" type="number" min={1} aria-label={t("Days")} value={String(a.days ?? 30)} onChange={(e) => setAct(i, { days: e.target.value })} />}
              {a.type === "forward" && <input className="input" type="email" aria-label={t("Forward to")} placeholder="address@example.com" value={String(a.to ?? "")} onChange={(e) => setAct(i, { to: e.target.value })} />}
              {(a.type === "auto_cc" || a.type === "auto_bcc") && <input className="input" type="email" aria-label={t("Address")} value={String(a.address ?? "")} onChange={(e) => setAct(i, { address: e.target.value })} />}
              {a.type === "auto_reply" && <><input className="input" placeholder={t("Subject")} aria-label={t("Subject")} value={String(a.subject ?? "")} onChange={(e) => setAct(i, { subject: e.target.value })} /><input className="input" placeholder={t("Message")} aria-label={t("Message")} value={String(a.body ?? "")} onChange={(e) => setAct(i, { body: e.target.value })} /></>}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, actions: edit.actions.filter((_, k) => k !== i) })} aria-label={t("Remove action")}><X size={16} /></button>
            </div>
          ))}
          <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, actions: [...edit.actions, { type: "mark_read" }] })}>{t("+ Action")}</button>
          <label className="row"><input type="checkbox" checked={edit.stopProcessing} onChange={(e) => setEdit({ ...edit, stopProcessing: e.target.checked })} /> {t("Do not process other filters when this one matches")}</label>
          {error && <div className="error" role="alert">{error}</div>}
          <SaveBar always cancel dirty={dirty} isNew={!edit.id} saving={saving} canSave={Boolean(edit.name.trim())} onSave={() => void save()} onDiscard={() => { setEdit(null); setOrig(""); setError(null); }} saveLabel="Save filter" discardLabel="Cancel" />
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- vacation
type Vac = { enabled: boolean; startsAt: string | null; endsAt: string | null; subject: string; body: string; externalBody: string | null; replyToOrg: boolean; replyToExternal: boolean; externalScope: "all" | "contacts" | "non_contacts"; intervalDays: number; directOnly: boolean; activeDays: number[] | null; calendarLinked?: boolean };
const toLocal = (iso: string | null) => (iso ? toInput(iso) : ""); // shown and read in the chosen time zone
function Vacation({ mailboxId }: { mailboxId: string }) {
  const [v, setV] = useState<Vac | null>(null);
  /** "Every N days" as typed (null: one reply per sender). Kept as text so clearing the box doesn't switch the option. */
  const [every, setEvery] = useState<string | null>(null);
  /** What was last loaded or saved, for Discard and to tell whether there are unsaved changes. */
  const [saved, setSaved] = useState<{ v: Vac; every: string | null } | null>(null);
  const [tried, setTried] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const toast = useToast();
  const id = useId();
  const reset = (val: Vac) => {
    const e = val.intervalDays > 0 ? String(val.intervalDays) : null;
    setV(val); setEvery(e); setSaved({ v: val, every: e }); setTried(false);
  };
  useEffect(() => {
    setLoadErr(null);
    api<Vac | null>(`mailboxes/${mailboxId}/vacation`).then((r) => reset(r ?? { enabled: false, startsAt: null, endsAt: null, subject: "Out of office", body: "", externalBody: null, replyToOrg: true, replyToExternal: true, externalScope: "all", intervalDays: 0, directOnly: false, activeDays: null }), (e) => setLoadErr(errText(e)));
  }, [mailboxId, tick]);
  const dirty = Boolean(v && saved && JSON.stringify({ v, every }) !== JSON.stringify(saved));
  useDirty("vacation", dirty);
  if (loadErr && !v) return <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start" }}>{t("Couldn't load the vacation reply: {error}", { error: loadErr })}<button className="btn" onClick={() => setTick((n) => n + 1)}>{t("Try again")}</button></div>;
  if (!v) return <LoadingMail compact />;
  const n = Number(every);
  const everyBad = every !== null && !(/^\d+$/.test(every.trim()) && n >= 1 && n <= 30);
  const save = async () => {
    if (saving) return;
    setTried(true);
    if (everyBad) { document.getElementById(`${id}-every`)?.focus(); return; }
    const body = { ...v, intervalDays: every === null ? 0 : n };
    setSaving(true);
    try { await api(`mailboxes/${mailboxId}/vacation`, { method: "PUT", body }); reset(body); toast({ text: t("Vacation reply saved") }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSaving(false); }
  };
  return (
    <>
      <h2>{t("Vacation reply")}</h2>
      <Row label="Status"><label className="row"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> {t("Send automatic replies")}</label></Row>
      <Row label="From" htmlFor={`${id}-from`}><input id={`${id}-from`} className="input" type="datetime-local" value={toLocal(v.startsAt)} onChange={(e) => setV({ ...v, startsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="Until" htmlFor={`${id}-until`}><input id={`${id}-until`} className="input" type="datetime-local" value={toLocal(v.endsAt)} onChange={(e) => setV({ ...v, endsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="From my calendar"><label className="row"><input type="checkbox" checked={Boolean(v.calendarLinked)} onChange={(e) => setV({ ...v, calendarLinked: e.target.checked })} /> {t("Also reply during calendar events marked “Out of office”")}</label>
        <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>{t("Works even when automatic replies are off above: replies start when such an event starts and stop when it ends, with this message and these settings. In the event, choose “Out of office” next to the reminder.")}</div></Row>
      <Row label="Subject" htmlFor={`${id}-subject`}><input id={`${id}-subject`} className="input" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></Row>
      <Row label="Message" htmlFor={`${id}-body`}><textarea id={`${id}-body`} className="input" rows={6} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} /></Row>
      <Row label="Reply to">
        <label className="row"><input type="checkbox" checked={v.replyToOrg} onChange={(e) => setV({ ...v, replyToOrg: e.target.checked })} /> {t("People in my organization")}</label>
        <label className="row"><input type="checkbox" checked={v.replyToExternal} onChange={(e) => setV({ ...v, replyToExternal: e.target.checked })} /> {t("External senders")}</label>
        {v.replyToExternal && <Radio value={v.externalScope} options={[["all", "All external"], ["contacts", "Only my contacts"], ["non_contacts", "Not in my contacts"]]} onChange={(externalScope) => setV({ ...v, externalScope })} />}
      </Row>
      {v.replyToExternal && <Row label="Different message for external senders" htmlFor={`${id}-ext`}><textarea id={`${id}-ext`} className="input" rows={4} placeholder={t("Leave empty to use the same message")} value={v.externalBody ?? ""} onChange={(e) => setV({ ...v, externalBody: e.target.value || null })} /></Row>}
      <Row label="Reply interval"><Radio value={every === null ? 0 : 1} options={[[0, "One reply per sender for the whole period"], [1, "Every N days"]]} onChange={(x) => setEvery(x === 0 ? null : every ?? "1")} />
        {every !== null && <>
          <label className="row" style={{ marginTop: 6 }}>{t("Days between replies")}
            <input id={`${id}-every`} className="input" style={{ width: 80 }} type="number" min={1} max={30} value={every} aria-invalid={(tried && everyBad) || undefined}
              aria-describedby={tried && everyBad ? `${id}-every-err` : undefined} onChange={(e) => setEvery(e.target.value)} />
          </label>
          {tried && everyBad && <div className="error" id={`${id}-every-err`} style={{ fontSize: 12 }}>{t("Enter a number of days from 1 to 30.")}</div>}
        </>}</Row>
      <Row label="Reply on">
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, i) => {
            const days = v.activeDays ?? [0, 1, 2, 3, 4, 5, 6];
            const on = days.includes(i);
            return <label key={d} className="row muted" style={{ gap: 4 }}><input type="checkbox" checked={on} disabled={on && days.length === 1}
              onChange={() => { const next = on ? days.filter((x) => x !== i) : [...days, i].sort(); setV({ ...v, activeDays: next.length === 7 ? null : next }); }} />{t(d)}</label>;
          })}
          <span className="muted" style={{ fontSize: 11.5 }}>{t("In your time zone. Leave all ticked to reply every day.")}</span>
        </div>
      </Row>
      <Row label="Only direct mail"><label className="row"><input type="checkbox" checked={v.directOnly} onChange={(e) => setV({ ...v, directOnly: e.target.checked })} /> {t("Reply only when I am in the To field")}</label></Row>
      <SaveBar always dirty={dirty} saving={saving} onSave={() => void save()} onDiscard={() => saved && reset(saved.v)} />
    </>
  );
}

// ---------------------------------------------------------------- anti-spam
function AntiSpam({ mailboxId }: { mailboxId: string }) {
  const [rows, setRows] = useState<{ id: string; listType: string; value: string }[]>([]);
  const [value, setValue] = useState("");
  const [type, setType] = useState("block");
  const toast = useToast();
  const attempt = useAttempt();
  const [adding, setAdding] = useState(false);
  const load = () => api<typeof rows>(`mailboxes/${mailboxId}/sender-lists`).then(setRows, (e) => toast({ text: t("Couldn't load the lists: {error}", { error: errText(e) }), kind: "error" }));
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const labels: Record<string, string> = { allow: "Allowlist (never spam)", block: "Blocklist (to Spam)", trusted: "Trusted (skip all checks)", reject: "Rejected (bounce)" };
  return (
    <>
      <h2>{t("Anti-spam lists")}</h2>
      <form className="row" onSubmit={async (e) => {
        e.preventDefault();
        if (adding) return;
        setAdding(true);
        try { await api(`mailboxes/${mailboxId}/sender-lists`, { body: { listType: type, value } }); setValue(""); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
        finally { setAdding(false); }
      }}>
        <select className="input" style={{ width: 230 }} aria-label={t("List")} value={type} onChange={(e) => setType(e.target.value)}>{Object.entries(labels).map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>
        <input className="input" placeholder={t("name@example.com or @example.com")} aria-label={t("Address or domain")} value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn btn-primary" disabled={adding || !value.trim()}>{t("Add")}</button>
      </form>
      {Object.entries(labels).map(([k, l]) => (
        <div key={k} style={{ marginTop: 14 }}>
          <strong>{t(l)}</strong>
          {rows.filter((r) => r.listType === k).map((r) => (
            <div key={r.id} className="row" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--border)", padding: "4px 0" }}>
              {r.value}<button className="btn btn-ghost" onClick={() => void attempt(async () => { await api(`mailboxes/${mailboxId}/sender-lists/${r.id}`, { method: "DELETE" }); await load(); }, `${t("Couldn't remove {value}:", { value: r.value })} `)}>{t("Remove")}</button>
            </div>
          ))}
          {rows.every((r) => r.listType !== k) && <div className="muted">{t("Empty")}</div>}
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- security
function RecoveryEmail() {
  const toast = useToast();
  const [s, setS] = useState<{ email: string | null; verified: boolean } | null>(null);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const load = () => { void api<{ email: string | null; verified: boolean }>("me/recovery-email").then(setS, (e) => toast({ text: t("Couldn't load the recovery email: {error}", { error: errText(e) }), kind: "error" })); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : String(e), kind: "error" }); } finally { setBusy(false); }
  };
  if (!s) return null;
  return (
    <Row label="Recovery email">
      <div style={{ display: "grid", gap: 6, maxWidth: 380 }}>
        {!editing && (s.email ? (
          <>
            <div style={{ wordBreak: "break-all" }}>{s.email} <span className={`att-status ${s.verified ? "accepted" : "tentative"}`}>{s.verified ? t("Confirmed") : t("Waiting for confirmation")}</span></div>
            {!s.verified && <div className="muted" style={{ fontSize: 11.5 }}>{t("Open the link we emailed to this address. Until then it can't be used to reset your password.")}</div>}
            <div className="row" style={{ flexWrap: "wrap" }}>
              {!s.verified && <button className="btn" disabled={busy} onClick={() => void run(() => api("me/recovery-email/resend", { method: "POST" }), t("Sent a new link to {email}", { email: s.email ?? "" }))}>{t("Resend link")}</button>}
              <button className="btn" onClick={() => { setF({ email: "", password: "" }); setEditing(true); }}>{t("Change")}</button>
              <button className="btn" onClick={async () => { const password = await askPassword(t("Enter your current password to remove the recovery email."), { title: "Remove recovery email", ok: "Remove" }); if (password) void run(() => api("me/recovery-email", { method: "DELETE", body: { password } }), t("Recovery email removed")); }}>{t("Remove")}</button>
            </div>
          </>
        ) : (
          <>
            <div className="muted" style={{ fontSize: 11.5 }}>{t("Add a personal address outside this account. If you forget your password, we'll send a reset link there.")}</div>
            <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEditing(true)}>{t("Add recovery email")}</button>
          </>
        ))}
        {editing && (
          <form style={{ display: "grid", gap: 6 }} onSubmit={(e) => { e.preventDefault(); void run(async () => { await api("me/recovery-email", { method: "PUT", body: f }); setEditing(false); }, t("We sent a confirmation link to {email}", { email: f.email })); }}>
            <label className="muted" style={{ display: "grid", gap: 4, fontSize: 12 }}>{t("Recovery email")}<input className="input" type="email" required placeholder="name@personal-email.com" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoFocus /></label>
            <label className="muted" style={{ display: "grid", gap: 4, fontSize: 12 }}>{t("Current password")}<input className="input" type="password" required autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
            <div className="row"><button className="btn btn-primary" disabled={busy}>{t("Send confirmation link")}</button><button type="button" className="btn" onClick={() => setEditing(false)}>{t("Cancel")}</button></div>
          </form>
        )}
      </div>
    </Row>
  );
}

/** One of the organization's password rules (as the server words them), checked as the person types. */
function ruleMet(rule: string, pw: string): boolean | null {
  const min = /^At least (\d+) characters$/.exec(rule)?.[1];
  if (min) return pw.length >= Number(min);
  if (rule === "An uppercase letter") return /[A-Z]/.test(pw);
  if (rule === "A lowercase letter") return /[a-z]/.test(pw);
  if (rule === "A number") return /[0-9]/.test(pw);
  if (rule === "A symbol such as ! or #") return /[^A-Za-z0-9]/.test(pw);
  return null; // a rule this page doesn't know: the server checks it
}
const ruleText = (rule: string) => { const n = /^At least (\d+) characters$/.exec(rule)?.[1]; return n ? t("At least {n} characters", { n }) : t(rule); };

/** Settings → Security: change the password, with labels, the organization's rules, a confirmation and inline errors. */
function ChangePassword({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const id = useId();
  const [rules, setRules] = useState<string[]>([]);
  useEffect(() => { void api<{ passwordRules?: string[] }>("me").then((r) => setRules(r.passwordRules ?? []), () => undefined); }, []);
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const checks = rules.map((r) => ({ rule: r, ok: ruleMet(r, f.next) }));
  const mismatch = f.confirm !== "" && f.next !== f.confirm;
  const valid = f.current !== "" && f.next !== "" && f.next === f.confirm && checks.every((c) => c.ok !== false);
  return (
    <form style={{ display: "grid", gap: 8, maxWidth: 340 }} onSubmit={async (e) => {
      e.preventDefault();
      if (!valid || busy) return;
      setError(null); setBusy(true);
      try {
        await api("me/password", { body: { current: f.current, next: f.next } });
        setF({ current: "", next: "", confirm: "" });
        toast({ text: t("Password changed. Other devices were signed out.") });
        onChanged();
      } catch (err) { setError(errText(err)); } finally { setBusy(false); }
    }}>
      <label className="muted" style={{ display: "grid", gap: 4, fontSize: 12 }}>{t("Current password")}
        <input className="input" type="password" autoComplete="current-password" required value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>
      <label className="muted" style={{ display: "grid", gap: 4, fontSize: 12 }}>{t("New password")}
        <input className="input" type="password" autoComplete="new-password" required aria-describedby={rules.length ? `${id}-rules` : undefined} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
      {checks.length > 0 && (
        <ul id={`${id}-rules`} className="pw-rules" aria-label={t("Password rules")}>
          {checks.map((c) => <li key={c.rule} className={c.ok ? "ok" : undefined}>{c.ok ? <Check size={13} aria-hidden /> : <span className="pw-dot" aria-hidden />}{ruleText(c.rule)}{c.ok ? <span className="sr-only"> ({t("done")})</span> : null}</li>)}
        </ul>
      )}
      <PasswordStrength password={f.next} />
      <label className="muted" style={{ display: "grid", gap: 4, fontSize: 12 }}>{t("Confirm new password")}
        <input className="input" type="password" autoComplete="new-password" required aria-invalid={mismatch || undefined} aria-describedby={mismatch ? `${id}-mismatch` : undefined} value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></label>
      {mismatch && <div className="error" id={`${id}-mismatch`} style={{ fontSize: 12 }}>{t("The new passwords do not match")}</div>}
      {error && <div className="error" role="alert" style={{ fontSize: 12 }}>{error}</div>}
      <button className="btn btn-primary" style={{ justifySelf: "start" }} disabled={!valid || busy}>{busy ? t("Saving…") : t("Update password")}</button>
    </form>
  );
}

const SIGNIN_OK: Record<string, string> = {
  password_ok_mfa_pending: "Password accepted, two-factor requested", mfa_totp: "Two-factor: authenticator app", mfa_passkey: "Two-factor: passkey",
  mfa_recovery_code: "Two-factor: recovery code", sso: "Single sign-on", sso_mfa_pending: "Single sign-on, two-factor requested", password_reset: "Password reset",
};
const SIGNIN_FAIL: Record<string, string> = {
  bad_credentials: "wrong password", bad_totp: "wrong code", bad_passkey: "passkey not accepted", bad_recovery_code: "wrong or used recovery code",
  ip_blocked: "blocked network", sso_required: "single sign-on required", app_password_required: "mail app needs an app password",
};

function Security() {
  const toast = useToast();
  const [sessions, setSessions] = useState<{ current: string; sessions: { id: string; ip: string | null; userAgent: string | null; createdAt: string; lastSeenAt: string }[] } | null>(null);
  const [history, setHistory] = useState<{ id: string; success: boolean; reason: string | null; ip: string | null; createdAt: string }[]>([]);
  const load = () => { void api<typeof sessions>("me/sessions").then(setSessions, (e) => toast({ text: t("Couldn't load sessions: {error}", { error: errText(e) }), kind: "error" })); void api<typeof history>("me/login-history").then(setHistory, () => undefined); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  return (
    <>
      <h2>{t("Security & sessions")}</h2>
      <Row label="Change password"><ChangePassword onChanged={load} /></Row>
      <RecoveryEmail />
      <Row label="Two-factor authentication"><TwoFactorSettings /></Row>
      <div className="row" style={{ marginTop: 20, justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3 style={{ margin: 0 }}>{t("Where you're signed in")}</h3>
        {sessions && sessions.sessions.length > 1 && (
          <button className="btn" onClick={async () => { if (await askConfirm(t("Sign out of every other device and browser? This one stays signed in."), { ok: "Sign out", danger: true })) void run(() => api("me/sessions/sign-out-others", { method: "POST" }), t("Signed out everywhere else")); }}>{t("Sign out all other devices")}</button>
        )}
      </div>
      <div className="table-scroll">
      <table className="table"><tbody>
        {sessions?.sessions.map((s) => (
          <tr key={s.id}>
            <td title={s.userAgent ?? undefined}>{deviceName(s.userAgent)}<div className="muted">{t("{ip} · signed in {signedIn} · last active {lastActive}", { ip: s.ip ?? t("unknown IP"), signedIn: fmtDate(s.createdAt), lastActive: fmtDate(s.lastSeenAt) })}</div></td>
            <td>{s.id === sessions.current ? <span className="muted">{t("This device")}</span> : <button className="btn" onClick={() => void askConfirm(t("Sign out this device? It will need to sign in again."), { title: "Sign out device", ok: "Sign out", danger: true }).then((yes) => { if (yes) void run(() => api(`me/sessions/${s.id}`, { method: "DELETE" }), t("Session signed out")); })}>{t("Sign out")}</button>}</td>
          </tr>
        ))}
      </tbody></table>
      </div>
      <h3 style={{ marginTop: 20 }}>{t("Sign-in activity")}</h3>
      <div className="table-scroll">
      <table className="table"><tbody>
        {history.map((h) => <tr key={h.id}><td>{fmtDate(h.createdAt)}</td><td>{h.ip ?? "—"}</td><td className={h.success ? undefined : "error"}>{h.success ? t(SIGNIN_OK[h.reason ?? ""] ?? "Success") : t("Failed: {reason}", { reason: t(SIGNIN_FAIL[h.reason ?? ""] ?? h.reason ?? "unknown") })}</td></tr>)}
      </tbody></table>
      </div>
    </>
  );
}

const SNOOZE_UNITS = [["minutes", 1], ["hours", 60], ["days", 1440], ["weeks", 10080]] as const;
const DEFAULT_SNOOZE = [
  { label: "Later today (3 hours)", minutes: 180 }, { label: "Tomorrow", minutes: 1440 },
  { label: "In 3 days", minutes: 4320 }, { label: "Next week", minutes: 10080 },
];
/** Largest unit that divides the minutes exactly, so 1440 shows as "1 days" rather than "24 hours". */
function splitMinutes(minutes: number) {
  const [unit, size] = [...SNOOZE_UNITS].reverse().find(([, n]) => minutes % n === 0)!;
  return { amount: minutes / size, unit };
}

/** Edit the snooze menu: up to 7 named durations (the custom date option is always there too). */
function SnoozePresets({ presets, onSave }: { presets: { label: string; minutes: number }[]; onSave: (p: { label: string; minutes: number }[]) => Promise<void> }) {
  type Draft = { label: string; amount: number; unit: (typeof SNOOZE_UNITS)[number][0] };
  const toDraft = (list: { label: string; minutes: number }[]): Draft[] => list.map((p) => ({ label: p.label, ...splitMinutes(p.minutes) }));
  const [rows, setRows] = useState<Draft[]>(() => toDraft(presets));
  useEffect(() => { setRows(toDraft(presets)); }, [presets]);
  const minutesOf = (r: Draft) => Math.round(r.amount * SNOOZE_UNITS.find(([u]) => u === r.unit)![1]);
  const invalid = rows.some((r) => !r.label.trim() || !(r.amount > 0) || minutesOf(r) < 1 || minutesOf(r) > 525600);
  const changed = JSON.stringify(rows.map((r) => [r.label.trim(), minutesOf(r)])) !== JSON.stringify(presets.map((p) => [p.label, p.minutes]));
  const set = (i: number, patch: Partial<Draft>) => setRows((list) => list.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  useDirty("snooze", changed);
  const [saving, setSaving] = useState(false);
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {rows.map((r, i) => (
        <div key={i} className="row" style={{ flexWrap: "wrap" }}>
          <input className="input" style={{ width: 200, maxWidth: "100%" }} maxLength={40} aria-label={t("Name")} placeholder={t("Name, e.g. Tomorrow")} value={r.label} onChange={(e) => set(i, { label: e.target.value })} />
          <input className="input" style={{ width: 80 }} type="number" min={1} aria-label={t("Amount")} value={r.amount} onChange={(e) => set(i, { amount: Number(e.target.value) })} />
          <select className="input" style={{ width: "auto" }} aria-label={t("Unit")} value={r.unit} onChange={(e) => set(i, { unit: e.target.value as Draft["unit"] })}>
            {SNOOZE_UNITS.map(([u]) => <option key={u} value={u}>{t(u)}</option>)}
          </select>
          <button className="btn btn-ghost" onClick={() => setRows((list) => list.filter((_, j) => j !== i))} aria-label={t("Remove {name}", { name: r.label || t("option") })}>{t("Remove")}</button>
        </div>
      ))}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button className="btn" disabled={rows.length >= 7} onClick={() => setRows((list) => [...list, { label: "", amount: 1, unit: "hours" }])}>{t("Add option")}</button>
        <button className="btn btn-primary" disabled={!changed || invalid || saving} onClick={async () => { setSaving(true); try { await onSave(rows.map((r) => ({ label: r.label.trim(), minutes: minutesOf(r) }))); } finally { setSaving(false); } }}>{saving ? t("Saving…") : t("Save")}</button>
        {changed && <button className="btn" disabled={saving} onClick={() => setRows(toDraft(presets))}>{t("Discard")}</button>}
        <button className="btn btn-ghost" onClick={() => setRows(toDraft(DEFAULT_SNOOZE))}>{t("Reset to defaults")}</button>
        <span className={invalid ? "error" : "muted"} style={{ fontSize: 11.5 }}>{invalid ? t("Every option needs a name and a time up to a year.") : changed ? t("You have unsaved changes.") : t("Up to 7 options. \"Custom date & time\" is always offered as well.")}</span>
      </div>
    </div>
  );
}

type ArchiveRule = { id: string; folderId: string; folderName: string; olderThanDays: number; skipUnread: boolean; skipFlagged: boolean; lastRunAt: string | null };
/** Settings → Auto-archive: archive old mail per folder (it stays in the Archived view). */
function AutoArchive({ mailboxId, folders }: { mailboxId: string; folders: Folder[] }) {
  const toast = useToast();
  const [rules, setRules] = useState<ArchiveRule[]>([]);
  const usable = folders.filter((f) => !["drafts", "outbox", "trash", "spam", "snoozed"].includes(f.kind) && !templateFolderIds(folders).has(f.id));
  const [draft, setDraft] = useState({ folderId: "", olderThanDays: 90, skipUnread: true, skipFlagged: true });
  // The rule form as last opened or saved: changes since then are unsaved.
  const [base, setBase] = useState(() => JSON.stringify(draft));
  const dirty = JSON.stringify(draft) !== base;
  useDirty("autoarchive", dirty);
  const edit = async (next: typeof draft) => {
    if (dirty && !(await askDiscard())) return;
    setDraft(next); setBase(JSON.stringify(next));
  };
  const [saving, setSaving] = useState(false);
  const attempt = useAttempt();
  const load = () => api<ArchiveRule[]>(`mailboxes/${mailboxId}/auto-archive`).then(setRules, (e) => toast({ text: t("Couldn't load auto-archive rules: {error}", { error: errText(e) }), kind: "error" }));
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (body: typeof draft) => {
    setSaving(true);
    try {
      const r = await api<{ archived: number }>(`mailboxes/${mailboxId}/auto-archive`, { method: "PUT", body });
      toast({ text: r.archived ? t(r.archived === 1 ? "Saved. 1 message was archived now." : "Saved. {n} messages were archived now.", { n: r.archived }) : t("Saved") });
      setDraft(body); setBase(JSON.stringify(body));
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : String(e), kind: "error" }); }
    finally { setSaving(false); }
  };
  const folderId = draft.folderId || usable.find((f) => f.kind === "inbox")?.id || "";
  return (
    <>
      <h2>{t("Auto-archive")}</h2>
      <p className="muted">{t("Archive mail older than a number of days, per folder. Archived mail leaves the folder but stays in the Archived view and in search; nothing is deleted. Rules run every hour.")}</p>
      <table className="table"><tbody>
        {rules.map((r) => (
          <tr key={r.id}>
            <td><strong>{r.folderName}</strong><div className="muted">{t(r.olderThanDays === 1 ? "Older than {n} day" : "Older than {n} days", { n: r.olderThanDays })}{r.skipUnread ? ` · ${t("keeps unread")}` : ""}{r.skipFlagged ? ` · ${t("keeps flagged")}` : ""}</div></td>
            <td className="muted">{r.lastRunAt ? t("Last run {date}", { date: fmtDate(r.lastRunAt) }) : t("Not run yet")}</td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn" onClick={() => void edit({ folderId: r.folderId, olderThanDays: r.olderThanDays, skipUnread: r.skipUnread, skipFlagged: r.skipFlagged })}>{t("Edit")}</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Stop auto-archiving {folder}?", { folder: r.folderName }), { ok: "Remove", danger: true })) await attempt(async () => { await api(`mailboxes/${mailboxId}/auto-archive/${r.id}`, { method: "DELETE" }); await load(); }); }}>{t("Remove")}</button>
            </td>
          </tr>
        ))}
        {!rules.length && <tr><td className="muted">{t("No auto-archive rules yet.")}</td></tr>}
      </tbody></table>
      <div className="post-card row" style={{ marginTop: 12, flexWrap: "wrap" }}>
        {/* One translatable sentence; the folder and day inputs sit where its {folder} and {days} placeholders are. */}
        {t("Archive mail in {folder} older than {days} days", { folder: "{folder}", days: "{days}" }).split(/(\{folder\}|\{days\})/).map((part, i) => part === "{folder}" ? (
          <select key={i} className="input" style={{ width: "auto", maxWidth: "100%" }} aria-label={t("Folder")} value={folderId} onChange={(e) => setDraft({ ...draft, folderId: e.target.value })}>
            {usable.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        ) : part === "{days}" ? (
          <input key={i} className="input" style={{ width: 90 }} type="number" min={1} max={3650} aria-label={t("Days")} value={draft.olderThanDays} onChange={(e) => setDraft({ ...draft, olderThanDays: Number(e.target.value) })} />
        ) : part.trim() ? <span key={i}>{part.trim()}</span> : null)}
        <label className="row muted"><input type="checkbox" checked={draft.skipUnread} onChange={(e) => setDraft({ ...draft, skipUnread: e.target.checked })} /> {t("Keep unread mail")}</label>
        <label className="row muted"><input type="checkbox" checked={draft.skipFlagged} onChange={(e) => setDraft({ ...draft, skipFlagged: e.target.checked })} /> {t("Keep flagged mail")}</label>
        <button className="btn btn-primary" disabled={saving || !folderId || !(draft.olderThanDays >= 1)} onClick={() => void save({ ...draft, folderId })}>{saving ? t("Saving…") : rules.some((r) => r.folderId === folderId) ? t("Update rule") : t("Add rule")}</button>
        {dirty && <button className="btn" disabled={saving} onClick={() => setDraft(JSON.parse(base) as typeof draft)}>{t("Discard")}</button>}
        {dirty && <span className="muted" style={{ fontSize: 11.5 }} role="status">{t("You have unsaved changes.")}</span>}
      </div>
    </>
  );
}

/** Messages waiting for approval in groups I moderate. */
function GroupModeration() {
  const toast = useToast();
  const [rows, setRows] = useState<{ id: string; groupName: string; groupAddress: string; from: string | null; subject: string; snippet: string; createdAt: string }[] | null>(null);
  const load = () => api<NonNullable<typeof rows>>("groups/held").then(setRows, () => setRows([]));
  useEffect(() => { void load(); }, []);
  const decide = async (id: string, decision: "approved" | "rejected") => {
    try { await api(`groups/held/${id}`, { body: { decision } }); toast({ text: decision === "approved" ? t("Approved and delivered") : t("Rejected") }); await load(); }
    catch (e) { toast({ text: e instanceof ApiError ? errText(e) : String(e), kind: "error" }); }
  };
  return (
    <>
      <h2>{t("Group moderation")}</h2>
      <p className="muted">{t("Mail to moderated groups you moderate waits here until you approve it.")}</p>
      {!rows ? <LoadingMail compact /> : rows.length === 0 ? <div className="muted">{t("Nothing is waiting.")}</div> : (
        <table className="table"><tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><strong>{r.subject || t("(no subject)")}</strong><div className="muted" style={{ fontSize: 11.5 }}>{r.from} → {r.groupName} ({r.groupAddress}) · {fmtDate(r.createdAt)}</div><div className="muted" style={{ fontSize: 11.5 }}>{r.snippet}</div></td>
              <td style={{ whiteSpace: "nowrap" }}><button className="btn btn-primary" onClick={() => void decide(r.id, "approved")}>{t("Approve")}</button>{" "}<button className="btn" onClick={() => void decide(r.id, "rejected")}>{t("Reject")}</button></td>
            </tr>
          ))}
        </tbody></table>
      )}
    </>
  );
}
