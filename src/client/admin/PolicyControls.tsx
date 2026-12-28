"use client";
/**
 * Admin console → Mail policies, the added controls:
 *  - in a policy: which personal settings its people can change (or only see, or not see), and which apps they get;
 *  - for the organization: mail rules (conditions on sender, recipient or subject, and an action) with a test, and
 *    encrypted delivery (domains mail must reach, or come from, over TLS).
 * Server: admin/policies.ts (policy rules), admin/policy-controls.ts (mail rules, encrypted delivery).
 */
import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, FlaskConical, Lock, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { LoadingMail, useToast } from "../mail/ui";
import { errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { useAdminDirty } from "./dirty";
import { EmptyState } from "./EmptyState";
import { t } from "../i18n";

const I = { size: 16, strokeWidth: 1.6 } as const;

// ================================================================ in a policy: settings and apps
export type SettingMode = "open" | "locked" | "hidden";
export type SettingArea = "forwarding" | "autoReply" | "filters" | "signatures" | "mailApps" | "appPasswords" | "delegation";
export type ManagedApp = "chat" | "streams" | "calendar" | "contacts" | "tasks" | "notes" | "bookmarks";
export type SettingsAccess = Partial<Record<SettingArea, SettingMode>>;

const AREAS: [SettingArea, string, string][] = [
  ["forwarding", "Forwarding", "Forwarding all incoming mail to another address"],
  ["autoReply", "Vacation reply", "Automatic replies while away"],
  ["filters", "Filters", "Filters, including scripts from mail apps (ManageSieve)"],
  ["signatures", "Signatures", "Personal signatures"],
  ["mailApps", "Mail app access", "Turning IMAP, POP and Exchange ActiveSync access on or off"],
  ["appPasswords", "App passwords", "Creating app passwords (revoking one stays possible)"],
  ["delegation", "Delegation", "Letting other people read or send from one's mailbox"],
];
const MODES: [SettingMode, string][] = [["open", "Users can change"], ["locked", "Locked (visible, read-only)"], ["hidden", "Hidden"]];
const APPS: [ManagedApp, string][] = [["chat", "Chat"], ["streams", "Streams"], ["calendar", "Calendar"], ["contacts", "Contacts"], ["tasks", "ToDo"], ["notes", "Notes"], ["bookmarks", "Bookmarks"]];

/** Short labels for the policy list (PoliciesSpam.tsx summary). */
export function controlsSummary(r: { settingsAccess?: SettingsAccess; hiddenApps?: ManagedApp[] }): string[] {
  const out: string[] = [];
  const managed = AREAS.filter(([k]) => (r.settingsAccess?.[k] ?? "open") !== "open").length;
  if (managed) out.push(t(managed === 1 ? "{n} managed setting" : "{n} managed settings", { n: managed }));
  const hidden = r.hiddenApps?.length ?? 0;
  if (hidden) out.push(t(hidden === 1 ? "{n} app turned off" : "{n} apps turned off", { n: hidden }));
  return out;
}

export function SettingsAccessCard({ value, onChange }: { value: SettingsAccess; onChange: (v: SettingsAccess) => void }) {
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>{t("Settings people can change")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Locked settings are shown read-only with “Managed by your administrator”; hidden ones aren't shown. Either way the server refuses changes to them, including from mail apps.")}</div>
      <div style={{ display: "grid", gap: 8 }}>
        {AREAS.map(([k, label, help]) => (
          <div key={k} className="row" style={{ flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid var(--border)", paddingTop: 8 }}>
            <div style={{ minWidth: 200, flex: 1 }}><div>{t(label)}</div><div className="muted" style={{ fontSize: 11.5 }}>{t(help)}</div></div>
            <select className="input" style={{ maxWidth: 260 }} aria-label={t(label)} value={value[k] ?? "open"} onChange={(e) => onChange({ ...value, [k]: e.target.value as SettingMode })}>
              {MODES.map(([m, l]) => <option key={m} value={m}>{t(l)}</option>)}
            </select>
          </div>
        ))}
      </div>
    </div>
  );
}

export function AppsCard({ value, onChange }: { value: ManagedApp[]; onChange: (v: ManagedApp[]) => void }) {
  return (
    <fieldset className="admin-card" style={{ margin: 0 }}>
      <legend style={{ padding: 0 }}><h3 style={{ margin: 0 }}>{t("Apps")}</h3></legend>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Apps that are off disappear from the app switcher, and their data can't be opened (on the web, in mail apps or over CalDAV and CardDAV). For the whole organization, change the default policy; for a team, give its group a policy (Groups → a group → Policies).")}</div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        {APPS.map(([k, label]) => (
          <label key={k} className="row" style={{ display: "flex" }}>
            <input type="checkbox" className="check" checked={!value.includes(k)} onChange={(e) => onChange(e.target.checked ? value.filter((a) => a !== k) : [...value, k])} />{t(label)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// ================================================================ organization: mail rules
type Field = "sender" | "recipient" | "subject";
type Op = "is" | "contains" | "domain" | "matches";
type Condition = { field: Field; op: Op; value: string };
type Action =
  | { type: "reject"; message: string } | { type: "quarantine" } | { type: "tag"; tag: string }
  | { type: "header"; name: string; value: string } | { type: "redirect"; address: string } | { type: "bcc"; address: string };
type Rule = { id?: string; name: string; enabled: boolean; direction: "inbound" | "outbound" | "both"; match: "all" | "any"; conditions: Condition[]; action: Action };
type TestResult = { matched: { id: string; name: string; action: Action["type"] }[]; result: "reject" | "quarantine" | "redirect" | "deliver"; rejectMessage: string | null; redirectTo: string | null; tags: string[]; headers: [string, string][]; bcc: string[] };

const FIELDS: [Field, string][] = [["sender", "Sender"], ["recipient", "Recipient"], ["subject", "Subject"]];
const OPS: [Op, string][] = [["is", "is"], ["contains", "contains"], ["domain", "is on the domain"], ["matches", "matches the pattern"]];
const DIRECTIONS: [Rule["direction"], string][] = [["inbound", "Incoming mail"], ["outbound", "Outgoing mail"], ["both", "Incoming and outgoing mail"]];
const ACTIONS: [Action["type"], string][] = [
  ["reject", "Refuse the message"], ["quarantine", "Hold in quarantine"], ["tag", "Add a tag"], ["header", "Add a header"],
  ["redirect", "Deliver to a different mailbox instead"], ["bcc", "Send a copy to a compliance address"],
];
const blankAction = (type: Action["type"]): Action => type === "reject" ? { type, message: "" } : type === "quarantine" ? { type } : type === "tag" ? { type, tag: "" }
  : type === "header" ? { type, name: "X-", value: "" } : { type, address: "" };

function RuleEditor({ rule, index, count, onChange, onMove, onRemove }: { rule: Rule; index: number; count: number; onChange: (r: Rule) => void; onMove: (d: -1 | 1) => void; onRemove: () => void }) {
  const set = (patch: Partial<Rule>) => onChange({ ...rule, ...patch });
  const setCond = (i: number, patch: Partial<Condition>) => set({ conditions: rule.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const a = rule.action;
  const n = index + 1;
  return (
    <div className="admin-card" role="group" aria-label={t("Rule {n}: {name}", { n, name: rule.name || t("Untitled") })}>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
        <span className="tag-pill" title={t("Order")}>{n}</span>
        <label className="muted" style={{ flex: 1, minWidth: 180 }}>{t("Rule name")}<input className="input" required maxLength={80} value={rule.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={rule.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{t("On")}</label>
        <button type="button" className="icon-btn sm" title={t("Move up")} aria-label={t("Move up")} disabled={index === 0} onClick={() => onMove(-1)}><ArrowUp {...I} /></button>
        <button type="button" className="icon-btn sm" title={t("Move down")} aria-label={t("Move down")} disabled={index === count - 1} onClick={() => onMove(1)}><ArrowDown {...I} /></button>
        <button type="button" className="btn btn-ghost" onClick={onRemove}><Trash2 {...I} />{t("Remove")}</button>
      </div>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
        <label className="muted">{t("Applies to")}
          <select className="input" value={rule.direction} onChange={(e) => {
            const direction = e.target.value as Rule["direction"];
            set({ direction, action: direction !== "inbound" && a.type === "quarantine" ? blankAction("reject") : a });
          }}>{DIRECTIONS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>
        </label>
        <label className="muted">{t("When")}
          <select className="input" value={rule.match} onChange={(e) => set({ match: e.target.value as Rule["match"] })}>
            <option value="all">{t("All conditions match")}</option><option value="any">{t("Any condition matches")}</option>
          </select>
        </label>
      </div>
      {rule.conditions.map((c, i) => (
        <div key={i} className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
          <select className="input" aria-label={t("Condition {n}: what to check", { n: i + 1 })} value={c.field} onChange={(e) => {
            const field = e.target.value as Field;
            setCond(i, { field, op: field === "subject" && c.op === "domain" ? "contains" : c.op });
          }}>{FIELDS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>
          <select className="input" aria-label={t("Condition {n}: how to compare", { n: i + 1 })} value={c.op} onChange={(e) => setCond(i, { op: e.target.value as Op })}>
            {OPS.filter(([k]) => !(c.field === "subject" && k === "domain")).map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
          </select>
          <input className="input" style={{ flex: 1, minWidth: 180 }} required maxLength={300} aria-label={t("Condition {n}: value", { n: i + 1 })} value={c.value}
            placeholder={c.op === "domain" ? "example.com" : c.op === "matches" ? t("such as *invoice*") : c.field === "subject" ? t("Words in the subject") : "name@example.com"}
            onChange={(e) => setCond(i, { value: e.target.value })} />
          <button type="button" className="icon-btn sm" title={t("Remove condition")} aria-label={t("Remove condition")} disabled={rule.conditions.length === 1}
            onClick={() => set({ conditions: rule.conditions.filter((_, j) => j !== i) })}><Trash2 {...I} /></button>
        </div>
      ))}
      {rule.conditions.length < 10 && <div className="row"><button type="button" className="btn" onClick={() => set({ conditions: [...rule.conditions, { field: "subject", op: "contains", value: "" }] })}><Plus {...I} />{t("Add condition")}</button></div>}
      <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
        <label className="muted">{t("Then")}
          <select className="input" value={a.type} onChange={(e) => set({ action: blankAction(e.target.value as Action["type"]) })}>
            {ACTIONS.filter(([k]) => k !== "quarantine" || rule.direction === "inbound").map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}
          </select>
        </label>
        {a.type === "reject" && <label className="muted" style={{ flex: 1, minWidth: 220 }}>{t("Message for the sender (optional)")}<input className="input" maxLength={200} value={a.message} placeholder={t("Message refused by the organization's mail policy")} onChange={(e) => set({ action: { ...a, message: e.target.value } })} /></label>}
        {a.type === "tag" && <label className="muted">{t("Tag")}<input className="input" required maxLength={25} value={a.tag} onChange={(e) => set({ action: { ...a, tag: e.target.value } })} /></label>}
        {a.type === "header" && <>
          <label className="muted">{t("Header name")}<input className="input" required maxLength={60} pattern="[A-Za-z0-9-]+" value={a.name} onChange={(e) => set({ action: { ...a, name: e.target.value } })} /></label>
          <label className="muted" style={{ flex: 1, minWidth: 160 }}>{t("Value")}<input className="input" required maxLength={200} value={a.value} onChange={(e) => set({ action: { ...a, value: e.target.value } })} /></label>
        </>}
        {(a.type === "redirect" || a.type === "bcc") && <label className="muted" style={{ flex: 1, minWidth: 220 }}>{a.type === "redirect" ? t("Mailbox address in your organization") : t("Compliance address")}
          <input className="input" type="email" required maxLength={320} value={a.address} onChange={(e) => set({ action: { ...a, address: e.target.value } })} /></label>}
      </div>
    </div>
  );
}

function RuleTester({ rules }: { rules: Rule[] }) {
  const [f, setF] = useState({ direction: "inbound" as "inbound" | "outbound", sender: "", recipient: "", subject: "" });
  const [res, setRes] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const RESULT: Record<TestResult["result"], string> = { reject: "It would be refused.", quarantine: "It would be held in quarantine.", redirect: "It would be delivered to {address} instead.", deliver: "It would be delivered." };
  return (
    <form className="admin-card" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setError(null);
      try { setRes(await api<TestResult>("admin/mail-rules/test", { body: { ...f, rules } })); } catch (err) { setRes(null); setError(errText(err)); } finally { setBusy(false); }
    }}>
      <h3 style={{ margin: 0 }}>{t("Test the rules")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>{t("Would this message match? Uses the rules as they are on this page, saved or not. Nothing is sent or recorded.")}</div>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
        <label className="muted">{t("Direction")}<select className="input" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value as "inbound" | "outbound" })}>
          <option value="inbound">{t("Incoming mail")}</option><option value="outbound">{t("Outgoing mail")}</option></select></label>
        <label className="muted" style={{ flex: 1, minWidth: 180 }}>{t("Sender")}<input className="input" maxLength={320} value={f.sender} onChange={(e) => setF({ ...f, sender: e.target.value })} placeholder="someone@example.com" /></label>
        <label className="muted" style={{ flex: 1, minWidth: 180 }}>{t("Recipient")}<input className="input" maxLength={320} value={f.recipient} onChange={(e) => setF({ ...f, recipient: e.target.value })} placeholder="name@example.com" /></label>
      </div>
      <label className="muted">{t("Subject")}<input className="input" maxLength={998} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></label>
      <div className="row"><button className="btn" disabled={busy}><FlaskConical {...I} />{t("Test")}</button></div>
      {error && <div className="error" role="alert">{error}</div>}
      {res && (
        <div role="status" style={{ display: "grid", gap: 4 }}>
          <strong>{t(RESULT[res.result], { address: res.redirectTo ?? "" })}</strong>
          {res.matched.length === 0 ? <span className="muted">{t("No rule matches.")}</span>
            : <span>{t("Matching rules, in order:")} {res.matched.map((m) => m.name).join(", ")}</span>}
          {res.rejectMessage && <span className="muted">{t("Sender is told: {message}", { message: res.rejectMessage })}</span>}
          {res.tags.length > 0 && <span className="muted">{t("Tags: {list}", { list: res.tags.join(", ") })}</span>}
          {res.headers.length > 0 && <span className="muted">{t("Headers: {list}", { list: res.headers.map(([k, v]) => `${k}: ${v}`).join("; ") })}</span>}
          {res.bcc.length > 0 && <span className="muted">{t("Copies to: {list}", { list: res.bcc.join(", ") })}</span>}
        </div>
      )}
    </form>
  );
}

export function MailRulesSection() {
  const toast = useToast();
  const [saved, setSaved] = useState<Rule[] | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api<{ rules: Rule[] }>("admin/mail-rules").then((r) => { setLoadErr(null); setSaved(r.rules); setRules(r.rules); }, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  const dirty = saved !== null && JSON.stringify(saved) !== JSON.stringify(rules);
  useAdminDirty(dirty);
  if (loadErr && !saved) return <LoadError error={loadErr} onRetry={load} title="Couldn't load the mail rules." />;
  if (!saved) return <LoadingMail />;
  const move = (i: number, d: -1 | 1) => { const next = [...rules]; const [x] = next.splice(i, 1); next.splice(i + d, 0, x!); setRules(next); };
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div className="muted">{t("Rules for all mail of the organization, checked in order. A rule that refuses, holds or redirects a message ends the list; tags, headers and copies add up. Every match is written to the audit log.")}</div>
      <form style={{ display: "grid", gap: 14 }} onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { const r = await api<{ rules: Rule[] }>("admin/mail-rules", { method: "PUT", body: { rules } }); setSaved(r.rules); setRules(r.rules); toast({ text: t("Mail rules saved") }); }
        catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
      }}>
        {rules.length === 0 && <EmptyState compact text={t("No mail rules yet.")} />}
        {rules.map((r, i) => (
          <RuleEditor key={r.id ?? `new-${i}`} rule={r} index={i} count={rules.length} onChange={(next) => setRules(rules.map((x, j) => (j === i ? next : x)))}
            onMove={(d) => move(i, d)} onRemove={() => setRules(rules.filter((_, j) => j !== i))} />
        ))}
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={rules.length >= 100} onClick={() => setRules([...rules, { name: t("New rule"), enabled: true, direction: "inbound", match: "all", conditions: [{ field: "subject", op: "contains", value: "" }], action: blankAction("tag") }])}><Plus {...I} />{t("Add rule")}</button>
          <div className="row">{dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}<button className="btn btn-primary" disabled={busy || !dirty}><CheckCircle2 {...I} />{t("Save rules")}</button></div>
        </div>
      </form>
      <RuleTester rules={rules} />
    </div>
  );
}

// ================================================================ organization: encrypted delivery
type StrictTls = { outbound: { domain: string; verifyCertificate: boolean }[]; inbound: { domain: string }[] };

export function StrictTlsSection() {
  const toast = useToast();
  const [saved, setSaved] = useState<StrictTls | null>(null);
  const [v, setV] = useState<StrictTls>({ outbound: [], inbound: [] });
  const [out, setOut] = useState({ domain: "", verify: true });
  const [inb, setInb] = useState("");
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api<StrictTls>("admin/strict-tls").then((r) => { setLoadErr(null); setSaved(r); setV(r); }, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  const dirty = saved !== null && JSON.stringify(saved) !== JSON.stringify(v);
  useAdminDirty(dirty || Boolean(out.domain.trim() || inb.trim()));
  if (loadErr && !saved) return <LoadError error={loadErr} onRetry={load} title="Couldn't load the encrypted delivery settings." />;
  if (!saved) return <LoadingMail />;
  const clean = (s: string) => s.trim().toLowerCase().replace(/^@/, "");
  const save = async () => {
    setBusy(true);
    try { const r = await api<StrictTls>("admin/strict-tls", { method: "PUT", body: v }); setSaved(r); setV(r); toast({ text: t("Encrypted delivery saved") }); }
    catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div className="admin-card">
        <h3 style={{ margin: 0 }}><Lock {...I} /> {t("Outgoing: always encrypt mail to these domains")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Mail to these domains (and their subdomains) is never sent in plaintext. When the receiving server can't take it over TLS, delivery is retried, then given up and the sender gets a bounce saying why. Through a relay, the connection to the relay must be encrypted.")}</div>
        {v.outbound.length > 0 && (
          <table className="table"><thead><tr><th>{t("Domain")}</th><th>{t("Valid certificate required")}</th><th /></tr></thead><tbody>
            {v.outbound.map((e, i) => (
              <tr key={e.domain}>
                <td>{e.domain}</td>
                <td><input type="checkbox" className="check" aria-label={t("Valid certificate required for {domain}", { domain: e.domain })} checked={e.verifyCertificate} onChange={(ev) => setV({ ...v, outbound: v.outbound.map((x, j) => (j === i ? { ...x, verifyCertificate: ev.target.checked } : x)) })} /></td>
                <td style={{ width: 1 }}><button type="button" className="icon-btn sm" title={t("Remove {domain}", { domain: e.domain })} aria-label={t("Remove {domain}", { domain: e.domain })} onClick={() => setV({ ...v, outbound: v.outbound.filter((_, j) => j !== i) })}><Trash2 {...I} /></button></td>
              </tr>
            ))}
          </tbody></table>
        )}
        <form className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }} onSubmit={(e) => {
          e.preventDefault(); const d = clean(out.domain); if (!d) return;
          setV({ ...v, outbound: [...v.outbound.filter((x) => x.domain !== d), { domain: d, verifyCertificate: out.verify }] }); setOut({ domain: "", verify: out.verify });
        }}>
          <label className="muted" style={{ flex: 1, minWidth: 200 }}>{t("Recipient domain")}<input className="input" value={out.domain} placeholder="partner.example" onChange={(e) => setOut({ ...out, domain: e.target.value })} /></label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={out.verify} onChange={(e) => setOut({ ...out, verify: e.target.checked })} />{t("Require a valid certificate")}</label>
          <button className="btn"><Plus {...I} />{t("Add")}</button>
        </form>
      </div>
      <div className="admin-card">
        <h3 style={{ margin: 0 }}><Lock {...I} /> {t("Incoming: only accept encrypted mail from these domains")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Mail from these sender domains (the envelope sender, and subdomains) that arrives without TLS is refused with “530 Must issue a STARTTLS command first”, so the sending server keeps it.")}</div>
        {v.inbound.length > 0 && (
          <div className="row" style={{ flexWrap: "wrap" }}>
            {v.inbound.map((e) => (
              <span key={e.domain} className="tag-pill">{e.domain}
                <button type="button" className="icon-btn sm" title={t("Remove {domain}", { domain: e.domain })} aria-label={t("Remove {domain}", { domain: e.domain })} onClick={() => setV({ ...v, inbound: v.inbound.filter((x) => x.domain !== e.domain) })}><Trash2 size={13} /></button>
              </span>
            ))}
          </div>
        )}
        <form className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }} onSubmit={(e) => {
          e.preventDefault(); const d = clean(inb); if (!d) return;
          setV({ ...v, inbound: [...v.inbound.filter((x) => x.domain !== d), { domain: d }] }); setInb("");
        }}>
          <label className="muted" style={{ flex: 1, minWidth: 200 }}>{t("Sender domain")}<input className="input" value={inb} placeholder="bank.example" onChange={(e) => setInb(e.target.value)} /></label>
          <button className="btn"><Plus {...I} />{t("Add")}</button>
        </form>
      </div>
      <div className="row" style={{ justifyContent: "flex-end" }}>{dirty && <span className="muted unsaved-note" role="status">{t("Unsaved changes")}</span>}<button className="btn btn-primary" disabled={busy || !dirty} onClick={() => void save()}><CheckCircle2 {...I} />{t("Save")}</button></div>
    </div>
  );
}
