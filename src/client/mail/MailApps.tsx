"use client";
import { LockedArea, ManagedNote, type SettingMode } from "./Managed";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { withPassword } from "./with-password";
import { DevicesList } from "./Devices";

const I = { size: 16, strokeWidth: 1.6 } as const;
type Server = { host: string; port: number; security: string };
interface Data {
  imapEnabled: boolean; popEnabled: boolean; popDeleteAction: "keep" | "read" | "trash"; orgAllows: { imap: boolean; pop: boolean }; twoFactor: boolean; username: string;
  servers: { imap: Server; pop: Server; smtp: Server; sieve: Server; dav: { url: string; allowed: boolean }; jmap: { url: string }; eas: { url: string } };
  appPasswords: { id: string; name: string; createdAt: string; lastUsedAt: string | null; lastUsedIp: string | null }[];
}

function CopyText({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return <button className="icon-btn sm" title={t("Copy")} aria-label={t("Copy")} onClick={() => void navigator.clipboard.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>{done ? <Check size={14} /> : <Copy size={14} />}</button>;
}

/** A labelled copy button that says "Copied" for a moment (or that copying didn't work). */
function CopyButton({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button type="button" className="btn" aria-live="polite" onClick={() => void navigator.clipboard.writeText(value).then(() => setState("done"), () => setState("failed")).finally(() => setTimeout(() => setState("idle"), 2000))}>
      {state === "done" ? <Check {...I} /> : <Copy {...I} />}{state === "done" ? t("Copied") : state === "failed" ? t("Couldn't copy. Select the text and copy it.") : t("Copy")}
    </button>
  );
}

/** access: what the person's administrator manages here (Managed.tsx); open when left out. */
export function MailApps({ access }: { access?: { mailApps: SettingMode; appPasswords: SettingMode } } = {}) {
  const appsMode = access?.mailApps ?? "open", pwMode = access?.appPasswords ?? "open";
  const toast = useToast();
  const [d, setD] = useState<Data | null>(null);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; password: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => { void api<Data>("me/mail-apps").then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  const save = (patch: Partial<Data>, ok: string) => void api("me/mail-apps", { method: "PATCH", body: patch }).then(() => { toast({ text: ok }); load(); }, (e) => toast({ text: errText(e), kind: "error" }));
  if (!d) return <LoadingMail compact />;
  const row = (label: string, s: Server) => (
    <tr><td>{label}</td><td>{s.host} <CopyText value={s.host} /></td><td>{s.port}</td><td className="muted">{s.security}</td></tr>
  );

  return (
    <>
      <h2>{t("Mail apps and sync")}</h2>
      <div className="muted">{t("Use Bishnoi in Outlook, Apple Mail, Thunderbird or your phone's mail app. IMAP keeps everything in sync with the web; POP only downloads your Inbox.")}</div>

      {appsMode !== "hidden" && <LockedArea locked={appsMode === "locked"}>
      <div className="admin-card">
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!d.orgAllows.imap} checked={d.imapEnabled && d.orgAllows.imap} onChange={(e) => save({ imapEnabled: e.target.checked }, e.target.checked ? t("IMAP access is on") : t("IMAP access is off"))} />
          <strong>{t("IMAP, JMAP and Exchange ActiveSync access")}</strong>{!d.orgAllows.imap && <span className="muted"> · {t("turned off by your organization")}</span>}
        </label>
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!d.orgAllows.pop} checked={d.popEnabled && d.orgAllows.pop} onChange={(e) => save({ popEnabled: e.target.checked }, e.target.checked ? t("POP access is on") : t("POP access is off"))} />
          <strong>{t("POP access")}</strong>{!d.orgAllows.pop && <span className="muted"> · {t("turned off by your organization")}</span>}
        </label>
        {d.popEnabled && d.orgAllows.pop && (
          <label className="muted" style={{ maxWidth: 380 }}>{t("When a POP app deletes a message")}
            <select className="input" value={d.popDeleteAction} onChange={(e) => save({ popDeleteAction: e.target.value as Data["popDeleteAction"] }, t("Saved"))}>
              <option value="keep">{t("Keep it in Bishnoi")}</option><option value="read">{t("Keep it, marked as read")}</option><option value="trash">{t("Move it to Trash")}</option>
            </select>
          </label>
        )}
      </div>
      </LockedArea>}

      <h3>{t("Set up automatically")}</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("Outlook, Thunderbird and most mail apps find these settings by themselves: add an account with your email address and password. On iPhone, iPad and Mac, install this profile to add mail, calendars and contacts at once.")}</div>
      <div className="row"><a className="btn" href="/api/me/mail-apps/apple-profile" download>{t("Download profile for iPhone, iPad and Mac")}</a></div>

      <h3>{t("Server settings")}</h3>
      <table className="table" style={{ maxWidth: 620 }}>
        <thead><tr><th /><th>{t("Server")}</th><th>{t("Port")}</th><th>{t("Security")}</th></tr></thead>
        <tbody>{row(t("IMAP (incoming)"), d.servers.imap)}{row(t("POP (incoming)"), d.servers.pop)}{row(t("SMTP (outgoing)"), d.servers.smtp)}{row(t("ManageSieve (filters)"), d.servers.sieve)}</tbody>
      </table>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("User name:")} <strong>{d.username}</strong> <CopyText value={d.username} /> · {d.twoFactor ? t("Password: an app password (below), because two-factor authentication is on.") : t("Password: your Bishnoi password, or an app password.")} {t("Outgoing mail needs sign-in with the same details.")}</div>

      {d.orgAllows.imap && d.imapEnabled ? <>
      <h3>JMAP</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("Apps that use JMAP, the newer mail protocol, need only this address and the same user name and password as above:")}</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.jmap.url}</code><CopyText value={d.servers.jmap.url} /></div>

      <h3>Exchange ActiveSync</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("On a phone you can also add an Exchange account: it syncs mail, contacts and your calendar, and new mail arrives at once. Most phones need only your email address and password; if yours asks for a server, use {host}. The full address:", { host: (() => { try { return new URL(d.servers.eas.url).host; } catch { return d.servers.eas.url; } })() })}</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.eas.url}</code><CopyText value={d.servers.eas.url} /></div>
      </> : <>
      <h3>{t("JMAP and Exchange ActiveSync")}</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{d.orgAllows.imap ? t("Turn on IMAP, JMAP and Exchange ActiveSync access above to use JMAP apps or add Bishnoi as an Exchange account on a phone.") : t("Not available: your organization has turned off IMAP, JMAP and Exchange ActiveSync access.")}</div>
      </>}

      <h3>{t("Phones and tablets")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Devices syncing with Exchange ActiveSync. If one is lost or stolen, wipe it: the next time it connects it erases its data.")}</div>
      <DevicesList base="me/devices" />

      {d.servers.dav.allowed && <>
      <h3>{t("Calendars and contacts (CalDAV, CardDAV)")}</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("Sync your Bishnoi calendars and contacts with your phone or computer: on iPhone and Mac add a CalDAV and a CardDAV account, on Android use DAVx⁵, in Thunderbird add a network calendar and address book. Use this address with the same user name and password as above:")}</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.dav.url}</code><CopyText value={d.servers.dav.url} /></div>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("You get your own calendars, calendars shared with you and group calendars, your contacts, and the organization directory (read-only). Events with guests you create on a device are sent as invitations by Bishnoi. Contacts you delete on a device go to Trash in Bishnoi.")}</div>
      </>}

      {pwMode !== "hidden" && <>
      <h3>{t("App passwords")}</h3>
      {pwMode === "locked" && <ManagedNote />}
      <div className="muted" style={{ fontSize: 11.5 }}>{t("A separate password for each mail app.")} {d.twoFactor ? t("Mail apps can't ask for your two-factor code, so they need one of these.") : t("Recommended: if a device is lost, revoke its password without changing your main one.")}</div>
      {d.appPasswords.length > 0 && (
        <table className="table" style={{ maxWidth: 620 }}><tbody>
          {d.appPasswords.map((p) => (
            <tr key={p.id}>
              <td><KeyRound size={14} style={{ marginRight: 6 }} />{p.name}</td>
              <td className="muted" style={{ fontSize: 11.5 }}>{t("Created {date}", { date: fmtDate(p.createdAt, "dateLong") })} · {p.lastUsedAt ? (p.lastUsedIp ? t("last used {date} from {ip}", { date: fmtDate(p.lastUsedAt), ip: p.lastUsedIp }) : t("last used {date}", { date: fmtDate(p.lastUsedAt) })) : t("never used")}</td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title={t("Revoke")} aria-label={t("Revoke")} onClick={async () => { if (await askConfirm(t("Revoke \"{name}\"? Apps using it will stop working until you give them a new one.", { name: p.name }), { danger: true })) void api(`me/app-passwords/${p.id}`, { method: "DELETE" }).then(() => { toast({ text: t("Revoked") }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 size={15} /></button></td>
            </tr>
          ))}
        </tbody></table>
      )}
      {pwMode === "open" && <form className="row" style={{ maxWidth: 480 }} onSubmit={(e) => { e.preventDefault(); if (creating) return; setCreating(true); void withPassword((password) => api<{ name: string; password: string }>("me/app-passwords", { body: password === undefined ? { name } : { name, password } })).then((r) => { if (!r) return; setCreated(r); setName(""); load(); }, (err) => toast({ text: errText(err), kind: "error" })).finally(() => setCreating(false)); }}>
        <input className="input" required maxLength={60} placeholder={t("App name, such as iPhone Mail")} aria-label={t("App name, such as iPhone Mail")} value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={creating}><KeyRound {...I} />{creating ? t("Creating…") : t("Create")}</button>
      </form>}
      </>}
      {created && (
        // Shown once: Esc and clicks outside don't close it (like the recovery codes), only Done does.
        <Modal title={t("App password for {name}", { name: created.name })} onClose={() => undefined}>
          <div>{t("Enter this as the password in the mail app. It won't be shown again.")}</div>
          <div className="row" style={{ flexWrap: "wrap" }}><code style={{ fontSize: 18, letterSpacing: 1, wordBreak: "break-all" }}>{created.password}</code><CopyButton value={created.password} /></div>
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Spaces don't matter. Use it for both incoming (IMAP/POP) and outgoing (SMTP) mail.")}</div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setCreated(null)}>{t("Done")}</button></div>
        </Modal>
      )}
    </>
  );
}
