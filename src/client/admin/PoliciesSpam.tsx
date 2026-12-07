"use client";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Ban, CheckCircle2, Inbox, Plus, RefreshCw, ShieldCheck, Star, Trash2, UserPlus } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";
import { fmt as fmtDate } from "../time";
import { askConfirm } from "../apps/dialogs";
import { LoadError } from "./LoadError";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const when = (iso: string) => fmtDate(iso, "dateTimeLong");

// ================================================================ types
type Scope = { scope: "anyone" | "org" | "domains"; domains: string[] };
interface Rules {
  sending: Scope; receiving: Scope; maxRecipients: number; hourlyLimit: number | null; dailyLimit: number | null;
  maxAttachmentMb: number | null; blockedExtensions: string[]; externalForwarding: boolean; externalAccounts: boolean; sendMailAs: boolean; imapAccess: boolean; popAccess: boolean; publicLinks: boolean;
  contentRules?: ContentRule[];
}
interface Policy { id: string; name: string; description: string; isDefault: boolean; rules: Rules; users: number; updatedAt: string }
interface PolicyFull extends Omit<Policy, "users"> { users: { mailboxId: string; address: string; displayName: string }[] }

type AuthAction = "score" | "spam" | "quarantine" | "reject";
type DmarcAction = AuthAction | "policy";
interface SpamSettings { threshold: number; highScore: number; highScoreAction: "spam" | "quarantine" | "reject"; spfFail: AuthAction; dkimFail: AuthAction; dmarcFail: DmarcAction; trustedArcSealers: string[]; quarantineDigest: boolean; senderLogos: boolean }
interface ListEntry { id: string; list: "allow" | "block"; kind: "email" | "domain" | "ip"; value: string; note: string; createdAt: string }
interface Quarantined { id: string; fromAddress: string | null; fromName: string | null; subject: string; snippet: string; reason: string; score: number | null; remoteIp: string | null; sizeBytes: number; createdAt: string; recipient: string; recipientName: string }

const SEND_SCOPE: Record<Scope["scope"], string> = { anyone: "Anyone", org: "Only people in this organization", domains: "This organization and the domains below" };
const RISKY = ["exe", "bat", "cmd", "com", "scr", "pif", "msi", "js", "jse", "vbs", "vbe", "wsf", "hta", "cpl", "ps1", "jar"];

function summary(r: Rules): string[] {
  const out: string[] = [];
  if (r.sending.scope !== "anyone") out.push(r.sending.scope === "org" ? "Internal sending only" : `Sends to ${r.sending.domains.length} extra domain${r.sending.domains.length === 1 ? "" : "s"}`);
  if (r.receiving.scope !== "anyone") out.push(r.receiving.scope === "org" ? "Internal receiving only" : "Receiving limited");
  if (r.maxRecipients < 500) out.push(`${r.maxRecipients} recipients max`);
  if (r.hourlyLimit) out.push(`${r.hourlyLimit}/hour`);
  if (r.dailyLimit) out.push(`${r.dailyLimit}/day`);
  if (r.maxAttachmentMb) out.push(`Attachments ≤ ${r.maxAttachmentMb} MB`);
  if (r.blockedExtensions.length) out.push(`${r.blockedExtensions.length} blocked file type${r.blockedExtensions.length === 1 ? "" : "s"}`);
  if (!r.externalForwarding) out.push("No external forwarding");
  if (r.publicLinks === false) out.push("No public message links");
  if (r.contentRules?.length) out.push(`${r.contentRules.length} content rule${r.contentRules.length === 1 ? "" : "s"}`);
  if (r.externalAccounts === false) out.push("No external accounts");
  if (r.sendMailAs === false) out.push("No sending as outside addresses");
  if (r.imapAccess === false) out.push("No IMAP");
  if (r.popAccess === false) out.push("No POP");
  return out.length ? out : ["No restrictions"];
}

