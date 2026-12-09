"use client";
import { useCallback, useEffect, useId, useState } from "react";
import { deviceName, TwoFactorSettings } from "./TwoFactor";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import { api, ApiError } from "../api";
import type { Folder, Preferences, Tag } from "./types";
import { useToast, LoadingMail } from "./ui";
import { ExternalAccounts } from "./ExternalAccounts";
import { Forwarding } from "./Forwarding";
import { SendAs } from "./SendAs";
import { LanguageRegion } from "./Region";
import { StorageView } from "./Storage";
import { ImportMail } from "./ImportMail";
import { LargeFiles } from "./LargeFiles";
import { MailApps } from "./MailApps";
import { PushNotifications } from "./PushNotifications";
import { ApiSettings } from "./ApiSettings";
import { SmimeSettings } from "./SmimeSettings";
import { PgpSettings } from "./PgpSettings";
import { MailMerges } from "./MailMerge";
import { fmt as fmtDate, fromInput, toInput } from "../time";
import { mailMoveTargets, templateFolderIds } from "./folders";
import { PasswordStrength } from "../PasswordStrength";
import { askConfirm, askPassword, errText } from "../apps/dialogs";
import { t } from "../i18n";
import { WorkDetailsFields, type WorkDetails } from "../admin/Signatures";

/** Extra words the settings search matches, so "password" finds Security. */
const KEYWORDS: Partial<Record<string, string>> = {
  appearance: "theme dark night colour color density reading pane font size keyboard shortcuts notifications",
  notifications: "push phone mobile alerts devices install app",
  region: "time zone language locale date format week",
  reading: "mark as read images conversation thread snooze",
  compose: "editor undo send font cc bcc signature placement",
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
  import: "mbox eml upload",
  largefiles: "attachments links",
  security: "password two-factor 2fa passkey sessions recovery email sign out devices login history",
};

type Section = "appearance" | "notifications" | "region" | "reading" | "compose" | "signatures" | "filters" | "autoarchive" | "moderation" | "vacation" | "antispam" | "sendas" | "forwarding" | "external" | "mailapps" | "api" | "smime" | "pgp" | "merges" | "storage" | "import" | "largefiles" | "security";
const SECTIONS: [Section, string][] = [
  ["appearance", "Appearance & layout"], ["notifications", "Notifications"], ["region", "Language & region"], ["reading", "Mail view options"], ["compose", "Compose"], ["signatures", "Signatures"],
  ["filters", "Filters"], ["autoarchive", "Auto-archive"], ["moderation", "Group moderation"], ["vacation", "Vacation reply"], ["antispam", "Anti-spam lists"], ["sendas", "Send mail as"], ["forwarding", "Forwarding"], ["external", "External accounts"], ["mailapps", "Mail apps and sync"], ["api", "API & webhooks"], ["smime", "S/MIME"], ["pgp", "OpenPGP"], ["merges", "Mail merges"], ["storage", "Storage"], ["import", "Import mail"], ["largefiles", "Large files"], ["security", "Security & sessions"],
];

