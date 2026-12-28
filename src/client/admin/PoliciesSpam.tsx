"use client";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Ban, CheckCircle2, Plus, RefreshCw, ShieldCheck, Star, Trash2, UserPlus } from "lucide-react";
import { api } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { useUrlParam } from "./urlParam";
import { confirmLeave, useAdminDirty } from "./dirty";
import { TableScroll, usePaged } from "./listTools";
import { t } from "../i18n";
import { EmptyState } from "./EmptyState";
import { PhishingReports } from "./PhishingReports";
import { AppsCard, controlsSummary, MailRulesSection, SettingsAccessCard, StrictTlsSection, type ManagedApp, type SettingsAccess } from "./PolicyControls";

const I = { size: 16, strokeWidth: 1.6 } as const;
const when = (iso: string) => fmtDate(iso, "dateTimeLong");

// ================================================================ types
type Scope = { scope: "anyone" | "org" | "domains"; domains: string[] };
interface Rules {
  sending: Scope; receiving: Scope; maxRecipients: number; hourlyLimit: number | null; dailyLimit: number | null;
  maxAttachmentMb: number | null; blockedExtensions: string[]; externalForwarding: boolean; externalAccounts: boolean; sendMailAs: boolean; imapAccess: boolean; popAccess: boolean; publicLinks: boolean;
  contentRules?: ContentRule[];
  settingsAccess?: SettingsAccess; hiddenApps?: ManagedApp[];
}
interface Policy { id: string; name: string; description: string; isDefault: boolean; rules: Rules; users: number; updatedAt: string }
interface PolicyFull extends Omit<Policy, "users"> { users: { mailboxId: string; address: string; displayName: string }[] }

type AuthAction = "score" | "spam" | "quarantine" | "reject";
type DmarcAction = AuthAction | "policy";
interface SpamSettings { threshold: number; highScore: number; highScoreAction: "spam" | "quarantine" | "reject"; spfFail: AuthAction; dkimFail: AuthAction; dmarcFail: DmarcAction; trustedArcSealers: string[]; quarantineDigest: boolean; senderLogos: boolean; safeLinks: boolean; safeLinksAllowContinue: boolean; externalTag?: boolean }
interface ListEntry { id: string; list: "allow" | "block"; kind: "email" | "domain" | "ip"; value: string; note: string; createdAt: string }
interface Quarantined { id: string; fromAddress: string | null; fromName: string | null; subject: string; snippet: string; reason: string; score: number | null; remoteIp: string | null; sizeBytes: number; createdAt: string; recipient: string; recipientName: string }

const SEND_SCOPE: Record<Scope["scope"], string> = { anyone: "Anyone", org: "Only people in this organization", domains: "This organization and the domains below" };
const RISKY = ["exe", "bat", "cmd", "com", "scr", "pif", "msi", "js", "jse", "vbs", "vbe", "wsf", "hta", "cpl", "ps1", "jar"];

function summary(r: Rules): string[] {
  const out: string[] = [];
  const nDomains = r.sending.domains.length;
  if (r.sending.scope !== "anyone") out.push(r.sending.scope === "org" ? t("Internal sending only") : t(nDomains === 1 ? "Sends to {n} extra domain" : "Sends to {n} extra domains", { n: nDomains }));
  if (r.receiving.scope !== "anyone") out.push(r.receiving.scope === "org" ? t("Internal receiving only") : t("Receiving limited"));
  if (r.maxRecipients < 500) out.push(t("{n} recipients max", { n: r.maxRecipients }));
  if (r.hourlyLimit) out.push(t("{n}/hour", { n: r.hourlyLimit }));
  if (r.dailyLimit) out.push(t("{n}/day", { n: r.dailyLimit }));
  if (r.maxAttachmentMb) out.push(t("Attachments ≤ {n} MB", { n: r.maxAttachmentMb }));
  const nExt = r.blockedExtensions.length;
  if (nExt) out.push(t(nExt === 1 ? "{n} blocked file type" : "{n} blocked file types", { n: nExt }));
  if (!r.externalForwarding) out.push(t("No external forwarding"));
  if (r.publicLinks === false) out.push(t("No public message links"));
  const nRules = r.contentRules?.length ?? 0;
  if (nRules) out.push(t(nRules === 1 ? "{n} content rule" : "{n} content rules", { n: nRules }));
  if (r.externalAccounts === false) out.push(t("No external accounts"));
  if (r.sendMailAs === false) out.push(t("No sending as outside addresses"));
  if (r.imapAccess === false) out.push(t("No IMAP"));
  if (r.popAccess === false) out.push(t("No POP"));
  out.push(...controlsSummary(r));
  return out.length ? out : [t("No restrictions")];
}