// ================================================================ mail policies
export function MailPoliciesSection() {
  const toast = useToast();
  const [policies, setPolicies] = useState<Policy[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => { void api<Policy[]>("admin/mail-policies").then(setPolicies, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  const defaultId = policies?.find((p) => p.isDefault)?.id ?? "";

  if (openId) return <PolicyDetail id={openId} defaultId={defaultId} onBack={() => { setOpenId(null); load(); }} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Mail policies</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />Create policy</button></div>
      <div className="muted">A mail policy controls who people can send mail to and receive it from, how much they can send, and which attachments are allowed. Everyone follows the default policy unless you assign them another one.</div>
      {!policies ? <LoadingMail /> : (
        <table className="table">
          <thead><tr><th>Policy</th><th>Rules</th><th>Users</th><th /></tr></thead>
          <tbody>
            {policies.map((p) => (
              <tr key={p.id}>
                <td><div>{p.name}{p.isDefault && <span className="tag-pill" style={{ marginLeft: 8 }}>Default</span>}</div>{p.description && <div className="muted" style={{ fontSize: 11.5 }}>{p.description}</div>}</td>
                <td>{summary(p.rules).map((s) => <span key={s} className="tag-pill">{s}</span>)}</td>
                <td>{p.users}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={() => setOpenId(p.id)}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && <CreatePolicyModal onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); }} />}
    </div>
  );
}

function CreatePolicyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [f, setF] = useState({ name: "", description: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Create mail policy" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        try { onCreated((await api<{ id: string }>("admin/mail-policies", { body: f })).id); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Policy name<input className="input" required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Contractors" /></label>
        <label className="muted">Description (optional)<input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Internal mail only" /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>The new policy starts with the same rules as the default policy. You can change them on the next screen.</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}><Plus {...I} />Create policy</button></div>
      </form>
    </Modal>
  );
}

const numOrNull = (v: string) => (v.trim() === "" ? null : Number(v));
const splitList = (v: string) => v.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);

function ScopeEditor({ label, value, onChange }: { label: string; value: Scope; onChange: (v: Scope) => void }) {
  const [text, setText] = useState(value.domains.join(", "));
  useEffect(() => setText(value.domains.join(", ")), [value.domains]);
  return (
    <>
      <label className="muted">{label}<select className="input" value={value.scope} onChange={(e) => onChange({ ...value, scope: e.target.value as Scope["scope"] })}>
        {(Object.keys(SEND_SCOPE) as Scope["scope"][]).map((k) => <option key={k} value={k}>{SEND_SCOPE[k]}</option>)}</select></label>
      {value.scope === "domains" && (
        <label className="muted">Allowed outside domains (separate with commas)
          <input className="input" value={text} placeholder="partner.com, supplier.org" onChange={(e) => setText(e.target.value)} onBlur={() => onChange({ ...value, domains: splitList(text) })} />
        </label>
      )}
    </>
  );
}

type ContentRule = { name: string; detectors: ("credit_card" | "iban" | "us_ssn")[]; keywords: string[]; scope: "external" | "all" };
const DETECTORS: [ContentRule["detectors"][number], string][] = [["credit_card", "Payment card numbers"], ["iban", "Bank account numbers (IBAN)"], ["us_ssn", "US Social Security numbers"]];

/** Mail policy → Content rules: outgoing mail that matches is refused, with the reason shown to the sender. */
function ContentRules({ value, onChange }: { value: ContentRule[]; onChange: (v: ContentRule[]) => void }) {
  const set = (i: number, patch: Partial<ContentRule>) => onChange(value.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>Content rules</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>Outgoing mail whose subject, text or text attachments match a rule isn't sent; the sender is told which rule stopped it. Card and bank numbers must pass their checksums, so ordinary numbers don't trigger them.</div>
      {value.map((c, i) => (
        <div key={i} style={{ display: "grid", gap: 8, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted" style={{ flex: 1, minWidth: 180 }}>Rule name<input className="input" required maxLength={80} value={c.name} onChange={(e) => set(i, { name: e.target.value })} /></label>
            <label className="muted">Applies to
              <select className="input" value={c.scope} onChange={(e) => set(i, { scope: e.target.value as ContentRule["scope"] })}>
                <option value="external">Mail to people outside the organization</option>
                <option value="all">All outgoing mail</option>
              </select>
            </label>
            <button type="button" className="btn btn-ghost" onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 {...I} />Remove</button>
          </div>
          <div className="row" style={{ flexWrap: "wrap" }}>
            {DETECTORS.map(([k, label]) => (
              <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={c.detectors.includes(k)}
                onChange={(e) => set(i, { detectors: e.target.checked ? [...c.detectors, k] : c.detectors.filter((d) => d !== k) })} />{label}</label>
            ))}
          </div>
          <label className="muted">Words or phrases (separate with commas; whole words, any case)
            <input className="input" value={c.keywords.join(", ")} placeholder="confidential, project falcon"
              onChange={(e) => set(i, { keywords: e.target.value.split(",").map((s) => s.trimStart()).filter((s, j, a) => s || j === a.length - 1) })}
              onBlur={(e) => set(i, { keywords: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
          </label>
        </div>
      ))}
      {value.length < 50 && <div className="row"><button type="button" className="btn" onClick={() => onChange([...value, { name: "Sensitive data", detectors: ["credit_card"], keywords: [], scope: "external" }])}><Ban {...I} />Add content rule</button></div>}
    </div>
  );
}

function PolicyDetail({ id, defaultId, onBack }: { id: string; defaultId: string; onBack: () => void }) {
  const toast = useToast();
  const people = usePeople();
  const [p, setP] = useState<PolicyFull | null>(null);
  const [edit, setEdit] = useState<{ name: string; description: string; rules: Rules } | null>(null);
  const [extText, setExtText] = useState("");
  const [assigning, setAssigning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<PolicyFull>(`admin/mail-policies/${id}`).then((r) => { setP(r); setEdit({ name: r.name, description: r.description, rules: r.rules }); setExtText(r.rules.blockedExtensions.join(", ")); }, (e) => setLoadErr(errText(e)));
  }, [id, toast]);
  useEffect(load, [load]);
  if (loadErr && (!p || !edit)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!p || !edit) return <LoadingMail />;
  const r = edit.rules;
  const setRules = (patch: Partial<Rules>) => setEdit({ ...edit, rules: { ...r, ...patch } });
  const run = async (fn: () => Promise<unknown>, ok: string, after?: () => void) => { try { await fn(); toast({ text: ok }); after ? after() : load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };

  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true);
    const rules = { ...r, blockedExtensions: splitList(extText), contentRules: (r.contentRules ?? []).map((c) => ({ ...c, keywords: c.keywords.map((k) => k.trim()).filter((k) => k.length >= 2) })) };
    await run(() => api(`admin/mail-policies/${p!.id}`, { method: "PATCH", body: { name: edit!.name, description: edit!.description, rules } }), "Policy saved");
    setBusy(false);
  }

  return (
    <div className="admin-page">
      <div className="row"><button className="btn btn-ghost" onClick={onBack}><ArrowLeft {...I} />All policies</button></div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div><h2>{p.name}{p.isDefault && <span className="tag-pill" style={{ marginLeft: 8 }}>Default</span>}</h2>{p.description && <div className="muted">{p.description}</div>}</div>
        {!p.isDefault && (
          <div className="row">
            <button className="btn" onClick={async () => { if (await askConfirm(`Make ${p.name} the default policy? Everyone without another policy will follow it.`)) void run(() => api(`admin/mail-policies/${p.id}/default`, { method: "POST" }), "Default policy changed"); }}><Star {...I} />Make default</button>
            <button className="btn btn-danger" onClick={async () => { if (await askConfirm(`Delete ${p.name}? Its users will follow the default policy.`)) void run(() => api(`admin/mail-policies/${p.id}`, { method: "DELETE" }), "Policy deleted", onBack); }}><Trash2 {...I} />Delete</button>
          </div>
        )}
      </div>

      <form style={{ display: "grid", gap: 14 }} onSubmit={save}>
        <div className="admin-card">
          <label className="muted">Policy name<input className="input" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
          <label className="muted">Description<input className="input" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Email restrictions</h3>
          <ScopeEditor label="Who people can send mail to" value={r.sending} onChange={(sending) => setRules({ sending })} />
          <ScopeEditor label="Who people can receive mail from" value={r.receiving} onChange={(receiving) => setRules({ receiving })} />
          <div className="muted" style={{ fontSize: 11.5 }}>Mail from outside senders who are not allowed is refused and returned to them. Automatic replies, forwards and invitations follow the sending rule too.</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Sending limits</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">Recipients per message<input className="input" type="number" min={1} max={500} required value={r.maxRecipients} onChange={(e) => setRules({ maxRecipients: Number(e.target.value) })} /></label>
            <label className="muted">Messages per hour<input className="input" type="number" min={1} placeholder="No limit" value={r.hourlyLimit ?? ""} onChange={(e) => setRules({ hourlyLimit: numOrNull(e.target.value) })} /></label>
            <label className="muted">Messages per day<input className="input" type="number" min={1} placeholder="No limit" value={r.dailyLimit ?? ""} onChange={(e) => setRules({ dailyLimit: numOrNull(e.target.value) })} /></label>
          </div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Attachments</h3>
          <label className="muted">Largest total attachment size for outgoing mail, in MB<input className="input" type="number" min={1} max={100} placeholder="No limit" value={r.maxAttachmentMb ?? ""} onChange={(e) => setRules({ maxAttachmentMb: numOrNull(e.target.value) })} style={{ maxWidth: 200 }} /></label>
          <label className="muted">Blocked file types, sent or received (separate with commas)
            <input className="input" value={extText} placeholder="exe, bat, js" onChange={(e) => setExtText(e.target.value)} />
          </label>
          <div className="row"><button type="button" className="btn" onClick={() => setExtText([...new Set([...splitList(extText).map((x) => x.replace(/^\./, "").toLowerCase()), ...RISKY])].join(", "))}><Ban {...I} />Add common risky file types</button></div>
        </div>

        <ContentRules value={r.contentRules ?? []} onChange={(contentRules) => setRules({ contentRules })} />

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Forwarding</h3>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.externalForwarding} onChange={(e) => setRules({ externalForwarding: e.target.checked })} />Allow automatic forwarding to addresses outside the organization</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.publicLinks !== false} onChange={(e) => setRules({ publicLinks: e.target.checked })} />Allow message links that anyone can open without signing in</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.externalAccounts !== false} onChange={(e) => setRules({ externalAccounts: e.target.checked })} />Allow people to connect outside mail accounts (such as Gmail) and fetch their mail</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.sendMailAs !== false} onChange={(e) => setRules({ sendMailAs: e.target.checked })} />Allow people to send as outside addresses they own (Send mail as)</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.imapAccess !== false} onChange={(e) => setRules({ imapAccess: e.target.checked })} />Allow mail apps over IMAP (Outlook, Apple Mail, phones), including sending through SMTP</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.popAccess !== false} onChange={(e) => setRules({ popAccess: e.target.checked })} />Allow mail apps to download mail over POP</label>
          <div className="muted" style={{ fontSize: 11.5 }}>When this is off, filters that forward mail automatically only forward to people in the organization.</div>
        </div>

        <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" disabled={busy}><CheckCircle2 {...I} />Save policy</button></div>
      </form>

      <div className="row" style={{ justifyContent: "space-between" }}><h3>Users ({p.users.length})</h3><button className="btn" onClick={() => setAssigning(true)}><UserPlus {...I} />Assign users</button></div>
      {p.isDefault && <div className="muted" style={{ fontSize: 11.5 }}>Everyone who has not been given another policy follows this one.</div>}
      {p.users.length === 0 ? <div className="muted">No one follows this policy yet.</div> : (
        <table className="table"><tbody>
          {p.users.map((u) => (
            <tr key={u.mailboxId}>
              <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.address}</div></td>
              <td style={{ width: 1 }}>{!p.isDefault && defaultId && <button className="btn" onClick={() => void run(() => api(`admin/mail-policies/${defaultId}/assign`, { body: { mailboxIds: [u.mailboxId] } }), `${u.displayName} now follows the default policy`)}>Move to default</button>}</td>
            </tr>
          ))}
        </tbody></table>
      )}
      {assigning && <AssignModal people={people} exclude={new Set(p.users.map((u) => u.mailboxId))} policyName={p.name} onClose={() => setAssigning(false)}
        onAssign={(ids) => void run(() => api(`admin/mail-policies/${p.id}/assign`, { body: { mailboxIds: ids } }), `Assigned ${ids.length} user${ids.length === 1 ? "" : "s"}`).then(() => setAssigning(false))} />}
    </div>
  );
}

