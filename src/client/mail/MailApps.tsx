"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
type Server = { host: string; port: number; security: string };
interface Data {
  imapEnabled: boolean; popEnabled: boolean; popDeleteAction: "keep" | "read" | "trash"; orgAllows: { imap: boolean; pop: boolean }; twoFactor: boolean; username: string;
  servers: { imap: Server; pop: Server; smtp: Server; sieve: Server; dav: { url: string; allowed: boolean }; jmap: { url: string }; eas: { url: string } };
  appPasswords: { id: string; name: string; createdAt: string; lastUsedAt: string | null; lastUsedIp: string | null }[];
}

function CopyText({ value }: { value: string }) {
  const [done, setDone] = useState(false);
  return <button className="icon-btn sm" title="Copy" onClick={() => void navigator.clipboard.writeText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>{done ? <Check size={14} /> : <Copy size={14} />}</button>;
}

export function MailApps() {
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
      <h2>{t("Mail apps (IMAP, POP)")}</h2>
      <div className="muted">Use Relaymail in Outlook, Apple Mail, Thunderbird or your phone&apos;s mail app. IMAP keeps everything in sync with the web; POP only downloads your Inbox.</div>

      <div className="admin-card">
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!d.orgAllows.imap} checked={d.imapEnabled && d.orgAllows.imap} onChange={(e) => save({ imapEnabled: e.target.checked }, e.target.checked ? "IMAP access is on" : "IMAP access is off")} />
          <strong>IMAP access</strong>{!d.orgAllows.imap && <span className="muted"> · turned off by your organization</span>}
        </label>
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!d.orgAllows.pop} checked={d.popEnabled && d.orgAllows.pop} onChange={(e) => save({ popEnabled: e.target.checked }, e.target.checked ? "POP access is on" : "POP access is off")} />
          <strong>POP access</strong>{!d.orgAllows.pop && <span className="muted"> · turned off by your organization</span>}
        </label>
        {d.popEnabled && d.orgAllows.pop && (
          <label className="muted" style={{ maxWidth: 380 }}>When a POP app deletes a message
            <select className="input" value={d.popDeleteAction} onChange={(e) => save({ popDeleteAction: e.target.value as Data["popDeleteAction"] }, "Saved")}>
              <option value="keep">Keep it in Relaymail</option><option value="read">Keep it, marked as read</option><option value="trash">Move it to Trash</option>
            </select>
          </label>
        )}
      </div>

      <h3>{t("Set up automatically")}</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("Outlook, Thunderbird and most mail apps find these settings by themselves: add an account with your email address and password. On iPhone, iPad and Mac, install this profile to add mail, calendars and contacts at once.")}</div>
      <div className="row"><a className="btn" href="/api/me/mail-apps/apple-profile" download>{t("Download profile for iPhone, iPad and Mac")}</a></div>

      <h3>Server settings</h3>
      <table className="table" style={{ maxWidth: 620 }}>
        <thead><tr><th /><th>Server</th><th>Port</th><th>Security</th></tr></thead>
        <tbody>{row("IMAP (incoming)", d.servers.imap)}{row("POP (incoming)", d.servers.pop)}{row("SMTP (outgoing)", d.servers.smtp)}{row("ManageSieve (filters)", d.servers.sieve)}</tbody>
      </table>
      <div className="muted" style={{ fontSize: 11.5 }}>User name: <strong>{d.username}</strong> <CopyText value={d.username} /> · Password: {d.twoFactor ? "an app password (below), because two-factor authentication is on" : "your Relaymail password, or an app password"}. Outgoing mail needs sign-in with the same details.</div>

      {d.orgAllows.imap && d.imapEnabled && <>
      <h3>JMAP</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>Apps that use JMAP, the newer mail protocol, need only this address and the same user name and password as above:</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.jmap.url}</code><CopyText value={d.servers.jmap.url} /></div>

      <h3>Exchange ActiveSync</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>On a phone you can also add an Exchange account: it syncs mail, contacts and your calendar, and new mail arrives at once. Most phones need only your email address and password; if yours asks for a server, use {(() => { try { return new URL(d.servers.eas.url).host; } catch { return d.servers.eas.url; } })()}. The full address:</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.eas.url}</code><CopyText value={d.servers.eas.url} /></div>
      </>}

      {d.servers.dav.allowed && <>
      <h3>Calendars and contacts (CalDAV, CardDAV)</h3>
      <div className="muted" style={{ fontSize: 12.5 }}>Sync your Relaymail calendars and contacts with your phone or computer: on iPhone and Mac add a CalDAV and a CardDAV account, on Android use DAVx⁵, in Thunderbird add a network calendar and address book. Use this address with the same user name and password as above:</div>
      <div className="row" style={{ maxWidth: 620 }}><code style={{ fontSize: 12.5, wordBreak: "break-all" }}>{d.servers.dav.url}</code><CopyText value={d.servers.dav.url} /></div>
      <div className="muted" style={{ fontSize: 11.5 }}>You get your own calendars, calendars shared with you and group calendars, your contacts, and the organization directory (read-only). Events with guests you create on a device are sent as invitations by Relaymail. Contacts you delete on a device go to Trash in Relaymail.</div>
      </>}

      <h3>App passwords</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>A separate password for each mail app. {d.twoFactor ? "Mail apps can't ask for your two-factor code, so they need one of these." : "Recommended: if a device is lost, revoke its password without changing your main one."}</div>
      {d.appPasswords.length > 0 && (
        <table className="table" style={{ maxWidth: 620 }}><tbody>
          {d.appPasswords.map((p) => (
            <tr key={p.id}>
              <td><KeyRound size={14} style={{ marginRight: 6 }} />{p.name}</td>
              <td className="muted" style={{ fontSize: 11.5 }}>Created {fmtDate(p.createdAt, "dateLong")} · {p.lastUsedAt ? `last used ${fmtDate(p.lastUsedAt)}${p.lastUsedIp ? ` from ${p.lastUsedIp}` : ""}` : "never used"}</td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title="Revoke" onClick={async () => { if (await askConfirm(`Revoke "${p.name}"? Apps using it will stop working until you give them a new one.`)) void api(`me/app-passwords/${p.id}`, { method: "DELETE" }).then(() => { toast({ text: "Revoked" }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 size={15} /></button></td>
            </tr>
          ))}
        </tbody></table>
      )}
      <form className="row" style={{ maxWidth: 480 }} onSubmit={(e) => { e.preventDefault(); if (creating) return; setCreating(true); void api<{ name: string; password: string }>("me/app-passwords", { body: { name } }).then((r) => { setCreated(r); setName(""); load(); }, (err) => toast({ text: errText(err), kind: "error" })).finally(() => setCreating(false)); }}>
        <input className="input" required maxLength={60} placeholder="App name, such as iPhone Mail" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn btn-primary" disabled={creating}><KeyRound {...I} />{creating ? "Creating…" : "Create"}</button>
      </form>
      {created && (
        <Modal title={`App password for ${created.name}`} onClose={() => setCreated(null)}>
          <div>Enter this as the password in the mail app. It won&apos;t be shown again.</div>
          <div className="row"><code style={{ fontSize: 18, letterSpacing: 1 }}>{created.password}</code><CopyText value={created.password} /></div>
          <div className="muted" style={{ fontSize: 11.5 }}>Spaces don&apos;t matter. Use it for both incoming (IMAP/POP) and outgoing (SMTP) mail.</div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setCreated(null)}>Done</button></div>
        </Modal>
      )}
    </>
  );
}