// ================================================================ mail policies
export function MailPoliciesSection() {
  const [policies, setPolicies] = useState<Policy[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The open policy lives in the URL (?section=policies&id=…), like the other sections' detail views.
  const [openId, setOpenId] = useUrlParam("id");
  const [creating, setCreating] = useState(false);
  // Organization-wide controls next to the policies (PolicyControls.tsx), also kept in the URL.
  const [view, setView] = useUrlParam("view");
  const load = useCallback(() => { setError(null); void api<Policy[]>("admin/mail-policies").then(setPolicies, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  const defaultId = policies?.find((p) => p.isDefault)?.id ?? "";
  const tabs = (
    <div className="seg" style={{ alignSelf: "flex-start" }}>
      {([[null, "Policies"], ["rules", "Mail rules"], ["tls", "Encrypted delivery"]] as const).map(([k, label]) => (
        <button key={label} className={view === k ? "on" : ""} aria-pressed={view === k} onClick={() => void confirmLeave().then((ok) => { if (ok) setView(k); })}>{t(label)}</button>
      ))}
    </div>
  );
  if (!openId && (view === "rules" || view === "tls")) {
    return <div className="admin-page"><h2>{t("Mail policies")}</h2>{tabs}{view === "rules" ? <MailRulesSection /> : <StrictTlsSection />}</div>;
  }

  if (openId) return <PolicyDetail id={openId} defaultId={defaultId} onBack={() => { void confirmLeave().then((ok) => { if (ok) { setOpenId(null); load(); } }); }} onDeleted={() => { setOpenId(null); load(); }} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{t("Mail policies")}</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />{t("Create policy")}</button></div>
      {tabs}
      <div className="muted">{t("A mail policy controls who people can send mail to and receive it from, how much they can send, and which attachments are allowed. Everyone follows the default policy unless you assign them another one.")}</div>
      {error ? <LoadError error={error} onRetry={load} what="the mail policies" /> : !policies ? <LoadingMail /> : (
        <TableScroll><table className="table">
          <thead><tr><th>{t("Policy")}</th><th>{t("Rules")}</th><th>{t("Users")}</th><th /></tr></thead>
          <tbody>
            {policies.map((p) => (
              <tr key={p.id}>
                <td><div>{p.name}{p.isDefault && <span className="tag-pill" style={{ marginLeft: 8 }}>{t("Default policy")}</span>}</div>{p.description && <div className="muted" style={{ fontSize: 11.5 }}>{p.description}</div>}</td>
                <td>{summary(p.rules).map((s) => <span key={s} className="tag-pill">{s}</span>)}</td>
                <td>{p.users}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={() => setOpenId(p.id)}>{t("Manage")}</button></td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
      {creating && <CreatePolicyModal onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpenId(id); }} />}
    </div>
  );
}

function CreatePolicyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [f, setF] = useState({ name: "", description: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useAdminDirty(Boolean(f.name.trim() || f.description.trim()) && !busy);
  return (
    <Modal title={t("Create mail policy")} onClose={onClose} dirty={Boolean(f.name.trim() || f.description.trim()) && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        try { onCreated((await api<{ id: string }>("admin/mail-policies", { body: f })).id); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{t("Policy name")}<input className="input" required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("Contractors")} /></label>
        <label className="muted">{t("Description (optional)")}<input className="input" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder={t("Internal mail only")} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("The new policy starts with the same rules as the default policy. You can change them on the next screen.")}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy}><Plus {...I} />{t("Create policy")}</button></div>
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
        {(Object.keys(SEND_SCOPE) as Scope["scope"][]).map((k) => <option key={k} value={k}>{t(SEND_SCOPE[k])}</option>)}</select></label>
      {value.scope === "domains" && (
        <label className="muted">{t("Allowed outside domains (separate with commas)")}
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
      <h3 style={{ margin: 0 }}>{t("Content rules")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Outgoing mail whose subject, text or text attachments match a rule isn't sent; the sender is told which rule stopped it. Card and bank numbers must pass their checksums, so ordinary numbers don't trigger them.")}</div>
      {value.map((c, i) => (
        <div key={i} style={{ display: "grid", gap: 8, borderTop: "1px solid var(--border)", paddingTop: 10 }}>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted" style={{ flex: 1, minWidth: 180 }}>{t("Rule name")}<input className="input" required maxLength={80} value={c.name} onChange={(e) => set(i, { name: e.target.value })} /></label>
            <label className="muted">{t("Applies to")}
              <select className="input" value={c.scope} onChange={(e) => set(i, { scope: e.target.value as ContentRule["scope"] })}>
                <option value="external">{t("Mail to people outside the organization")}</option>
                <option value="all">{t("All outgoing mail")}</option>
              </select>
            </label>
            <button type="button" className="btn btn-ghost" onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 {...I} />{t("Remove")}</button>
          </div>
          <div className="row" style={{ flexWrap: "wrap" }}>
            {DETECTORS.map(([k, label]) => (
              <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={c.detectors.includes(k)}
                onChange={(e) => set(i, { detectors: e.target.checked ? [...c.detectors, k] : c.detectors.filter((d) => d !== k) })} />{t(label)}</label>
            ))}
          </div>
          <label className="muted">{t("Words or phrases (separate with commas; whole words, any case)")}
            <input className="input" value={c.keywords.join(", ")} placeholder={t("confidential, project falcon")}
              onChange={(e) => set(i, { keywords: e.target.value.split(",").map((s) => s.trimStart()).filter((s, j, a) => s || j === a.length - 1) })}
              onBlur={(e) => set(i, { keywords: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
          </label>
        </div>
      ))}
      {value.length < 50 && <div className="row"><button type="button" className="btn" onClick={() => onChange([...value, { name: t("Sensitive data"), detectors: ["credit_card"], keywords: [], scope: "external" }])}><Ban {...I} />{t("Add content rule")}</button></div>}
    </div>
  );
}

function PolicyDetail({ id, defaultId, onBack, onDeleted }: { id: string; defaultId: string; onBack: () => void; onDeleted: () => void }) {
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
  }, [id]);
  useEffect(load, [load]);
  const dirty = p && edit ? JSON.stringify({ name: p.name, description: p.description, rules: p.rules }) !== JSON.stringify(edit) || extText !== p.rules.blockedExtensions.join(", ") : false;
  useAdminDirty(dirty);
  if (loadErr && (!p || !edit)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!p || !edit) return <LoadingMail />;
  const r = edit.rules;
  const setRules = (patch: Partial<Rules>) => setEdit({ ...edit, rules: { ...r, ...patch } });
  const run = async (fn: () => Promise<unknown>, ok: string, after?: () => void) => { try { await fn(); toast({ text: ok }); if (after) after(); else load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };

  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true);
    const rules = { ...r, blockedExtensions: splitList(extText), contentRules: (r.contentRules ?? []).map((c) => ({ ...c, keywords: c.keywords.map((k) => k.trim()).filter((k) => k.length >= 2) })) };
    await run(() => api(`admin/mail-policies/${p!.id}`, { method: "PATCH", body: { name: edit!.name, description: edit!.description, rules } }), t("Policy saved"));
    setBusy(false);
  }

  return (
    <div className="admin-page">
      <div className="row"><button className="btn btn-ghost" onClick={onBack}><ArrowLeft {...I} />{t("All policies")}</button></div>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div><h2>{p.name}{p.isDefault && <span className="tag-pill" style={{ marginLeft: 8 }}>{t("Default policy")}</span>}</h2>{p.description && <div className="muted">{p.description}</div>}</div>
        {!p.isDefault && (
          <div className="row">
            <button className="btn" onClick={async () => { if (await askConfirm(t("Make {name} the default policy? Everyone without another policy will follow it.", { name: p.name }), { ok: "Make default" })) void run(() => api(`admin/mail-policies/${p.id}/default`, { method: "POST" }), t("Default policy changed")); }}><Star {...I} />{t("Make default")}</button>
            <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete {name}? Its users will follow the default policy.", { name: p.name }), { ok: "Delete", danger: true })) void run(() => api(`admin/mail-policies/${p.id}`, { method: "DELETE" }), t("Policy deleted"), onDeleted); }}><Trash2 {...I} />{t("Delete")}</button>
          </div>
        )}
      </div>

      <form style={{ display: "grid", gap: 14 }} onSubmit={save}>
        <div className="admin-card">
          <label className="muted">{t("Policy name")}<input className="input" required value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
          <label className="muted">{t("Description")}<input className="input" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{t("Email restrictions")}</h3>
          <ScopeEditor label={t("Who people can send mail to")} value={r.sending} onChange={(sending) => setRules({ sending })} />
          <ScopeEditor label={t("Who people can receive mail from")} value={r.receiving} onChange={(receiving) => setRules({ receiving })} />
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Mail from outside senders who are not allowed is refused and returned to them. Automatic replies, forwards and invitations follow the sending rule too.")}</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{t("Sending limits")}</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">{t("Recipients per message")}<input className="input" type="number" min={1} max={500} required value={r.maxRecipients} onChange={(e) => setRules({ maxRecipients: Number(e.target.value) })} /></label>
            <label className="muted">{t("Messages per hour")}<input className="input" type="number" min={1} placeholder={t("No limit")} value={r.hourlyLimit ?? ""} onChange={(e) => setRules({ hourlyLimit: numOrNull(e.target.value) })} /></label>
            <label className="muted">{t("Messages per day")}<input className="input" type="number" min={1} placeholder={t("No limit")} value={r.dailyLimit ?? ""} onChange={(e) => setRules({ dailyLimit: numOrNull(e.target.value) })} /></label>
          </div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{t("Attachments")}</h3>
          <label className="muted">{t("Largest total attachment size for outgoing mail, in MB")}<input className="input" type="number" min={1} max={100} placeholder={t("No limit")} value={r.maxAttachmentMb ?? ""} onChange={(e) => setRules({ maxAttachmentMb: numOrNull(e.target.value) })} style={{ maxWidth: 200 }} /></label>
          <label className="muted">{t("Blocked file types, sent or received (separate with commas)")}
            <input className="input" value={extText} placeholder="exe, bat, js" onChange={(e) => setExtText(e.target.value)} />
          </label>
          <div className="row"><button type="button" className="btn" onClick={() => setExtText([...new Set([...splitList(extText).map((x) => x.replace(/^\./, "").toLowerCase()), ...RISKY])].join(", "))}><Ban {...I} />{t("Add common risky file types")}</button></div>
        </div>

        <ContentRules value={r.contentRules ?? []} onChange={(contentRules) => setRules({ contentRules })} />

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{t("Forwarding")}</h3>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.externalForwarding} onChange={(e) => setRules({ externalForwarding: e.target.checked })} />{t("Allow automatic forwarding to addresses outside the organization")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.publicLinks !== false} onChange={(e) => setRules({ publicLinks: e.target.checked })} />{t("Allow message links that anyone can open without signing in")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.externalAccounts !== false} onChange={(e) => setRules({ externalAccounts: e.target.checked })} />{t("Allow people to connect outside mail accounts (such as Gmail) and fetch their mail")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.sendMailAs !== false} onChange={(e) => setRules({ sendMailAs: e.target.checked })} />{t("Allow people to send as outside addresses they own (Send mail as)")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.imapAccess !== false} onChange={(e) => setRules({ imapAccess: e.target.checked })} />{t("Allow mail apps over IMAP (Outlook, Apple Mail, phones), including sending through SMTP")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={r.popAccess !== false} onChange={(e) => setRules({ popAccess: e.target.checked })} />{t("Allow mail apps to download mail over POP")}</label>
          <div className="muted" style={{ fontSize: 11.5 }}>{t("When this is off, filters that forward mail automatically only forward to people in the organization.")}</div>
        </div>

        <SettingsAccessCard value={r.settingsAccess ?? {}} onChange={(settingsAccess) => setRules({ settingsAccess })} />
        <AppsCard value={r.hiddenApps ?? []} onChange={(hiddenApps) => setRules({ hiddenApps })} />

        <div className="row" style={{ justifyContent: "flex-end" }}>{dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}<button className="btn btn-primary" disabled={busy}><CheckCircle2 {...I} />{t("Save policy")}</button></div>
      </form>

      <div className="row" style={{ justifyContent: "space-between" }}><h3>{t("Users ({n})", { n: p.users.length })}</h3><button className="btn" onClick={() => setAssigning(true)}><UserPlus {...I} />{t("Assign users")}</button></div>
      {p.isDefault && <div className="muted" style={{ fontSize: 11.5 }}>{t("Everyone who has not been given another policy follows this one.")}</div>}
      {p.users.length === 0 ? <EmptyState compact text={t("No one follows this policy yet.")} /> : (
        <TableScroll><table className="table"><tbody>
          {p.users.map((u) => (
            <tr key={u.mailboxId}>
              <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.address}</div></td>
              <td style={{ width: 1 }}>{!p.isDefault && defaultId && <button className="btn" onClick={() => void run(() => api(`admin/mail-policies/${defaultId}/assign`, { body: { mailboxIds: [u.mailboxId] } }), t("{name} now follows the default policy", { name: u.displayName }))}>{t("Move to default")}</button>}</td>
            </tr>
          ))}
        </tbody></table></TableScroll>
      )}
      {assigning && <AssignModal people={people} exclude={new Set(p.users.map((u) => u.mailboxId))} policyName={p.name} onClose={() => setAssigning(false)}
        onAssign={(ids) => void run(() => api(`admin/mail-policies/${p.id}/assign`, { body: { mailboxIds: ids } }), t(ids.length === 1 ? "Assigned {n} user" : "Assigned {n} users", { n: ids.length })).then(() => setAssigning(false))} />}
    </div>
  );
}

function AssignModal({ people, exclude, policyName, onClose, onAssign }: { people: ReturnType<typeof usePeople>; exclude: Set<string>; policyName: string; onClose: () => void; onAssign: (ids: string[]) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useAdminDirty(selected.size > 0);
  return (
    <Modal title={t("Assign users to {name}", { name: policyName })} onClose={onClose} dirty={selected.size > 0}>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Each person follows one policy. Assigning someone here moves them from their current policy.")}</div>
      <PeoplePicker people={people} exclude={exclude} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onAssign([...selected])}><UserPlus {...I} />{selected.size ? t("Assign {n}", { n: selected.size }) : t("Assign")}</button>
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
  const [tab, setTab] = useState<"settings" | "lists" | "quarantine" | "reported">("settings");
  const [data, setData] = useState<{ settings: SpamSettings; lists: ListEntry[]; quarantined: number; learning: { spam: number; ham: number; active: boolean; needed: number } } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof data>>("admin/spam").then(setData, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  if (loadErr && (!data)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!data) return <LoadingMail />;
  return (
    <div className="admin-page">
      <h2>{t("Spam control")}</h2>
      <div className="muted">{t("These settings apply to all mail arriving in the organization. People can still keep their own allowed and blocked senders in their mail settings.")}</div>
      <div className="seg" style={{ alignSelf: "flex-start" }}>
        <button className={tab === "settings" ? "on" : ""} aria-pressed={tab === "settings"} onClick={() => setTab("settings")}>{t("Settings")}</button>
        <button className={tab === "lists" ? "on" : ""} aria-pressed={tab === "lists"} onClick={() => void confirmLeave().then((ok) => { if (ok) setTab("lists"); })}>{t("Allowed and blocked senders")}</button>
        <button className={tab === "quarantine" ? "on" : ""} aria-pressed={tab === "quarantine"} onClick={() => void confirmLeave().then((ok) => { if (ok) setTab("quarantine"); })}>{t("Quarantine")}{data.quarantined ? ` (${data.quarantined})` : ""}</button>
        <button className={tab === "reported" ? "on" : ""} aria-pressed={tab === "reported"} onClick={() => void confirmLeave().then((ok) => { if (ok) setTab("reported"); })}>{t("Reported phishing")}</button>
      </div>
      {tab === "settings" && <SpamSettingsForm settings={data.settings} onSaved={load} />}
      {tab === "settings" && (
        <div className="admin-card">
          <strong>{t("Learned filter")}</strong>
          <div className="muted" style={{ fontSize: 12.5 }}>{t("Learns from people marking mail as spam or not spam, and adds its estimate to each new message's score. It starts once it has learned from {n} of each.", { n: data.learning.needed })}</div>
          <div>{t("Learned from {spam} spam and {ham} wanted messages.", { spam: data.learning.spam, ham: data.learning.ham })} <span className={data.learning.active ? "ok" : "muted"}>{data.learning.active ? t("Active") : t("Still learning")}</span></div>
          <div className="row"><button className="btn" onClick={async () => {
            if (!(await askConfirm(t("Forget everything the filter learned? It starts learning again from new choices."), { ok: t("Start over"), danger: true }))) return;
            try { await api("admin/spam/learning/reset", { method: "POST" }); toast({ text: t("The filter starts over") }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
          }}>{t("Start over")}</button></div>
        </div>
      )}
      {tab === "lists" && <SenderLists entries={data.lists} onChanged={load} />}
      {tab === "quarantine" && <QuarantineList onChanged={load} />}
      {tab === "reported" && <PhishingReports onChanged={load} />}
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
      <h3 style={{ margin: 0 }}>{t("Trusted forwarders (ARC)")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>
        {t("Forwarding services and mailing lists often change messages, which makes them fail SPF, DKIM and DMARC even when the original sender was genuine. If the message carries a valid ARC seal from a forwarder listed here, and that forwarder saw it pass DMARC, those failures are ignored. Only add services you trust: they can vouch for any sender.")}
      </div>
      {list.length > 0 && (
        <table className="table"><tbody>
          {list.map((d) => (
            <tr key={d}><td>{d}</td><td style={{ width: 1 }}><button type="button" className="icon-btn sm" title={t("Remove")} aria-label={t("Remove {name}", { name: d })} onClick={() => onChange(list.filter((x) => x !== d))}><Trash2 {...I} /></button></td></tr>
          ))}
        </tbody></table>
      )}
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input className="input" placeholder={t("Forwarder domain, e.g. lists.example.org")} value={draft} onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(draft); } }} style={{ minWidth: 260 }} />
        <button type="button" className="btn" disabled={!draft.trim()} onClick={() => add(draft)}><Plus {...I} />{t("Add")}</button>
      </div>
      {suggestions.length > 0 && (
        <div className="row muted" style={{ flexWrap: "wrap", fontSize: 11.5, gap: 6 }}>
          {t("Common:")}{suggestions.map(([d, label]) => <button key={d} type="button" className="btn" onClick={() => add(d)} title={t(label)}><Plus {...I} />{d}</button>)}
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
  useAdminDirty(dirty);
  return (
    <form style={{ display: "grid", gap: 14 }} onSubmit={async (e) => {
      e.preventDefault(); setBusy(true);
      try { await api("admin/spam", { method: "PATCH", body: s }); toast({ text: t("Spam settings saved") }); onSaved(); } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
    }}>
      <div className="admin-card">
        <h3 style={{ margin: 0 }}>{t("Spam sensitivity")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Each message gets a spam score from its content and sender checks. Mail at or above this score goes to the recipient's Spam folder. A lower number catches more spam but may catch some real mail too.")}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div className="seg">{LEVELS.map(([l, v]) => <button key={l} type="button" className={s.threshold === v ? "on" : ""} onClick={() => setS({ ...s, threshold: v })}>{t(l)}</button>)}</div>
          <label className="row muted" style={{ display: "flex" }}>{t("Score")}<input className="input" type="number" min={1} max={30} step={0.5} value={s.threshold} onChange={(e) => setS({ ...s, threshold: Number(e.target.value) })} style={{ width: 90 }} /></label>
        </div>
      </div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>{t("Very high spam scores")}</h3>
        <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
          <label className="muted">{t("When the score reaches")}<input className="input" type="number" min={2} max={100} step={0.5} value={s.highScore} onChange={(e) => setS({ ...s, highScore: Number(e.target.value) })} style={{ width: 110 }} /></label>
          <label className="muted">{t("Then")}<select className="input" value={s.highScoreAction} onChange={(e) => setS({ ...s, highScoreAction: e.target.value as SpamSettings["highScoreAction"] })}>
            {(Object.keys(HIGH) as SpamSettings["highScoreAction"][]).map((k) => <option key={k} value={k}>{t(HIGH[k])}</option>)}</select></label>
        </div>
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={Boolean(s.quarantineDigest)} onChange={(e) => setS({ ...s, quarantineDigest: e.target.checked })} />
          {t("Send people a daily digest of mail held in quarantine for them (sender, subject and time, at most once a day)")}</label>
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={s.senderLogos !== false} onChange={(e) => setS({ ...s, senderLogos: e.target.checked })} />
          {t("Show senders' brand logos (BIMI) on mail that passed DMARC for a domain that enforces it (never in Spam; mark certificates aren't checked)")}</label>
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={s.safeLinks !== false} onChange={(e) => setS({ ...s, safeLinks: e.target.checked })} />
          {t("Check links in received mail when they're clicked, and warn about spam and phishing sites (safe links)")}</label>
        {s.safeLinks !== false && <label className="row" style={{ fontSize: 12.5, paddingLeft: 24 }}><input type="checkbox" checked={s.safeLinksAllowContinue !== false} onChange={(e) => setS({ ...s, safeLinksAllowContinue: e.target.checked })} />
          {t("Let people open a link anyway after the warning")}</label>}
        <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" checked={s.externalTag !== false} onChange={(e) => setS({ ...s, externalTag: e.target.checked })} />
          {t("Tag received mail from outside the organization as External")}</label>
      </div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>{t("Sender authentication checks")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("SPF, DKIM and DMARC show whether a message really comes from the domain in its From address. A failed check often means the sender is forged. Stricter actions here also override people's personal allowed senders.")}</div>
        {([["spfFail", "When SPF fails"], ["dkimFail", "When DKIM fails"]] as const).map(([k, l]) => (
          <label key={k} className="muted">{t(l)}<select className="input" value={s[k]} onChange={(e) => setS({ ...s, [k]: e.target.value as AuthAction })}>
            {(Object.keys(AUTH) as AuthAction[]).map((a) => <option key={a} value={a}>{t(AUTH[a])}</option>)}</select></label>
        ))}
        <label className="muted">{t("When DMARC fails")}<select className="input" value={s.dmarcFail} onChange={(e) => setS({ ...s, dmarcFail: e.target.value as DmarcAction })}>
          {(Object.keys(DMARC) as DmarcAction[]).map((a) => <option key={a} value={a}>{t(DMARC[a])}</option>)}</select></label>
        {s.dmarcFail === "policy" && <div className="muted" style={{ fontSize: 11.5 }}>{t("Domains publish a DMARC policy saying what to do with mail that fails: p=reject is refused, p=quarantine goes to Spam, p=none only adds to the score. Mailing lists and forwarders that rewrite messages can fail DMARC; trust them below.")}</div>}
      </div>

      <TrustedForwarders list={s.trustedArcSealers} onChange={(trustedArcSealers) => setS({ ...s, trustedArcSealers })} />

      <div className="row" style={{ justifyContent: "flex-end" }}>
        {dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}
        <button type="button" className="btn" disabled={!dirty} onClick={() => setS(settings)}>{t("Discard changes")}</button>
        <button className="btn btn-primary" disabled={!dirty || busy}><CheckCircle2 {...I} />{t("Save settings")}</button>
      </div>
    </form>
  );
}

function SenderLists({ entries, onChanged }: { entries: ListEntry[]; onChanged: () => void }) {
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <ListCard list="allow" title={t("Allowed senders")} hint={t("Mail from these senders skips spam filtering and always arrives in the inbox.")} entries={entries.filter((e) => e.list === "allow")} onChanged={onChanged} />
      <ListCard list="block" title={t("Blocked senders")} hint={t("Mail from these senders is refused for everyone in the organization.")} entries={entries.filter((e) => e.list === "block")} onChanged={onChanged} />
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
      <div className="row" style={{ justifyContent: "space-between" }}><h3 style={{ margin: 0 }}>{title} ({entries.length})</h3>{entries.length > 8 && <input className="input" placeholder={t("Search")} value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 220 }} />}</div>
      <div className="muted" style={{ fontSize: 11.5 }}>{hint} {t("A domain also covers its subdomains.")}</div>
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
        e.preventDefault(); setError(null);
        try { await api("admin/spam/lists", { body: { list, value, note } }); setValue(""); setNote(""); toast({ text: list === "allow" ? t("Added to allowed senders") : t("Added to blocked senders") }); onChanged(); } catch (err) { setError(errText(err)); }
      }}>
        <input className="input" required placeholder={t("Address, domain or IP address")} value={value} onChange={(e) => setValue(e.target.value)} style={{ flex: "2 1 220px" }} />
        <input className="input" placeholder={t("Note (optional)")} value={note} onChange={(e) => setNote(e.target.value)} style={{ flex: "1 1 160px" }} />
        <button className="btn"><Plus {...I} />{t("Add")}</button>
      </form>
      {error && <div className="error">{error}</div>}
      {shown.length > 0 && (
        <TableScroll><table className="table"><tbody>
          {shown.map((e) => (
            <tr key={e.id}>
              <td>{e.value}</td><td className="muted">{t(KIND[e.kind])}</td><td className="muted">{e.note}</td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title={t("Remove")} aria-label={t("Remove {name}", { name: e.value })} onClick={async () => {
                if (!await askConfirm(list === "allow" ? t("Remove {name} from the allowed senders? Their mail goes through spam filtering again.", { name: e.value }) : t("Remove {name} from the blocked senders? Their mail can arrive again.", { name: e.value }), { ok: "Remove", danger: true })) return;
                void api(`admin/spam/lists/${e.id}`, { method: "DELETE" }).then(() => { toast({ text: t("Removed {value}", { value: e.value }) }); onChanged(); }, (err) => toast({ text: errText(err), kind: "error" }));
              }}><Trash2 {...I} /></button></td>
            </tr>
          ))}
        </tbody></table></TableScroll>
      )}
    </div>
  );
}

function QuarantineList({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const [rows, setRows] = useState<Quarantined[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Quarantined | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // While a bulk action runs: how many of how many are done (row actions wait for it).
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const bulkBusy = bulkProgress !== null;
  const load = useCallback(() => { setError(null); void api<Quarantined[]>("admin/quarantine").then((r) => { setRows(r); setSelected((s) => new Set(r.filter((x) => s.has(x.id)).map((x) => x.id))); }, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  const { rows: pageRows, pager } = usePaged(rows ?? [], "quarantine");
  const allOnPage = pageRows.length > 0 && pageRows.every((q) => selected.has(q.id));
  const offPage = selected.size - pageRows.filter((q) => selected.has(q.id)).length;
  /** Release or delete every selected message, one request each (there is no bulk endpoint). */
  const bulk = async (kind: "release" | "delete") => {
    const list = (rows ?? []).filter((q) => selected.has(q.id));
    if (!list.length || bulkBusy) return;
    if (kind === "delete" && !await askConfirm(t(list.length === 1 ? "Delete {n} message? It cannot be recovered." : "Delete {n} messages? They cannot be recovered.", { n: list.length }), { ok: "Delete", danger: true })) return;
    setBulkProgress({ done: 0, total: list.length });
    let ok = 0;
    const failedIds: string[] = [];
    for (const q of list) {
      try {
        if (kind === "delete") await api(`admin/quarantine/${q.id}`, { method: "DELETE" });
        else await api(`admin/quarantine/${q.id}/release`, { body: { allowSender: false } });
        ok++;
      } catch { failedIds.push(q.id); }
      setBulkProgress({ done: ok + failedIds.length, total: list.length });
    }
    setBulkProgress(null);
    // Only the messages that failed stay selected, so trying again covers just those.
    setSelected(new Set(failedIds));
    const failed = failedIds.length;
    toast(failed
      ? { text: t(failed === 1 ? "{ok} done, {failed} failed. The failed message is still selected; try it again." : "{ok} done, {failed} failed. The failed messages are still selected; try them again.", { ok, failed }), kind: "error" }
      : { text: kind === "delete" ? t(ok === 1 ? "{n} message deleted" : "{n} messages deleted", { n: ok }) : t(ok === 1 ? "{n} message released" : "{n} messages released", { n: ok }) });
    load(); onChanged();
  };
  const act = async (q: Quarantined, kind: "release" | "allow" | "delete") => {
    try {
      if (kind === "delete") { await api(`admin/quarantine/${q.id}`, { method: "DELETE" }); toast({ text: t("Message deleted") }); }
      else {
        const r = await api<{ status: string }>(`admin/quarantine/${q.id}/release`, { body: { allowSender: kind === "allow" } });
        toast({ text: r.status === "delivered" || r.status === "duplicate" ? t("Delivered to {address}", { address: q.recipient }) : t("Released, but delivery was refused ({status})", { status: r.status.replace("_", " ") }) });
      }
      setOpen(null); load(); onChanged();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const actions = (q: Quarantined) => [
    { label: t("Release to inbox"), onClick: () => void act(q, "release") },
    ...(q.fromAddress ? [{ label: t("Release and allow {address}", { address: q.fromAddress }), onClick: () => void act(q, "allow") }] : []),
    { divider: true, label: "" },
    { label: t("Delete"), danger: true, onClick: async () => { if (await askConfirm(t("Delete this message? It cannot be recovered."), { ok: "Delete", danger: true })) void act(q, "delete"); } },
  ];
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Messages held by spam control wait here and are not shown to the recipient. Release a message to deliver it, or delete it.")}</div>
        <button className="btn" disabled={bulkBusy} onClick={load}><RefreshCw {...I} />{t("Refresh")}</button>
      </div>
      {/* Screen readers hear the start of a bulk action (its text stays the same while it runs) and, from the toast, how it ended; not every item. */}
      <span className="sr-only" role="status">{bulkProgress ? t("Working… {done} of {total}", { done: 0, total: bulkProgress.total }) : ""}</span>
      {error ? <LoadError error={error} onRetry={load} what="the quarantine" /> : !rows ? <LoadingMail /> : rows.length === 0 ? <EmptyState text={t("No messages in quarantine.")} /> : (
        <>
        {selected.size > 0 && (
          <div className="row admin-bulkbar" role="region" aria-label={t("Selected messages")}>
            <span>{bulkProgress ? t("Working… {done} of {total}", { done: bulkProgress.done, total: bulkProgress.total })
              : offPage > 0 ? t("{n} selected ({k} on other pages)", { n: selected.size, k: offPage }) : t("{n} selected", { n: selected.size })}</span>
            <button className="btn btn-primary" disabled={bulkBusy} onClick={() => void bulk("release")}><ShieldCheck {...I} />{t("Release to inbox")}</button>
            <button className="btn btn-danger" disabled={bulkBusy} onClick={() => void bulk("delete")}><Trash2 {...I} />{t("Delete")}</button>
            <button className="btn btn-ghost" disabled={bulkBusy} onClick={() => setSelected(new Set())}>{t("Clear selection")}</button>
          </div>
        )}
        <TableScroll><table className="table">
          <thead><tr><th style={{ width: 1 }}><input type="checkbox" className="check" aria-label={t("Select all on this page")} checked={allOnPage} disabled={bulkBusy} onChange={(e) => setSelected((s) => { const n = new Set(s); for (const q of pageRows) { if (e.target.checked) n.add(q.id); else n.delete(q.id); } return n; })} /></th><th>{t("From")}</th><th>{t("To")}</th><th>{t("Subject")}</th><th>{t("Reason")}</th><th>{t("Received")}</th><th /></tr></thead>
          <tbody>
            {pageRows.map((q) => (
              <tr key={q.id}>
                <td><input type="checkbox" className="check" aria-label={t("Select {subject}", { subject: q.subject || t("(no subject)") })} checked={selected.has(q.id)} disabled={bulkBusy} onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(q.id)) n.delete(q.id); else n.add(q.id); return n; })} /></td>
                <td><div>{q.fromName ?? q.fromAddress ?? t("Unknown sender")}</div>{q.fromName && <div className="muted" style={{ fontSize: 11.5 }}>{q.fromAddress}</div>}</td>
                <td className="muted">{q.recipient}</td>
                <td><button className="link-btn" style={{ textAlign: "left" }} disabled={bulkBusy} onClick={() => setOpen(q)}>{q.subject || t("(no subject)")}</button></td>
                <td className="muted" style={{ fontSize: 11.5, maxWidth: 260 }}>{q.reason}</td>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{when(q.createdAt)}</td>
                <td style={{ width: 1 }}><button className="btn" disabled={bulkBusy} onClick={(e) => menu.openAt(e.currentTarget, actions(q))}>{t("Manage")}</button></td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
        {pager}
        </>
      )}
      {open && (
        <Modal title={open.subject || t("(no subject)")} onClose={() => setOpen(null)}>
          <table className="table"><tbody>
            <tr><td className="muted">{t("From")}</td><td>{open.fromName ? `${open.fromName} <${open.fromAddress}>` : open.fromAddress}</td></tr>
            <tr><td className="muted">{t("To")}</td><td>{open.recipientName} &lt;{open.recipient}&gt;</td></tr>
            <tr><td className="muted">{t("Received")}</td><td>{when(open.createdAt)}{open.remoteIp && <span className="muted"> {t("from {ip}", { ip: open.remoteIp })}</span>}</td></tr>
            <tr><td className="muted">{t("Size")}</td><td>{formatSize(open.sizeBytes)}</td></tr>
            <tr><td className="muted">{t("Why it was held")}</td><td>{open.reason}{open.score !== null && open.score < 100 && <span className="muted"> {t("(score {score})", { score: open.score })}</span>}</td></tr>
          </tbody></table>
          {open.snippet && <div className="admin-card muted" style={{ whiteSpace: "pre-wrap" }}>{open.snippet}</div>}
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Only a short preview is shown, so links and images in the message stay inactive.")}</div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete this message? It cannot be recovered."), { ok: "Delete", danger: true })) void act(open, "delete"); }}><Trash2 {...I} />{t("Delete")}</button>
            <button className="btn btn-primary" onClick={() => void act(open, "release")}><ShieldCheck {...I} />{t("Release to inbox")}</button>
          </div>
        </Modal>
      )}
      {menu.node}
    </div>
  );
}