function AssignModal({ people, exclude, policyName, onClose, onAssign }: { people: ReturnType<typeof usePeople>; exclude: Set<string>; policyName: string; onClose: () => void; onAssign: (ids: string[]) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  return (
    <Modal title={`Assign users to ${policyName}`} onClose={onClose}>
      <div className="muted" style={{ fontSize: 11.5 }}>Each person follows one policy. Assigning someone here moves them from their current policy.</div>
      <PeoplePicker people={people} exclude={exclude} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAssign([...selected])}><UserPlus {...I} />Assign {selected.size || ""}</button>
      </div>
    </Modal>
  );
}

// ================================================================ spam control
const AUTH: Record<AuthAction, string> = { score: "Add to the spam score (default)", spam: "Move to Spam", quarantine: "Hold in quarantine", reject: "Reject the message" };
const DMARC: Record<DmarcAction, string> = { policy: "Follow the sender's DMARC policy (default)", score: "Add to the spam score", spam: "Move to Spam", quarantine: "Hold in quarantine", reject: "Reject the message" };
const HIGH: Record<SpamSettings["highScoreAction"], string> = { spam: "Move to Spam", quarantine: "Hold in quarantine", reject: "Reject the message" };
const LEVELS: [string, number][] = [["Relaxed", 8], ["Standard", 5], ["Strict", 3]];
const KIND: Record<ListEntry["kind"], string> = { email: "Address", domain: "Domain", ip: "IP address" };

