"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { askConfirm, askPrompt } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
interface Row { id: string; address: string; displayName: string; replyTo: string | null; verified: boolean; via: "smtp" | "relaymail"; smtp: { host: string; port: number; security: string; username: string } | null; lastError: string | null; codePending: boolean }
type List = { allowed: boolean; max: number; addresses: Row[] };

const SMTP_PRESETS: { match: RegExp; host: string; port: number; security: "ssl" | "starttls"; note: string }[] = [
  { match: /@(gmail|googlemail)\.com$/i, host: "smtp.gmail.com", port: 587, security: "starttls", note: "Use a Google app password." },
  { match: /@(outlook|hotmail|live|msn)\.[a-z.]+$/i, host: "smtp-mail.outlook.com", port: 587, security: "starttls", note: "Use your password or an app password." },
  { match: /@(yahoo|ymail)\.[a-z.]+$/i, host: "smtp.mail.yahoo.com", port: 465, security: "ssl", note: "Yahoo requires an app password, and rejects Yahoo mail sent through other servers, so SMTP is needed." },
  { match: /@(icloud|me|mac)\.com$/i, host: "smtp.mail.me.com", port: 587, security: "starttls", note: "Use an app-specific password." },
  { match: /@zoho(mail)?\.[a-z.]+$/i, host: "smtp.zoho.com", port: 465, security: "ssl", note: "" },
];

export function SendAs({ mailboxId, defaultName, canChange }: { mailboxId: string; defaultName: string; canChange: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<List | null>(null);
  const [adding, setAdding] = useState(false);
  const [smtpFor, setSmtpFor] = useState<Row | null>(null);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const base = `mailboxes/${mailboxId}/send-as`;
  const load = useCallback(() => { void api<List>(base).then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [base, toast]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  if (!d) return <LoadingMail compact />;

  return (
    <>
      <h2>{t("Send mail as")}</h2>
      <div className="muted">Send from other addresses you own, such as a personal Gmail, while working in Relaymail. You&apos;ll confirm each one with a code we email to it. Sent mail is kept in this mailbox&apos;s Sent folder. You choose the address in the From field when writing.</div>
      {!d.allowed && <div className="banner">Your organization doesn&apos;t allow sending as outside addresses.</div>}
      {d.addresses.length === 0 ? <div className="muted">No other addresses yet.</div> : (
        <div style={{ display: "grid", gap: 10 }}>
          {d.addresses.map((a) => (
            <div key={a.id} className="admin-card">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <div><strong>{a.displayName}</strong> &lt;{a.address}&gt; <span className={`att-status ${a.verified ? "accepted" : "tentative"}`}>{a.verified ? "Ready to use" : "Needs the code"}</span>
                  <div className="muted" style={{ fontSize: 11.5 }}>{a.via === "smtp" ? `Sent through ${a.smtp!.host} as ${a.smtp!.username}` : "Sent by Relaymail on your behalf"}{a.replyTo ? ` · replies go to ${a.replyTo}` : ""}</div></div>
                {canChange && <div className="row">
                  <button className="btn" onClick={async () => { const name = await askPrompt("Name shown to recipients", a.displayName); if (name?.trim()) void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { displayName: name.trim() } }), "Saved"); }}>Rename</button>
                  <button className="btn" onClick={() => setSmtpFor(a)}>{a.via === "smtp" ? "SMTP settings" : "Use its SMTP server"}</button>
                  <button className="icon-btn sm" title="Remove" onClick={async () => { if (await askConfirm(`Stop sending as ${a.address}?`)) void run(() => api(`${base}/${a.id}`, { method: "DELETE" }), "Removed"); }}><Trash2 size={15} /></button>
                </div>}
              </div>
              {!a.verified && canChange && (
                <form className="row" onSubmit={(e) => { e.preventDefault(); void run(() => api(`${base}/${a.id}/verify`, { body: { code: codes[a.id] ?? "" } }), `${a.address} is ready to use`); }}>
                  <input className="input" inputMode="numeric" maxLength={6} pattern="\d{6}" placeholder="6-digit code" style={{ width: 140 }} value={codes[a.id] ?? ""} onChange={(e) => setCodes({ ...codes, [a.id]: e.target.value.trim() })} />
                  <button className="btn btn-primary">Confirm</button>
                  <button type="button" className="btn" onClick={() => void run(() => api(`${base}/${a.id}/resend`, { method: "POST" }), `Sent a new code to ${a.address}`)}>{a.codePending ? "Send a new code" : "Send code"}</button>
                </form>
              )}
              {a.via === "relaymail" && a.verified && <div className="muted" style={{ fontSize: 11.5 }}>Tip: some providers mark mail sent this way as suspicious. Using the address&apos;s own SMTP server avoids that.</div>}
              {a.lastError && <div className="error" style={{ fontSize: 11.5 }}>{a.lastError}</div>}
            </div>
          ))}
        </div>
      )}
      {canChange && d.allowed && d.addresses.length < d.max && <button className="btn btn-primary" style={{ justifySelf: "start" }} onClick={() => setAdding(true)}><Plus {...I} />Add address</button>}
      {!canChange && <div className="muted" style={{ fontSize: 11.5 }}>Only people who can send from this mailbox can change these addresses.</div>}
      {adding && <AddModal base={base} defaultName={defaultName} onClose={() => setAdding(false)} onAdded={(addr) => { setAdding(false); toast({ text: `We emailed a code to ${addr}` }); load(); }} />}
      {smtpFor && <SmtpModal base={base} row={smtpFor} onClose={() => setSmtpFor(null)} onSaved={() => { setSmtpFor(null); toast({ text: "Saved" }); load(); }} />}
    </>
  );
}

