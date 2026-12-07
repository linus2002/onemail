"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, KeyRound, Send, Trash2, Webhook } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";

type Token = { id: string; name: string; prefix: string; access: "read" | "write"; expiresAt: string | null; lastUsedAt: string | null; lastUsedIp: string | null; createdAt: string };
type Hook = { id: string; mailboxId: string; url: string; events: string[]; description: string; disabledAt: string | null; failures: number; createdAt: string };
type Delivery = { id: string; event: string; status: string; attempts: number; responseStatus: number | null; error: string | null; createdAt: string };
type Mailbox = { id: string; address: string; displayName: string };
const EVENTS: [string, string][] = [["message.received", "Mail received"], ["message.sent", "Mail sent"], ["message.bounced", "Mail couldn't be delivered"]];

function Secret({ title, value, note, onClose }: { title: string; value: string; note: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <div>Copy it now: it won&apos;t be shown again.</div>
      <div className="row"><code style={{ fontSize: 13, wordBreak: "break-all" }}>{value}</code>
        <button className="btn" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>{copied ? <Check size={16} /> : <Copy size={16} />}{copied ? "Copied" : "Copy"}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>{note}</div>
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Done</button></div>
    </Modal>
  );
}

/** Settings → API & webhooks: personal API tokens and webhooks. */
export function ApiSettings() {
  const toast = useToast();
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [secret, setSecret] = useState<{ title: string; value: string; note: string } | null>(null);
  const [form, setForm] = useState({ name: "", access: "read" as "read" | "write", expires: "90" });
  const [hookForm, setHookForm] = useState<{ open: boolean; url: string; mailboxId: string; events: string[]; description: string }>({ open: false, url: "", mailboxId: "", events: ["message.received"], description: "" });
  const [log, setLog] = useState<{ hook: Hook; rows: Delivery[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const [t, h, me] = await Promise.all([api<Token[]>("me/api-tokens"), api<Hook[]>("webhooks"), api<{ mailboxes: Mailbox[] }>("me")]);
      setTokens(t); setHooks(h); setMailboxes(me.mailboxes);
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }, [toast]);
  useEffect(() => { void load(); }, [load]);
  const run = async <T,>(fn: () => Promise<T>, ok?: (r: T) => string | void) => {
    if (busy) return;
    setBusy(true);
    try { const r = await fn(); const text = ok?.(r); if (text) toast({ text }); await load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  if (!tokens) return <LoadingMail compact />;
  const mailboxName = (id: string) => mailboxes.find((m) => m.id === id)?.address ?? "a mailbox you no longer have";
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return (
    <>
      <h2>{t("API & webhooks")}</h2>
      <div className="muted">Connect Relaymail to your own scripts and to tools such as Zapier, Make or n8n.</div>

      <h3>API tokens</h3>
      <div className="muted" style={{ fontSize: 12 }}>Call the Relaymail API at <code>{origin}/api/</code> with <code>Authorization: Bearer &lt;token&gt;</code>. A token acts as you, with your mailbox access. It can&apos;t change your password, two-factor or sessions, or reach the admin console.</div>
      {tokens.length > 0 && (
        <table className="table" style={{ maxWidth: 720 }}><tbody>
          {tokens.map((t) => {
            const expired = t.expiresAt && new Date(t.expiresAt) < new Date();
            return (
              <tr key={t.id}>
                <td><KeyRound size={14} style={{ marginRight: 6 }} />{t.name} <code className="muted" style={{ fontSize: 11 }}>{t.prefix}…</code></td>
                <td><span className="tag-pill">{t.access === "write" ? "Read and write" : "Read only"}</span></td>
                <td className="muted" style={{ fontSize: 11.5 }}>{expired ? "Expired" : t.expiresAt ? `Expires ${fmtDate(t.expiresAt, "dateLong")}` : "Never expires"} · {t.lastUsedAt ? `last used ${fmtDate(t.lastUsedAt)}${t.lastUsedIp ? ` from ${t.lastUsedIp}` : ""}` : "never used"}</td>
                <td style={{ width: 1 }}><button className="icon-btn sm" title="Revoke" aria-label={`Revoke ${t.name}`} onClick={async () => { if (await askConfirm(`Revoke "${t.name}"? Anything using it stops working.`)) void run(() => api(`me/api-tokens/${t.id}`, { method: "DELETE" }), () => "Token revoked"); }}><Trash2 size={15} /></button></td>
              </tr>
            );
          })}
        </tbody></table>
      )}
      <form className="row" style={{ flexWrap: "wrap", maxWidth: 720 }} onSubmit={(e) => {
        e.preventDefault();
        void run(() => api<{ token: string; name: string }>("me/api-tokens", { body: { name: form.name, access: form.access, expiresInDays: form.expires ? Number(form.expires) : null } }), (r) => {
          setSecret({ title: `API token "${r.name}"`, value: r.token, note: "Keep it like a password. Anyone with it can use Relaymail as you, within what the token allows." });
          setForm({ ...form, name: "" });
        });
      }}>
        <input className="input" style={{ maxWidth: 220 }} required maxLength={60} placeholder="Name, such as CRM sync" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <select className="input" style={{ width: "auto" }} value={form.access} onChange={(e) => setForm({ ...form, access: e.target.value as "read" | "write" })} aria-label="Access">
          <option value="read">Read only</option><option value="write">Read and write (can send mail)</option>
        </select>
        <select className="input" style={{ width: "auto" }} value={form.expires} onChange={(e) => setForm({ ...form, expires: e.target.value })} aria-label="Expires">
          <option value="30">Expires in 30 days</option><option value="90">Expires in 90 days</option><option value="365">Expires in 1 year</option><option value="">Never expires</option>
        </select>
        <button className="btn btn-primary" disabled={busy}>Create token</button>
      </form>

      <h3>Webhooks</h3>
      <div className="muted" style={{ fontSize: 12 }}>Relaymail sends a signed HTTPS POST to your address when mail arrives, is sent, or can&apos;t be delivered. Check the <code>X-Relaymail-Signature</code> header with the webhook&apos;s secret: <code>t=&lt;time&gt;,v1=&lt;HMAC-SHA256 of &quot;time.body&quot;&gt;</code>.</div>
      {hooks.map((h) => (
        <div key={h.id} className="admin-card" style={{ maxWidth: 720 }}>
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <div className="row" style={{ flexWrap: "wrap", minWidth: 0 }}><Webhook size={16} /><strong style={{ wordBreak: "break-all" }}>{h.url}</strong>
              {h.disabledAt ? <span className="att-status declined">Turned off</span> : <span className="att-status accepted">On</span>}</div>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <button className="btn" disabled={busy} onClick={() => void run(() => api<{ ok: boolean; status: number | null; error?: string }>(`webhooks/${h.id}/test`, { method: "POST" }), (r) => (r.ok ? `Test delivered (${r.status})` : `Test failed: ${r.error ?? `the endpoint answered ${r.status}`}`))}><Send size={15} />Send test</button>
              <button className="btn" disabled={busy} onClick={() => void api<Delivery[]>(`webhooks/${h.id}/deliveries`).then((rows) => setLog({ hook: h, rows }), (e) => toast({ text: errText(e), kind: "error" }))}>Deliveries</button>
              <button className="btn" disabled={busy} onClick={() => void run(() => api(`webhooks/${h.id}`, { method: "PATCH", body: { enabled: Boolean(h.disabledAt) } }), () => (h.disabledAt ? "Webhook turned on" : "Webhook turned off"))}>{h.disabledAt ? "Turn on" : "Turn off"}</button>
              <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm("Create a new secret? Update your endpoint, because the old secret stops working now.")) void run(() => api<{ secret: string }>(`webhooks/${h.id}/secret`, { method: "POST" }), (r) => { setSecret({ title: "New webhook secret", value: r.secret, note: "Use it to check the X-Relaymail-Signature header." }); }); }}>New secret</button>
              <button className="icon-btn sm" title="Delete" aria-label={`Delete webhook ${h.url}`} onClick={async () => { if (await askConfirm("Delete this webhook?")) void run(() => api(`webhooks/${h.id}`, { method: "DELETE" }), () => "Webhook deleted"); }}><Trash2 size={15} /></button>
            </div>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>{mailboxName(h.mailboxId)} · {h.events.map((e) => EVENTS.find(([k]) => k === e)?.[1] ?? e).join(", ")}{h.description ? ` · ${h.description}` : ""}{h.failures ? ` · ${h.failures} failed in a row` : ""}</div>
        </div>
      ))}
      {!hookForm.open
        ? <button className="btn" onClick={() => setHookForm({ ...hookForm, open: true, mailboxId: hookForm.mailboxId || mailboxes[0]?.id || "" })}><Webhook size={15} />Add webhook</button>
        : (
          <form className="admin-card" style={{ maxWidth: 720, display: "grid", gap: 8 }} onSubmit={(e) => {
            e.preventDefault();
            void run(() => api<{ secret: string }>("webhooks", { body: { url: hookForm.url, mailboxId: hookForm.mailboxId, events: hookForm.events, description: hookForm.description } }), (r) => {
              setSecret({ title: "Webhook secret", value: r.secret, note: "Use it to check the X-Relaymail-Signature header on each request." });
              setHookForm({ open: false, url: "", mailboxId: "", events: ["message.received"], description: "" });
            });
          }}>
            <input className="input" type="url" required placeholder="https://example.com/relaymail-webhook" value={hookForm.url} onChange={(e) => setHookForm({ ...hookForm, url: e.target.value })} aria-label="Endpoint address" />
            <select className="input" value={hookForm.mailboxId} onChange={(e) => setHookForm({ ...hookForm, mailboxId: e.target.value })} aria-label="Mailbox">
              {mailboxes.map((m) => <option key={m.id} value={m.id}>{m.displayName} ({m.address})</option>)}
            </select>
            <div className="row" style={{ flexWrap: "wrap" }}>{EVENTS.map(([k, l]) => (
              <label key={k} className="row"><input type="checkbox" checked={hookForm.events.includes(k)} onChange={(e) => setHookForm({ ...hookForm, events: e.target.checked ? [...hookForm.events, k] : hookForm.events.filter((x) => x !== k) })} />{l}</label>
            ))}</div>
            <input className="input" maxLength={200} placeholder="Description (optional)" value={hookForm.description} onChange={(e) => setHookForm({ ...hookForm, description: e.target.value })} />
            <div className="row"><button className="btn btn-primary" disabled={busy || !hookForm.events.length}>Add webhook</button><button type="button" className="btn btn-ghost" onClick={() => setHookForm({ ...hookForm, open: false })}>Cancel</button></div>
          </form>
        )}
      {log && (
        <Modal title="Recent deliveries" onClose={() => setLog(null)}>
          <div className="muted" style={{ wordBreak: "break-all" }}>{log.hook.url}</div>
          {log.rows.length === 0 ? <div className="muted">Nothing sent yet.</div> : (
            <table className="table" style={{ fontSize: 12 }}><tbody>{log.rows.map((d) => (
              <tr key={d.id}><td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(d.createdAt)}</td><td>{d.event}</td>
                <td><span className={`att-status ${d.status === "delivered" ? "accepted" : d.status === "failed" ? "declined" : "tentative"}`}>{d.status === "delivered" ? "Delivered" : d.status === "failed" ? "Failed" : "Retrying"}</span></td>
                <td className="muted">{d.responseStatus ?? ""}{d.error ? ` ${d.error}` : ""}{d.attempts > 1 ? ` · ${d.attempts} attempts` : ""}</td></tr>
            ))}</tbody></table>
          )}
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setLog(null)}>Close</button></div>
        </Modal>
      )}
      {secret && <Secret {...secret} onClose={() => setSecret(null)} />}
    </>
  );
}