export function SpamControlSection() {
  const toast = useToast();
  const [tab, setTab] = useState<"settings" | "lists" | "quarantine">("settings");
  const [data, setData] = useState<{ settings: SpamSettings; lists: ListEntry[]; quarantined: number } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof data>>("admin/spam").then(setData, (e) => setLoadErr(errText(e))); }, [toast]);
  useEffect(load, [load]);
  if (loadErr && (!data)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!data) return <LoadingMail />;
  return (
    <div className="admin-page">
      <h2>Spam control</h2>
      <div className="muted">These settings apply to all mail arriving in the organization. People can still keep their own allowed and blocked senders in their mail settings.</div>
      <div className="seg" style={{ alignSelf: "flex-start" }}>
        <button className={tab === "settings" ? "on" : ""} onClick={() => setTab("settings")}>Settings</button>
        <button className={tab === "lists" ? "on" : ""} onClick={() => setTab("lists")}>Allowed and blocked senders</button>
        <button className={tab === "quarantine" ? "on" : ""} onClick={() => setTab("quarantine")}>Quarantine{data.quarantined ? ` (${data.quarantined})` : ""}</button>
      </div>
      {tab === "settings" && <SpamSettingsForm settings={data.settings} onSaved={load} />}
      {tab === "lists" && <SenderLists entries={data.lists} onChanged={load} />}
      {tab === "quarantine" && <QuarantineList onChanged={load} />}
    </div>
  );
}