interface Props {
  mailboxId: string;
  mailboxAddress: string;
  mailboxName?: string;
  /** Set when the open mailbox is a shared one: its mailbox-level settings affect every member. */
  sharedMailbox?: { displayName: string; canChange: boolean };
  prefs: Preferences;
  folders: Folder[];
  tags: Tag[];
  onPrefs: (p: Preferences) => void;
  /** Open a folder in the mail view, largest messages first. */
  onShowFolder?: (folderId: string) => void;
  /** The open section, when the parent keeps it (otherwise Settings keeps it itself). */
  section?: string | null;
  onSection?: (section: string) => void;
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

export const SETTINGS_SECTIONS = SECTIONS.map(([k]) => k) as readonly string[];
export const isSettingsSection = (s: string | null | undefined): s is Section => !!s && SETTINGS_SECTIONS.includes(s);

export function Settings(p: Props) {
  // The open section can live with the parent (MailApp keeps it in the address: ?settings=filters).
  const [ownSection, setOwnSection] = useState<Section>("appearance");
  const section: Section = isSettingsSection(p.section) ? p.section : ownSection;
  const setSection = (s: Section) => { if (p.onSection) p.onSection(s); else setOwnSection(s); };
  const [find, setFind] = useState("");
  const [integrations, setIntegrations] = useState<{ apiTokens: boolean; webhooks: boolean; smime: boolean } | null>(null);
  useEffect(() => { void api<{ integrations: { apiTokens: boolean; webhooks: boolean; smime: boolean } }>("me").then((r) => setIntegrations(r.integrations), () => undefined); }, []);
  const off = (k: Section) => (k === "api" && integrations && !integrations.apiTokens && !integrations.webhooks) || (k === "smime" && integrations && !integrations.smime);
  const shown = SECTIONS.filter(([k]) => !off(k)).filter(([k, l]) => !find.trim() || `${l} ${t(l)} ${KEYWORDS[k] ?? ""}`.toLowerCase().includes(find.trim().toLowerCase()));
  const toast = useToast();
  const update = async (patch: Record<string, unknown>) => {
    try {
      p.onPrefs(await api<Preferences>("me/preferences", { method: "PATCH", body: patch }));
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  const pr = p.prefs;
  return (
    <div className="settings">
      <aside aria-label={t("Settings sections")}>
        <div className="search" style={{ margin: "0 10px 8px" }}>
          <Search size={15} strokeWidth={1.6} aria-hidden />
          <input type="search" placeholder={t("Find a setting")} aria-label={t("Find a setting")} value={find} onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && shown[0]) setSection(shown[0][0]); if (e.key === "Escape") setFind(""); }} />
        </div>
        {shown.map(([k, l]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} aria-current={section === k ? "page" : undefined} onClick={() => setSection(k)}>{t(l)}</button>)}
        {shown.length === 0 && <div className="muted" style={{ padding: "4px 16px", fontSize: 12 }}>{t("No settings match “{query}”.", { query: find })}</div>}
      </aside>
      <section>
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
            <Row label="Cc / Bcc fields"><label className="row"><input type="checkbox" checked={pr.compose.showCcBcc} onChange={(e) => update({ compose: { showCcBcc: e.target.checked } })} /> {t("Always show")}</label></Row>
          </>
        )}
        {section === "signatures" && <Signatures address={p.mailboxAddress} mailboxId={p.mailboxId} />}
        {section === "filters" && <Filters mailboxId={p.mailboxId} folders={p.folders} tags={p.tags} />}
        {section === "autoarchive" && <AutoArchive mailboxId={p.mailboxId} folders={p.folders} />}
        {section === "moderation" && <GroupModeration />}
        {section === "vacation" && <Vacation mailboxId={p.mailboxId} />}
        {section === "antispam" && <AntiSpam mailboxId={p.mailboxId} />}
        {section === "sendas" && <SendAs mailboxId={p.mailboxId} defaultName={p.mailboxName ?? ""} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "forwarding" && <Forwarding mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "external" && !p.sharedMailbox && <ExternalAccounts mailboxId={p.mailboxId} />}
        {section === "mailapps" && <MailApps />}
        {section === "api" && <ApiSettings />}
        {section === "smime" && <SmimeSettings />}
        {section === "pgp" && <PgpSettings address={p.mailboxAddress} />}
        {section === "merges" && <MailMerges mailboxId={p.mailboxId} />}
        {section === "largefiles" && <LargeFiles mailboxId={p.mailboxId} />}
        {section === "import" && <ImportMail mailboxId={p.mailboxId} folders={p.folders} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "storage" && <StorageView mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} onShowFolder={p.onShowFolder} />}
        {section === "security" && <Security />}
      </section>
    </div>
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
  const load = () => api<Sig[]>("signatures").then(setList, (e) => toast({ text: `Couldn't load signatures: ${errText(e)}`, kind: "error" }));
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    void api<{ mailboxes: { id: string; address: string; aliases?: string[]; domainAliasAddresses?: string[]; sendAs?: string[] }[] }>("me").then((r) => {
      const m = r.mailboxes.find((x) => x.id === mailboxId);
      if (m) setAddresses([...new Set([m.address, ...(m.aliases ?? []), ...(m.domainAliasAddresses ?? []), ...(m.sendAs ?? [])].map((a) => a.toLowerCase()))]);
    }).catch(() => undefined);
  }, [mailboxId]);
  const toggle = (list: string[] | undefined, a: string, on: boolean) => (on ? [...new Set([...(list ?? []), a])] : (list ?? []).filter((x) => x !== a));
  async function save() {
    if (!edit || saving) return;
    const body = { name: edit.name ?? "", html: edit.html ?? "", defaultForNew: edit.defaultForNew ?? [], defaultForReply: edit.defaultForReply ?? [] };
    setSaving(true);
    try {
      await api(edit.id ? `signatures/${edit.id}` : "signatures", { method: edit.id ? "PUT" : "POST", body });
      setEdit(null);
      await load();
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
    finally { setSaving(false); }
  }
  return (
    <>
      <h2>{t("Signatures")}</h2>
      <table className="table"><tbody>
        {list.map((s) => (
          <tr key={s.id}>
            <td><strong>{s.name}</strong><div className="muted" dangerouslySetInnerHTML={{ __html: s.html }} /></td>
            <td className="muted" style={{ fontSize: 11.5 }}>
              {addresses.filter((a) => s.defaultForNew.includes(a) || s.defaultForReply.includes(a)).map((a) => (
                <div key={a}>{a}: {[s.defaultForNew.includes(a) && "new mail", s.defaultForReply.includes(a) && "replies"].filter(Boolean).join(" and ")}</div>
              ))}
            </td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn" onClick={() => setEdit(s)}>Edit</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (!await askConfirm(`Delete the signature "${s.name}"?`)) return; try { await api(`signatures/${s.id}`, { method: "DELETE" }); await load(); toast({ text: "Signature deleted" }); } catch (e) { toast({ text: `Couldn't delete the signature: ${errText(e)}`, kind: "error" }); } }}>Delete</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">No signatures yet.</td></tr>}
      </tbody></table>
      {edit ? (
        <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
          <input className="input" placeholder="Signature name" aria-label="Signature name" value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <div className="input editor" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label="Signature" style={{ minHeight: 100 }}
            ref={(el) => { if (el && !el.dataset.init) { el.innerHTML = edit.html ?? ""; el.dataset.init = "1"; } }}
            onInput={(e) => setEdit({ ...edit, html: (e.target as HTMLDivElement).innerHTML })} />
          <table className="table" style={{ fontSize: 12.5 }}>
            <thead><tr><th>Use automatically when sending from</th><th>New mail</th><th>Replies and forwards</th></tr></thead>
            <tbody>
              {addresses.map((a) => (
                <tr key={a}>
                  <td>{a}</td>
                  <td><input type="checkbox" aria-label={`New mail from ${a}`} checked={(edit.defaultForNew ?? []).includes(a)} onChange={(e) => setEdit({ ...edit, defaultForNew: toggle(edit.defaultForNew, a, e.target.checked) })} /></td>
                  <td><input type="checkbox" aria-label={`Replies from ${a}`} checked={(edit.defaultForReply ?? []).includes(a)} onChange={(e) => setEdit({ ...edit, defaultForReply: toggle(edit.defaultForReply, a, e.target.checked) })} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <span className="muted" style={{ fontSize: 11.5 }}>An address has one default signature: choosing it here takes it off your other signatures.</span>
          <div className="row"><button className="btn btn-primary" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
        </div>
      ) : <button className="btn" style={{ marginTop: 12 }} onClick={() => setEdit({})}>+ New signature</button>}
      <OrgSignature address={address} mailboxId={mailboxId} />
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

function Filters({ mailboxId, folders, tags }: { mailboxId: string; folders: Folder[]; tags: Tag[] }) {
  const [rows, setRows] = useState<FilterRow[]>([]);
  const [dir, setDir] = useState<"incoming" | "outgoing">("incoming");
  const [edit, setEdit] = useState<Omit<FilterRow, "id" | "matchCount"> & { id?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [runFor, setRunFor] = useState<{ id: string; name: string; folderId: string; busy: boolean } | null>(null);
  // For the outgoing actions "Add signature" / "Add template text".
  const [sigOptions, setSigOptions] = useState<{ id: string; name: string }[]>([]);
  const [tplOptions, setTplOptions] = useState<{ id: string; subject: string }[]>([]);
  useEffect(() => {
    if (dir !== "outgoing") return;
    void api<{ id: string; name: string }[]>("signatures").then(setSigOptions).catch(() => undefined);
    const ids = [...templateFolderIds(folders)];
    void Promise.all(ids.map((fid) => api<{ items: { id: string; subject: string }[] }>(`mailboxes/${mailboxId}/messages?folderId=${fid}&conversation=false&limit=100`).then((r) => r.items)))
      .then((lists) => setTplOptions(lists.flat())).catch(() => undefined);
  }, [dir, mailboxId, folders]);
  const toast = useToast();
  const attempt = useAttempt();
  const [saving, setSaving] = useState(false);
  const load = () => api<FilterRow[]>(`mailboxes/${mailboxId}/filters`).then(setRows, (e) => toast({ text: `Couldn't load filters: ${errText(e)}`, kind: "error" }));
  async function runNow() {
    if (!runFor) return;
    setRunFor({ ...runFor, busy: true });
    try {
      const r = await api<{ checked: number; matched: number; skippedActions: string[]; limited: boolean }>(`mailboxes/${mailboxId}/filters/${runFor.id}/run`, { body: { folderId: runFor.folderId } });
      const skipped = r.skippedActions.length ? ` Skipped for existing mail: ${r.skippedActions.map((a) => a.replace("_", " ")).join(", ")}.` : "";
      toast({ text: `"${runFor.name}" matched ${r.matched} of ${r.checked} message${r.checked === 1 ? "" : "s"}${r.limited ? " (newest only)" : ""}.${skipped}` });
      setRunFor(null);
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); setRunFor((x) => (x ? { ...x, busy: false } : x)); }
  }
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
      await load();
    } catch (e) { setError(e instanceof ApiError ? e.message : String(e)); }
    finally { setSaving(false); }
  }
  async function move(idx: number, delta: number) {
    const ids = list.map((r) => r.id);
    const j = idx + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j]!, ids[idx]!];
    await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/reorder`, { body: { ids } }); await load(); }, "Couldn't reorder: ");
  }
  const setAct = (i: number, patch: Partial<Act>) => edit && setEdit({ ...edit, actions: edit.actions.map((a, k) => (k === i ? { ...a, ...patch } as Act : a)) });
  const setCond = (i: number, patch: Partial<Cond>) => edit && setEdit({ ...edit, conditions: edit.conditions.map((c, k) => (k === i ? { ...c, ...patch } : c)) });

  return (
    <>
      <h2>{t("Filters")}</h2>
      <div className="row" style={{ marginBottom: 10 }}>
        <Radio value={dir} options={[["incoming", "Incoming"], ["outgoing", "Outgoing"]]} onChange={setDir} />
        <button className="btn" style={{ marginLeft: "auto" }} onClick={() => setEdit({ name: "", direction: dir, match: "all", conditions: [{ field: "from", op: "contains", value: "" }], actions: [{ type: dir === "incoming" ? "move" : "tag" }], stopProcessing: false, enabled: true })}>+ New filter</button>
      </div>
      <p className="muted">Filters run from top to bottom. The first filter that moves, deletes, flags, forwards or marks a message wins; tags accumulate.</p>
      <table className="table"><tbody>
        {list.map((r, i) => (
          <tr key={r.id}>
            <td><input type="checkbox" checked={r.enabled} title="Enabled" aria-label={`Filter "${r.name}" turned on`} onChange={(e) => { const enabled = e.target.checked; void attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "PUT", body: { ...r, enabled } }); await load(); }); }} /></td>
            <td><strong>{r.name}</strong>{r.sieveScriptId && <span className="tag-pill" style={{ marginLeft: 6 }} title="Made from the Sieve script your mail app manages; changing the script there replaces it">Sieve</span>}<div className="muted">{r.match === "always" ? "All messages" : `${r.conditions.length} condition(s), match ${r.match}`} · {r.actions.map((a) => a.type).join(", ")}{r.stopProcessing ? " · stop" : ""}</div></td>
            <td className="muted" style={{ whiteSpace: "nowrap" }}>{r.matchCount} {r.matchCount === 1 ? "match" : "matches"}
              {r.matchCount > 0 && <button className="btn btn-ghost" style={{ fontSize: 11.5, padding: "0 6px" }} title="Start counting again from zero" onClick={async () => { if (await askConfirm(`Reset the match count of "${r.name}" to 0?`)) await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}/reset-count`, { method: "POST" }); await load(); }); }}>Reset</button>}
            </td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn btn-ghost" onClick={() => void move(i, -1)} aria-label="Move up"><ArrowUp size={16} /></button>
              <button className="btn btn-ghost" onClick={() => void move(i, 1)} aria-label="Move down"><ArrowDown size={16} /></button>
              {r.direction === "incoming" && <button className="btn" title="Apply this filter to mail you already have" onClick={() => setRunFor({ id: r.id, name: r.name, folderId: folders.find((f) => f.kind === "inbox")?.id ?? "", busy: false })}>Run now</button>}{" "}
              <button className="btn" onClick={() => setEdit({ ...r, actions: r.actions.map((a) => (a.type === "snooze" ? { ...a, hours: Number(a.minutes) / 60 } : a)) })}>Edit</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Delete filter "${r.name}"?`)) await attempt(async () => { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "DELETE" }); await load(); }, "Couldn't delete the filter: "); }}>Delete</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">No {dir} filters.</td></tr>}
      </tbody></table>
      {runFor && (
        <div className="post-card row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <span>Run <strong>{runFor.name}</strong> on</span>
          <select className="input" style={{ width: "auto" }} value={runFor.folderId} onChange={(e) => setRunFor({ ...runFor, folderId: e.target.value })}>
            {folders.filter((f) => !["drafts", "outbox", "trash"].includes(f.kind) && !templateFolderIds(folders).has(f.id)).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
          <button className="btn btn-primary" disabled={runFor.busy || !runFor.folderId} onClick={() => void runNow()}>{runFor.busy ? "Running…" : "Run"}</button>
          <button className="btn btn-ghost" onClick={() => setRunFor(null)}>Cancel</button>
          <span className="muted" style={{ fontSize: 11.5 }}>Moves, tags, flags, read state, archive, Spam and delete apply. Forwarding, auto responses and snooze don&apos;t run on existing mail.</span>
        </div>
      )}

      {edit && (
        <div style={{ display: "grid", gap: 10, marginTop: 16, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
          <input className="input" placeholder="Filter name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <Radio value={edit.match} options={[["all", "All conditions (AND)"], ["any", "Any condition (OR)"], ["pattern", "Advanced pattern"], ["always", "No conditions — all messages"]]} onChange={(match) => setEdit({ ...edit, match, pattern: match === "pattern" ? (edit.pattern || edit.conditions.map((_, k) => k + 1).join(" and ")) : edit.pattern })} />
          {edit.match === "pattern" && (
            <label className="muted">Pattern (numbers are the conditions below; use and, or, not and brackets)
              <input className="input" placeholder="(1 or 2) and not 3" value={edit.pattern ?? ""} onChange={(e) => setEdit({ ...edit, pattern: e.target.value })} />
            </label>
          )}
          {edit.match !== "always" && edit.conditions.map((c, i) => (
            <div className="row" key={i}>
              {edit.match === "pattern" && <span className="tag-pill" title={`Condition ${i + 1}`} style={{ minWidth: 22, textAlign: "center" }}>{i + 1}</span>}
              <select className="input" value={c.field} onChange={(e) => setCond(i, { field: e.target.value, op: opsFor(e.target.value)[0]![0], value: e.target.value === "received_at" ? ["18:00", "08:00"] : "" })}>{FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              <select className="input" value={c.op} onChange={(e) => setCond(i, { op: e.target.value })}>{opsFor(c.field).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              {c.field === "received_at" ? (() => {
                const [a = "", b = ""] = Array.isArray(c.value) ? c.value : [];
                const dates = a.includes("-");
                const type = dates ? "date" : "time";
                return (
                  <>
                    <select className="input" style={{ width: "auto" }} aria-label="Range kind" value={dates ? "date" : "time"} onChange={(e) => setCond(i, { value: e.target.value === "date" ? [toInput(new Date(), false), toInput(new Date(Date.now() + 7 * 86400_000), false)] : ["18:00", "08:00"] })}>
                      <option value="time">times of day</option><option value="date">dates</option>
                    </select>
                    <input className="input" type={type} aria-label="From" value={a} onChange={(e) => setCond(i, { value: [e.target.value, b] })} />
                    <span className="muted">and</span>
                    <input className="input" type={type} aria-label="To" value={b} onChange={(e) => setCond(i, { value: [a, e.target.value] })} />
                  </>
                );
              })() : !["is_empty", "only_me", "is_true", "is_false"].includes(c.op) && (c.field === "priority"
                ? <select className="input" value={typeof c.value === "string" ? c.value : "normal"} onChange={(e) => setCond(i, { value: e.target.value })}><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>
                : <input className="input" value={typeof c.value === "string" ? c.value : (c.value ?? []).join(", ")} onChange={(e) => setCond(i, { value: e.target.value })} />)}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, conditions: edit.conditions.filter((_, k) => k !== i) })} aria-label="Remove condition"><X size={16} /></button>
            </div>
          ))}
          {edit.match !== "always" && <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, conditions: [...edit.conditions, { field: "subject", op: "contains", value: "" }] })}>+ Condition</button>}
          <strong>Then</strong>
          {edit.actions.map((a, i) => (
            <div className="row" key={i}>
              <select className="input" value={a.type} onChange={(e) => setAct(i, { type: e.target.value })}>{(edit.direction === "incoming" ? IN_ACTIONS : OUT_ACTIONS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              {a.type === "move" && <select className="input" value={String(a.folderId ?? "")} onChange={(e) => setAct(i, { folderId: e.target.value })}><option value="">Choose folder…</option>{custom.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>}
              {a.type === "tag" && <select className="input" value={String(a.tagId ?? "")} onChange={(e) => setAct(i, { tagId: e.target.value })}><option value="">Choose tag…</option>{tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
              {a.type === "flag" && <select className="input" value={String(a.flag ?? "")} onChange={(e) => setAct(i, { flag: e.target.value })}><option value="">Choose flag…</option><option value="important">Important</option><option value="info">Info</option><option value="followup">Follow-up</option></select>}
              {a.type === "add_task" && <>
                <input className="input" style={{ width: 90 }} type="number" min={0} max={365} placeholder="Due in days" title="Due in this many days (optional)" value={a.dueInDays === undefined ? "" : String(a.dueInDays)} onChange={(e) => setAct(i, { dueInDays: e.target.value === "" ? undefined : Number(e.target.value) })} />
                <input className="input" style={{ width: 110 }} type="number" min={1} max={8760} placeholder="Remind in hours" title="Remind me after this many hours (optional)" value={a.remindInHours === undefined ? "" : String(a.remindInHours)} onChange={(e) => setAct(i, { remindInHours: e.target.value === "" ? undefined : Number(e.target.value) })} />
              </>}
              {a.type === "add_signature" && <select className="input" value={String(a.signatureId ?? "")} onChange={(e) => setAct(i, { signatureId: e.target.value })}><option value="">Choose a signature…</option>{sigOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}
              {a.type === "add_template" && <select className="input" value={String(a.templateId ?? "")} onChange={(e) => setAct(i, { templateId: e.target.value })}><option value="">Choose a template…</option>{tplOptions.map((t) => <option key={t.id} value={t.id}>{t.subject || "(no subject)"}</option>)}</select>}
              {a.type === "set_priority" && <select className="input" value={String(a.priority ?? "")} onChange={(e) => setAct(i, { priority: e.target.value })}><option value="">Choose…</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>}
              {a.type === "snooze" && <input className="input" type="number" min={1} value={String(a.hours ?? 1)} onChange={(e) => setAct(i, { hours: e.target.value })} />}
              {a.type === "delete_after" && <input className="input" type="number" min={1} value={String(a.days ?? 30)} onChange={(e) => setAct(i, { days: e.target.value })} />}
              {a.type === "forward" && <input className="input" type="email" placeholder="address@example.com" value={String(a.to ?? "")} onChange={(e) => setAct(i, { to: e.target.value })} />}
              {(a.type === "auto_cc" || a.type === "auto_bcc") && <input className="input" type="email" value={String(a.address ?? "")} onChange={(e) => setAct(i, { address: e.target.value })} />}
              {a.type === "auto_reply" && <><input className="input" placeholder="Subject" value={String(a.subject ?? "")} onChange={(e) => setAct(i, { subject: e.target.value })} /><input className="input" placeholder="Message" value={String(a.body ?? "")} onChange={(e) => setAct(i, { body: e.target.value })} /></>}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, actions: edit.actions.filter((_, k) => k !== i) })} aria-label="Remove action"><X size={16} /></button>
            </div>
          ))}
          <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, actions: [...edit.actions, { type: "mark_read" }] })}>+ Action</button>
          <label className="row"><input type="checkbox" checked={edit.stopProcessing} onChange={(e) => setEdit({ ...edit, stopProcessing: e.target.checked })} /> Do not process other filters when this one matches</label>
          {error && <div className="error">{error}</div>}
          <div className="row"><button className="btn btn-primary" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save filter"}</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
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
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const toast = useToast();
  useEffect(() => {
    setLoadErr(null);
    api<Vac | null>(`mailboxes/${mailboxId}/vacation`).then((r) => setV(r ?? { enabled: false, startsAt: null, endsAt: null, subject: "Out of office", body: "", externalBody: null, replyToOrg: true, replyToExternal: true, externalScope: "all", intervalDays: 0, directOnly: false, activeDays: null }), (e) => setLoadErr(errText(e)));
  }, [mailboxId, tick]);
  if (loadErr && !v) return <div className="banner" role="alert" style={{ display: "grid", gap: 8, justifyItems: "start" }}>Couldn&apos;t load the vacation reply: {loadErr}<button className="btn" onClick={() => setTick((n) => n + 1)}>Try again</button></div>;
  if (!v) return <LoadingMail compact />;
  const save = async () => {
    if (saving) return;
    setSaving(true);
    try { await api(`mailboxes/${mailboxId}/vacation`, { method: "PUT", body: v }); toast({ text: "Vacation reply saved" }); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
    finally { setSaving(false); }
  };
  return (
    <>
      <h2>{t("Vacation reply")}</h2>
      <Row label="Status"><label className="row"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Send automatic replies</label></Row>
      <Row label="From"><input className="input" type="datetime-local" value={toLocal(v.startsAt)} onChange={(e) => setV({ ...v, startsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="Until"><input className="input" type="datetime-local" value={toLocal(v.endsAt)} onChange={(e) => setV({ ...v, endsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="From my calendar"><label className="row"><input type="checkbox" checked={Boolean(v.calendarLinked)} onChange={(e) => setV({ ...v, calendarLinked: e.target.checked })} /> Also reply during calendar events marked “Out of office”</label>
        <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>Works even when automatic replies are off above: replies start when such an event starts and stop when it ends, with this message and these settings. In the event, choose “Out of office” next to the reminder.</div></Row>
      <Row label="Subject"><input className="input" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></Row>
      <Row label="Message"><textarea className="input" rows={6} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} /></Row>
      <Row label="Reply to">
        <label className="row"><input type="checkbox" checked={v.replyToOrg} onChange={(e) => setV({ ...v, replyToOrg: e.target.checked })} /> People in my organization</label>
        <label className="row"><input type="checkbox" checked={v.replyToExternal} onChange={(e) => setV({ ...v, replyToExternal: e.target.checked })} /> External senders</label>
        {v.replyToExternal && <Radio value={v.externalScope} options={[["all", "All external"], ["contacts", "Only my contacts"], ["non_contacts", "Not in my contacts"]]} onChange={(externalScope) => setV({ ...v, externalScope })} />}
      </Row>
      {v.replyToExternal && <Row label="Different message for external senders"><textarea className="input" rows={4} placeholder="Leave empty to use the same message" value={v.externalBody ?? ""} onChange={(e) => setV({ ...v, externalBody: e.target.value || null })} /></Row>}
      <Row label="Reply interval"><Radio value={v.intervalDays === 0 ? 0 : 1} options={[[0, "One reply per sender for the whole period"], [1, "Every N days"]]} onChange={(x) => setV({ ...v, intervalDays: x === 0 ? 0 : Math.max(1, v.intervalDays) })} />
        {v.intervalDays > 0 && <input className="input" style={{ width: 80, marginTop: 6 }} type="number" min={1} max={30} value={v.intervalDays} onChange={(e) => setV({ ...v, intervalDays: Number(e.target.value) })} />}</Row>
      <Row label="Reply on">
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d, i) => {
            const days = v.activeDays ?? [0, 1, 2, 3, 4, 5, 6];
            const on = days.includes(i);
            return <label key={d} className="row muted" style={{ gap: 4 }}><input type="checkbox" checked={on} disabled={on && days.length === 1}
              onChange={() => { const next = on ? days.filter((x) => x !== i) : [...days, i].sort(); setV({ ...v, activeDays: next.length === 7 ? null : next }); }} />{d}</label>;
          })}
          <span className="muted" style={{ fontSize: 11.5 }}>In your time zone. Leave all ticked to reply every day.</span>
        </div>
      </Row>
      <Row label="Only direct mail"><label className="row"><input type="checkbox" checked={v.directOnly} onChange={(e) => setV({ ...v, directOnly: e.target.checked })} /> Reply only when I am in the To field</label></Row>
      <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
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
  const load = () => api<typeof rows>(`mailboxes/${mailboxId}/sender-lists`).then(setRows, (e) => toast({ text: `Couldn't load the lists: ${errText(e)}`, kind: "error" }));
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const labels: Record<string, string> = { allow: "Allowlist (never spam)", block: "Blocklist (to Spam)", trusted: "Trusted (skip all checks)", reject: "Rejected (bounce)" };
  return (
    <>
      <h2>{t("Anti-spam lists")}</h2>
      <form className="row" onSubmit={async (e) => {
        e.preventDefault();
        if (adding) return;
        setAdding(true);
        try { await api(`mailboxes/${mailboxId}/sender-lists`, { body: { listType: type, value } }); setValue(""); await load(); } catch (err) { toast({ text: (err as Error).message, kind: "error" }); }
        finally { setAdding(false); }
      }}>
        <select className="input" style={{ width: 230 }} aria-label="List" value={type} onChange={(e) => setType(e.target.value)}>{Object.entries(labels).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <input className="input" placeholder="name@example.com or @example.com" aria-label="Address or domain" value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn btn-primary" disabled={adding || !value.trim()}>Add</button>
      </form>
      {Object.entries(labels).map(([k, l]) => (
        <div key={k} style={{ marginTop: 14 }}>
          <strong>{l}</strong>
          {rows.filter((r) => r.listType === k).map((r) => (
            <div key={r.id} className="row" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--border)", padding: "4px 0" }}>
              {r.value}<button className="btn btn-ghost" onClick={() => void attempt(async () => { await api(`mailboxes/${mailboxId}/sender-lists/${r.id}`, { method: "DELETE" }); await load(); }, `Couldn't remove ${r.value}: `)}>Remove</button>
            </div>
          ))}
          {rows.every((r) => r.listType !== k) && <div className="muted">Empty</div>}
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
  const load = () => { void api<{ email: string | null; verified: boolean }>("me/recovery-email").then(setS, (e) => toast({ text: `Couldn't load the recovery email: ${errText(e)}`, kind: "error" })); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } finally { setBusy(false); }
  };
  if (!s) return null;
  return (
    <Row label="Recovery email">
      <div style={{ display: "grid", gap: 6, maxWidth: 380 }}>
        {!editing && (s.email ? (
          <>
            <div>{s.email} <span className={`att-status ${s.verified ? "accepted" : "tentative"}`}>{s.verified ? "Confirmed" : "Waiting for confirmation"}</span></div>
            {!s.verified && <div className="muted" style={{ fontSize: 11.5 }}>Open the link we emailed to this address. Until then it can&apos;t be used to reset your password.</div>}
            <div className="row">
              {!s.verified && <button className="btn" disabled={busy} onClick={() => void run(() => api("me/recovery-email/resend", { method: "POST" }), `Sent a new link to ${s.email}`)}>Resend link</button>}
              <button className="btn" onClick={() => { setF({ email: "", password: "" }); setEditing(true); }}>Change</button>
              <button className="btn" onClick={async () => { const password = await askPassword("Enter your current password to remove the recovery email.", { title: "Remove recovery email", ok: "Remove" }); if (password) void run(() => api("me/recovery-email", { method: "DELETE", body: { password } }), "Recovery email removed"); }}>Remove</button>
            </div>
          </>
        ) : (
          <>
            <div className="muted" style={{ fontSize: 11.5 }}>Add a personal address outside this account. If you forget your password, we&apos;ll send a reset link there.</div>
            <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEditing(true)}>Add recovery email</button>
          </>
        ))}
        {editing && (
          <form style={{ display: "grid", gap: 6 }} onSubmit={(e) => { e.preventDefault(); void run(async () => { await api("me/recovery-email", { method: "PUT", body: f }); setEditing(false); }, `We sent a confirmation link to ${f.email}`); }}>
            <input className="input" type="email" required placeholder="name@personal-email.com" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoFocus />
            <input className="input" type="password" required placeholder="Current password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
            <div className="row"><button className="btn btn-primary" disabled={busy}>Send confirmation link</button><button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        )}
      </div>
    </Row>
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
  const [pw, setPw] = useState({ current: "", next: "" });
  const load = () => { void api<typeof sessions>("me/sessions").then(setSessions, (e) => toast({ text: `Couldn't load sessions: ${errText(e)}`, kind: "error" })); void api<typeof history>("me/login-history").then(setHistory, () => undefined); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } };
  return (
    <>
      <h2>{t("Security & sessions")}</h2>
      <Row label="Change password">
        <div style={{ display: "grid", gap: 6, maxWidth: 320 }}>
          <input className="input" type="password" placeholder="Current password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          <input className="input" type="password" placeholder="New password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          <PasswordStrength password={pw.next} />
          <button className="btn" onClick={() => void run(async () => { await api("me/password", { body: pw }); setPw({ current: "", next: "" }); }, "Password changed. Other devices were signed out.")}>Update password</button>
        </div>
      </Row>
      <RecoveryEmail />
      <Row label="Two-factor authentication"><TwoFactorSettings /></Row>
      <div className="row" style={{ marginTop: 20, justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3 style={{ margin: 0 }}>Where you&apos;re signed in</h3>
        {sessions && sessions.sessions.length > 1 && (
          <button className="btn" onClick={async () => { if (await askConfirm("Sign out of every other device and browser? This one stays signed in.")) void run(() => api("me/sessions/sign-out-others", { method: "POST" }), "Signed out everywhere else"); }}>Sign out all other devices</button>
        )}
      </div>
      <table className="table"><tbody>
        {sessions?.sessions.map((s) => (
          <tr key={s.id}>
            <td title={s.userAgent ?? undefined}>{deviceName(s.userAgent)}<div className="muted">{s.ip ?? "unknown IP"} · signed in {fmtDate(s.createdAt)} · last active {fmtDate(s.lastSeenAt)}</div></td>
            <td>{s.id === sessions.current ? <span className="muted">This device</span> : <button className="btn" onClick={() => void askConfirm("Sign out this device? It will need to sign in again.", { title: "Sign out device", ok: "Sign out" }).then((yes) => { if (yes) void run(() => api(`me/sessions/${s.id}`, { method: "DELETE" }), "Session signed out"); })}>Sign out</button>}</td>
          </tr>
        ))}
      </tbody></table>
      <h3 style={{ marginTop: 20 }}>Sign-in activity</h3>
      <table className="table"><tbody>
        {history.map((h) => <tr key={h.id}><td>{fmtDate(h.createdAt)}</td><td>{h.ip ?? "—"}</td><td className={h.success ? undefined : "error"}>{h.success ? (SIGNIN_OK[h.reason ?? ""] ?? "Success") : `Failed: ${SIGNIN_FAIL[h.reason ?? ""] ?? h.reason ?? "unknown"}`}</td></tr>)}
      </tbody></table>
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
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {rows.map((r, i) => (
        <div key={i} className="row" style={{ flexWrap: "wrap" }}>
          <input className="input" style={{ width: 200 }} maxLength={40} aria-label="Name" placeholder="Name, e.g. Tomorrow" value={r.label} onChange={(e) => set(i, { label: e.target.value })} />
          <input className="input" style={{ width: 80 }} type="number" min={1} aria-label="Amount" value={r.amount} onChange={(e) => set(i, { amount: Number(e.target.value) })} />
          <select className="input" style={{ width: "auto" }} aria-label="Unit" value={r.unit} onChange={(e) => set(i, { unit: e.target.value as Draft["unit"] })}>
            {SNOOZE_UNITS.map(([u]) => <option key={u} value={u}>{u}</option>)}
          </select>
          <button className="btn btn-ghost" onClick={() => setRows((list) => list.filter((_, j) => j !== i))} aria-label={`Remove ${r.label || "option"}`}>Remove</button>
        </div>
      ))}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button className="btn" disabled={rows.length >= 7} onClick={() => setRows((list) => [...list, { label: "", amount: 1, unit: "hours" }])}>Add option</button>
        <button className="btn btn-primary" disabled={!changed || invalid} onClick={() => void onSave(rows.map((r) => ({ label: r.label.trim(), minutes: minutesOf(r) })))}>Save</button>
        <button className="btn btn-ghost" onClick={() => setRows(toDraft(DEFAULT_SNOOZE))}>Reset to defaults</button>
        <span className="muted" style={{ fontSize: 11.5 }}>{invalid ? "Every option needs a name and a time up to a year." : "Up to 7 options. \"Custom date & time\" is always offered as well."}</span>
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
  const attempt = useAttempt();
  const load = () => api<ArchiveRule[]>(`mailboxes/${mailboxId}/auto-archive`).then(setRules, (e) => toast({ text: `Couldn't load auto-archive rules: ${errText(e)}`, kind: "error" }));
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (body: typeof draft) => {
    try {
      const r = await api<{ archived: number }>(`mailboxes/${mailboxId}/auto-archive`, { method: "PUT", body });
      toast({ text: r.archived ? `Saved. ${r.archived} message${r.archived === 1 ? " was" : "s were"} archived now.` : "Saved" });
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); }
  };
  const folderId = draft.folderId || usable.find((f) => f.kind === "inbox")?.id || "";
  return (
    <>
      <h2>{t("Auto-archive")}</h2>
      <p className="muted">Archive mail older than a number of days, per folder. Archived mail leaves the folder but stays in the Archived view and in search; nothing is deleted. Rules run every hour.</p>
      <table className="table"><tbody>
        {rules.map((r) => (
          <tr key={r.id}>
            <td><strong>{r.folderName}</strong><div className="muted">Older than {r.olderThanDays} day{r.olderThanDays === 1 ? "" : "s"}{r.skipUnread ? " · keeps unread" : ""}{r.skipFlagged ? " · keeps flagged" : ""}</div></td>
            <td className="muted">{r.lastRunAt ? `Last run ${fmtDate(r.lastRunAt)}` : "Not run yet"}</td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn" onClick={() => setDraft({ folderId: r.folderId, olderThanDays: r.olderThanDays, skipUnread: r.skipUnread, skipFlagged: r.skipFlagged })}>Edit</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Stop auto-archiving ${r.folderName}?`)) await attempt(async () => { await api(`mailboxes/${mailboxId}/auto-archive/${r.id}`, { method: "DELETE" }); await load(); }); }}>Remove</button>
            </td>
          </tr>
        ))}
        {!rules.length && <tr><td className="muted">No auto-archive rules yet.</td></tr>}
      </tbody></table>
      <div className="post-card row" style={{ marginTop: 12, flexWrap: "wrap" }}>
        <span>Archive mail in</span>
        <select className="input" style={{ width: "auto" }} value={folderId} onChange={(e) => setDraft({ ...draft, folderId: e.target.value })}>
          {usable.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
        <span>older than</span>
        <input className="input" style={{ width: 90 }} type="number" min={1} max={3650} value={draft.olderThanDays} onChange={(e) => setDraft({ ...draft, olderThanDays: Number(e.target.value) })} />
        <span>days</span>
        <label className="row muted"><input type="checkbox" checked={draft.skipUnread} onChange={(e) => setDraft({ ...draft, skipUnread: e.target.checked })} /> Keep unread mail</label>
        <label className="row muted"><input type="checkbox" checked={draft.skipFlagged} onChange={(e) => setDraft({ ...draft, skipFlagged: e.target.checked })} /> Keep flagged mail</label>
        <button className="btn btn-primary" disabled={!folderId || !(draft.olderThanDays >= 1)} onClick={() => void save({ ...draft, folderId })}>{rules.some((r) => r.folderId === folderId) ? "Update rule" : "Add rule"}</button>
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
    try { await api(`groups/held/${id}`, { body: { decision } }); toast({ text: decision === "approved" ? "Approved and delivered" : "Rejected" }); await load(); }
    catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); }
  };
  return (
    <>
      <h2>{t("Group moderation")}</h2>
      <p className="muted">Mail to moderated groups you moderate waits here until you approve it.</p>
      {!rows ? <LoadingMail compact /> : rows.length === 0 ? <div className="muted">Nothing is waiting.</div> : (
        <table className="table"><tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td><strong>{r.subject || "(no subject)"}</strong><div className="muted" style={{ fontSize: 11.5 }}>{r.from} → {r.groupName} ({r.groupAddress}) · {fmtDate(r.createdAt)}</div><div className="muted" style={{ fontSize: 11.5 }}>{r.snippet}</div></td>
              <td style={{ whiteSpace: "nowrap" }}><button className="btn btn-primary" onClick={() => void decide(r.id, "approved")}>Approve</button>{" "}<button className="btn" onClick={() => void decide(r.id, "rejected")}>Reject</button></td>
            </tr>
          ))}
        </tbody></table>
      )}
    </>
  );
}