type SmtpForm = { host: string; port: number; security: "ssl" | "starttls"; username: string; password: string };
function SmtpFields({ f, setF }: { f: SmtpForm; setF: (f: SmtpForm) => void }) {
  return (
    <>
      <div className="row" style={{ alignItems: "end" }}>
        <label className="muted" style={{ flex: 1 }}>SMTP server<input className="input" required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="smtp.example.com" /></label>
        <label className="muted" style={{ width: 90 }}>Port<input className="input" type="number" required min={1} max={65535} value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
      </div>
      <label className="muted">Security<select className="input" value={f.security} onChange={(e) => { const security = e.target.value as SmtpForm["security"]; setF({ ...f, security, port: security === "ssl" ? 465 : 587 }); }}><option value="starttls">STARTTLS (port 587)</option><option value="ssl">SSL/TLS (port 465)</option></select></label>
      <label className="muted">Username<input className="input" required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="off" /></label>
      <label className="muted">Password or app password<input className="input" type="password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /></label>
    </>
  );
}

function AddModal({ base, defaultName, onClose, onAdded }: { base: string; defaultName: string; onClose: () => void; onAdded: (address: string) => void }) {
  const [f, setF] = useState({ address: "", displayName: defaultName, replyTo: "" });
  const [useSmtp, setUseSmtp] = useState(false);
  const [smtp, setSmtp] = useState<SmtpForm>({ host: "", port: 587, security: "starttls", username: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const preset = SMTP_PRESETS.find((p) => p.match.test(f.address));
  const setAddress = (address: string) => {
    const p = SMTP_PRESETS.find((x) => x.match.test(address));
    setF({ ...f, address });
    setSmtp((s) => ({ ...s, username: !s.username || s.username === f.address ? address : s.username, ...(p ? { host: p.host, port: p.port, security: p.security } : {}) }));
    if (p && /yahoo|ymail/i.test(address)) setUseSmtp(true);
  };
  return (
    <Modal title="Add an address to send from" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        try { await api(base, { body: { address: f.address, displayName: f.displayName, replyTo: f.replyTo || null, smtp: useSmtp ? smtp : null } }); onAdded(f.address); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Email address<input className="input" type="email" required autoFocus value={f.address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="you@gmail.com" /></label>
        <label className="muted">Name shown to recipients<input className="input" required value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></label>
        <label className="muted">Replies go to (optional)<input className="input" type="email" value={f.replyTo} onChange={(e) => setF({ ...f, replyTo: e.target.value.trim() })} placeholder="Leave empty to use the address itself" /></label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={useSmtp} onChange={(e) => setUseSmtp(e.target.checked)} />Send through this address&apos;s own SMTP server (recommended)</label>
        {useSmtp ? <><SmtpFields f={smtp} setF={setSmtp} />{preset?.note && <div className="muted" style={{ fontSize: 11.5 }}>{preset.note}</div>}</>
          : <div className="muted" style={{ fontSize: 11.5 }}>Without it, Relaymail sends the mail and names your Relaymail address as the sender. Some recipients will see &quot;sent on behalf of&quot;, and strict providers may mark it as spam.</div>}
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? "Checking…" : "Send verification code"}</button></div>
      </form>
    </Modal>
  );
}

function SmtpModal({ base, row, onClose, onSaved }: { base: string; row: Row; onClose: () => void; onSaved: () => void }) {
  const [smtp, setSmtp] = useState<SmtpForm>({ host: row.smtp?.host ?? SMTP_PRESETS.find((p) => p.match.test(row.address))?.host ?? "", port: row.smtp?.port ?? 587, security: (row.smtp?.security as SmtpForm["security"]) ?? "starttls", username: row.smtp?.username ?? row.address, password: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (body: unknown) => { setError(null); setBusy(true); try { await api(`${base}/${row.id}`, { method: "PATCH", body }); onSaved(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } };
  return (
    <Modal title={`SMTP server for ${row.address}`} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save({ smtp }); }}>
        <SmtpFields f={smtp} setF={setSmtp} />
        <div className="muted" style={{ fontSize: 11.5 }}>We sign in to check these details before saving. The password is stored encrypted.</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "space-between" }}>
          {row.via === "smtp" ? <button type="button" className="btn" disabled={busy} onClick={() => void save({ smtp: null })}>Send through Relaymail instead</button> : <span />}
          <div className="row"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}>{busy ? "Checking…" : "Save"}</button></div>
        </div>
      </form>
    </Modal>
  );
}