const SUGGESTED_FORWARDERS: [string, string][] = [["google.com", "Gmail and Google Groups"], ["microsoft.com", "Outlook.com and Microsoft 365"]];

/** ARC-Seal domains the organization trusts to vouch for mail they forwarded or changed. */
function TrustedForwarders({ list, onChange }: { list: string[]; onChange: (l: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const d = raw.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
    if (d && !list.includes(d)) onChange([...list, d]);
    setDraft("");
  };
  const suggestions = SUGGESTED_FORWARDERS.filter(([d]) => !list.includes(d));
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>Trusted forwarders (ARC)</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>
        Forwarding services and mailing lists often change messages, which makes them fail SPF, DKIM and DMARC even when the original sender was genuine. If the message carries a valid ARC seal from a forwarder listed here, and that forwarder saw it pass DMARC, those failures are ignored. Only add services you trust: they can vouch for any sender.
      </div>
      {list.length > 0 && (
        <table className="table"><tbody>
          {list.map((d) => (
            <tr key={d}><td>{d}</td><td style={{ width: 1 }}><button type="button" className="icon-btn sm" title="Remove" aria-label={`Remove ${d}`} onClick={() => onChange(list.filter((x) => x !== d))}><Trash2 {...I} /></button></td></tr>
          ))}
        </tbody></table>
      )}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input className="input" placeholder="Forwarder domain, e.g. lists.example.org" value={draft} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(draft); } }} style={{ minWidth: 260 }} />
        <button type="button" className="btn" disabled={!draft.trim()} onClick={() => add(draft)}><Plus {...I} />Add</button>
      </div>
      {suggestions.length > 0 && (
        <div className="row muted" style={{ flexWrap: "wrap", fontSize: 11.5, gap: 6 }}>
          Common:{suggestions.map(([d, label]) => <button key={d} type="button" className="btn" onClick={() => add(d)} title={label}><Plus {...I} />{d}</button>)}
        </div>
      )}
    </div>
  );
}

function SpamSettingsForm({ settings, onSaved }: { settings: SpamSettings; onSaved: () => void }) {
  const toast = useToast();
  const [s, setS] = useState(settings);
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(s) !== JSON.stringify(settings);
  return (
    <form style={{ display: "grid", gap: 14 }} onSubmit={async (e) => {
      e.preventDefault(); setBusy(true);
      try { await api("admin/spam", { method: "PATCH", body: s }); toast({ text: "Spam settings saved" }); onSaved(); } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
    }}>
      <div className="admin-card">
        <h3 style={{ margin: 0 }}>Spam sensitivity</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>Each message gets a spam score from its content and sender checks. Mail at or above this score goes to the recipient's Spam folder. A lower number catches more spam but may catch some real mail too.</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div className="seg">{LEVELS.map(([l, v]) => <button key={l} type="button" className={s.threshold === v ? "on" : ""} onClick={() => setS({ ...s, threshold: v })}>{l}</button>)}</div>
          <label className="row muted" style={{ display: "flex" }}>Score<input className="input" type="number" min={1} max={30} step={0.5} value={s.threshold} onChange={(e) => setS({ ...s, threshold: Number(e.target.value) })} style={{ width: 90 }} /></label>
        </div>
      </div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>Very high spam scores</h3>
        <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
          <label className="muted">When the score reaches<input className="input" type="number" min={2} max={100} step={0.5} value={s.highScore} onChange={(e) => setS({ ...s, highScore: Number(e.target.value) })} style={{ width: 110 }} /></label>
          <label className="muted">Then<select className="input" value={s.highScoreAction} onChange={(e) => setS({ ...s, highScoreAction: e.target.value as SpamSettings["highScoreAction"] })}>
            {(Object.keys(HIGH) as SpamSettings["highScoreAction"][]).map((k) => <option key={k} value={k}>{HIGH[k]}</option>)}</select></label>
        </div>
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={Boolean(s.quarantineDigest)} onChange={(e) => setS({ ...s, quarantineDigest: e.target.checked })} />
          Send people a daily digest of mail held in quarantine for them (sender, subject and time, at most once a day)</label>
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={s.senderLogos !== false} onChange={(e) => setS({ ...s, senderLogos: e.target.checked })} />
          Show senders&apos; brand logos (BIMI) on mail that passed DMARC for a domain that enforces it (never in Spam; mark certificates aren&apos;t checked)</label>
      </div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>Sender authentication checks</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>SPF, DKIM and DMARC show whether a message really comes from the domain in its From address. A failed check often means the sender is forged. Stricter actions here also override people's personal allowed senders.</div>
        {([["spfFail", "When SPF fails"], ["dkimFail", "When DKIM fails"]] as const).map(([k, l]) => (
          <label key={k} className="muted">{l}<select className="input" value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value as AuthAction })}>
            {(Object.keys(AUTH) as AuthAction[]).map((a) => <option key={a} value={a}>{AUTH[a]}</option>)}</select></label>
        ))}
        <label className="muted">When DMARC fails<select className="input" value={s.dmarcFail} onChange={(e) => setS({ ...s, dmarcFail: e.target.value as DmarcAction })}>
          {(Object.keys(DMARC) as DmarcAction[]).map((a) => <option key={a} value={a}>{DMARC[a]}</option>)}</select></label>
        {s.dmarcFail === "policy" && <div className="muted" style={{ fontSize: 11.5 }}>Domains publish a DMARC policy saying what to do with mail that fails: p=reject is refused, p=quarantine goes to Spam, p=none only adds to the score. Mailing lists and forwarders that rewrite messages can fail DMARC; trust them below.</div>}
      </div>

      <TrustedForwarders list={s.trustedArcSealers} onChange={(trustedArcSealers) => setS({ ...s, trustedArcSealers })} />

      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn" disabled={!dirty} onClick={() => setS(settings)}>Discard changes</button>
        <button className="btn btn-primary" disabled={!dirty || busy}><CheckCircle2 {...I} />Save settings</button>
      </div>
    </form>
  );
}

function SenderLists({ entries, onChanged }: { entries: ListEntry[]; onChanged: () => void }) {
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <ListCard list="allow" title="Allowed senders" hint="Mail from these senders skips spam filtering and always arrives in the inbox." entries={entries.filter((e) => e.list === "allow")} onChanged={onChanged} />
      <ListCard list="block" title="Blocked senders" hint="Mail from these senders is refused for everyone in the organization." entries={entries.filter((e) => e.list === "block")} onChanged={onChanged} />
    </div>
  );
}

function ListCard({ list, title, hint, entries, onChanged }: { list: "allow" | "block"; title: string; hint: string; entries: ListEntry[]; onChanged: () => void }) {
  const toast = useToast();
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const shown = entries.filter((e) => !q || `${e.value} ${e.note}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="admin-card">
      <div className="row" style={{ justifyContent: "space-between" }}><h3 style={{ margin: 0 }}>{title} ({entries.length})</h3>{entries.length > 8 && <input className="input" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 220 }} />}</div>
      <div className="muted" style={{ fontSize: 11.5 }}>{hint} A domain also covers its subdomains.</div>
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
        e.preventDefault(); setError(null);
        try { await api("admin/spam/lists", { body: { list, value, note } }); setValue(""); setNote(""); toast({ text: `Added to ${title.toLowerCase()}` }); onChanged(); } catch (err) { setError(errText(err)); }
      }}>
        <input className="input" required placeholder="Address, domain or IP address" value={value} onChange={(e) => setValue(e.target.value)} style={{ flex: "2 1 220px" }} />
        <input className="input" placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} style={{ flex: "1 1 160px" }} />
        <button className="btn"><Plus {...I} />Add</button>
      </form>
      {error && <div className="error">{error}</div>}
      {shown.length > 0 && (
        <table className="table"><tbody>
          {shown.map((e) => (
            <tr key={e.id}>
              <td>{e.value}</td><td className="muted">{KIND[e.kind]}</td><td className="muted">{e.note}</td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title="Remove" aria-label={`Remove ${e.value}`} onClick={() => void api(`admin/spam/lists/${e.id}`, { method: "DELETE" }).then(() => { toast({ text: `Removed ${e.value}` }); onChanged(); }, (err) => toast({ text: errText(err), kind: "error" }))}><Trash2 {...I} /></button></td>
            </tr>
          ))}
        </tbody></table>
      )}
    </div>
  );
}

function QuarantineList({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const [rows, setRows] = useState<Quarantined[] | null>(null);
  const [open, setOpen] = useState<Quarantined | null>(null);
  const load = useCallback(() => { void api<Quarantined[]>("admin/quarantine").then(setRows, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  const act = async (q: Quarantined, kind: "release" | "allow" | "delete") => {
    try {
      if (kind === "delete") { await api(`admin/quarantine/${q.id}`, { method: "DELETE" }); toast({ text: "Message deleted" }); }
      else {
        const r = await api<{ status: string }>(`admin/quarantine/${q.id}/release`, { body: { allowSender: kind === "allow" } });
        toast({ text: r.status === "delivered" || r.status === "duplicate" ? `Delivered to ${q.recipient}` : `Released, but delivery was refused (${r.status.replace("_", " ")})` });
      }
      setOpen(null); load(); onChanged();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const actions = (q: Quarantined) => [
    { label: "Release to inbox", onClick: () => void act(q, "release") },
    ...(q.fromAddress ? [{ label: `Release and allow ${q.fromAddress}`, onClick: () => void act(q, "allow") }] : []),
    { divider: true, label: "" },
    { label: "Delete", danger: true, onClick: async () => { if (await askConfirm("Delete this message? It cannot be recovered.")) void act(q, "delete"); } },
  ];
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div className="muted" style={{ fontSize: 11.5 }}>Messages held by spam control wait here and are not shown to the recipient. Release a message to deliver it, or delete it.</div>
        <button className="btn" onClick={load}><RefreshCw {...I} />Refresh</button>
      </div>
      {!rows ? <LoadingMail /> : rows.length === 0 ? <div className="empty"><Inbox size={28} strokeWidth={1.3} /><div>No messages in quarantine.</div></div> : (
        <table className="table">
          <thead><tr><th>From</th><th>To</th><th>Subject</th><th>Reason</th><th>Received</th><th /></tr></thead>
          <tbody>
            {rows.map((q) => (
              <tr key={q.id}>
                <td><div>{q.fromName ?? q.fromAddress ?? "Unknown sender"}</div>{q.fromName && <div className="muted" style={{ fontSize: 11.5 }}>{q.fromAddress}</div>}</td>
                <td className="muted">{q.recipient}</td>
                <td><button className="link-btn" style={{ textAlign: "left" }} onClick={() => setOpen(q)}>{q.subject || "(no subject)"}</button></td>
                <td className="muted" style={{ fontSize: 11.5, maxWidth: 260 }}>{q.reason}</td>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{when(q.createdAt)}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, actions(q))}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && (
        <Modal title={open.subject || "(no subject)"} onClose={() => setOpen(null)}>
          <table className="table"><tbody>
            <tr><td className="muted">From</td><td>{open.fromName ? `${open.fromName} <${open.fromAddress}>` : open.fromAddress}</td></tr>
            <tr><td className="muted">To</td><td>{open.recipientName} &lt;{open.recipient}&gt;</td></tr>
            <tr><td className="muted">Received</td><td>{when(open.createdAt)}{open.remoteIp && <span className="muted"> from {open.remoteIp}</span>}</td></tr>
            <tr><td className="muted">Size</td><td>{formatSize(open.sizeBytes)}</td></tr>
            <tr><td className="muted">Why it was held</td><td>{open.reason}{open.score !== null && open.score < 100 && <span className="muted"> (score {open.score})</span>}</td></tr>
          </tbody></table>
          {open.snippet && <div className="admin-card muted" style={{ whiteSpace: "pre-wrap" }}>{open.snippet}</div>}
          <div className="muted" style={{ fontSize: 11.5 }}>Only a short preview is shown, so links and images in the message stay inactive.</div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn btn-danger" onClick={async () => { if (await askConfirm("Delete this message? It cannot be recovered.")) void act(open, "delete"); }}><Trash2 {...I} />Delete</button>
            <button className="btn btn-primary" onClick={() => void act(open, "release")}><ShieldCheck {...I} />Release to inbox</button>
          </div>
        </Modal>
      )}
      {menu.node}
    </div>
  );
}
