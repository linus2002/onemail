"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { useToast, LoadingMail } from "./ui";
import { askConfirm } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
type Mode = "keep" | "read" | "trash";
interface Overview { enabled: boolean; mode: Mode; externalAllowed: boolean; max: number; addresses: { id: string; address: string; verified: boolean; blocked: string | null }[] }

const MODES: [Mode, string][] = [["keep", "Keep a copy here"], ["read", "Keep a copy here, marked as read"], ["trash", "Move the copy here to Trash"]];

/** `visible`: the Settings tab is in front: only then it checks back for confirmations. */
export function Forwarding({ mailboxId, canChange, visible = true }: { mailboxId: string; canChange: boolean; visible?: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `mailboxes/${mailboxId}/forwarding`;
  const load = useCallback((quiet = false) => { void api<Overview>(base).then(setD, (e) => { if (!quiet) toast({ text: errText(e), kind: "error" }); }); }, [base, toast]);
  useEffect(() => load(), [load]);
  // Confirmation happens in another inbox; check back (quietly) while something is waiting and this is shown.
  const waiting = Boolean(d?.addresses.some((a) => !a.verified));
  useEffect(() => { if (!waiting || !visible) return; const tm = setInterval(() => load(true), 10_000); return () => clearInterval(tm); }, [waiting, visible, load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { setBusy(true); try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
  if (!d) return <LoadingMail compact />;
  const confirmed = d.addresses.filter((a) => a.verified && !a.blocked);

  return (
    <>
      <h2>{t("Forwarding")}</h2>
      <div className="muted">{t("Send a copy of every message that arrives here to up to {n} other addresses. Each address must confirm first. Spam isn't forwarded, and messages arrive with their original sender and attachments.", { n: d.max })}</div>
      {!d.externalAllowed && <div className="banner">{t("Your organization only allows forwarding to addresses inside the organization.")}</div>}

      <div className="admin-card">
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!canChange || busy || (!d.enabled && !confirmed.length)} checked={d.enabled}
            onChange={(e) => void run(() => api(base, { method: "PUT", body: { enabled: e.target.checked } }), e.target.checked ? t("Forwarding is on") : t("Forwarding is off"))} />
          <strong>{t("Forward incoming mail")}</strong>
        </label>
        {!d.enabled && !confirmed.length && <div className="muted" style={{ fontSize: 11.5 }}>{t("Add an address below and confirm it to turn this on.")}</div>}
        <label className="muted" style={{ maxWidth: 360 }}>{t("After forwarding")}
          <select className="input" disabled={!canChange || busy} value={d.mode} onChange={(e) => void run(() => api(base, { method: "PUT", body: { mode: e.target.value } }), t("Saved"))}>
            {MODES.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
          </select>
        </label>
        {d.mode === "trash" && <div className="muted" style={{ fontSize: 11.5 }}>{t("Trash is emptied after 30 days, unless your organization keeps mail longer.")}</div>}
      </div>

      <h3>{t("Forward to")}</h3>
      {d.addresses.length === 0 ? <div className="muted">{t("No forwarding addresses.")}</div> : (
        <table className="table" style={{ maxWidth: 640 }}><tbody>
          {d.addresses.map((a) => (
            <tr key={a.id}>
              <td style={{ wordBreak: "break-all" }}>{a.address}</td>
              <td>{a.blocked ? <span className="att-status declined" title={a.blocked}>{t("Not allowed")}</span> : a.verified ? <span className="att-status accepted">{t("Confirmed")}</span> : <span className="att-status tentative">{t("Waiting for confirmation")}</span>}
                {a.blocked && <div className="muted" style={{ fontSize: 11 }}>{a.blocked}</div>}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                {canChange && !a.verified && <button className="btn" disabled={busy} onClick={() => void run(() => api(`${base}/addresses/${a.id}/resend`, { method: "POST" }), t("Sent a new confirmation to {address}", { address: a.address }))}>{t("Resend")}</button>}{" "}
                {canChange && <button className="icon-btn sm" title={t("Remove")} aria-label={t("Remove {name}", { name: a.address })} onClick={async () => { if (await askConfirm(t("Stop forwarding to {address}?", { address: a.address }))) void run(() => api(`${base}/addresses/${a.id}`, { method: "DELETE" }), t("Address removed")); }}><Trash2 size={15} /></button>}
              </td>
            </tr>
          ))}
        </tbody></table>
      )}
      {canChange && d.addresses.length < d.max && (
        <form className="row" style={{ maxWidth: 480 }} onSubmit={(e) => { e.preventDefault(); void run(async () => { await api(`${base}/addresses`, { body: { address } }); setAddress(""); }, t("We sent a confirmation email to {address}", { address })); }}>
          <input className="input" type="email" required placeholder="name@example.com" aria-label={t("Address to forward to")} value={address} onChange={(e) => setAddress(e.target.value)} />
          <button className="btn btn-primary" disabled={busy}><Plus {...I} />{t("Add")}</button>
        </form>
      )}
      {!canChange && <div className="muted" style={{ fontSize: 11.5 }}>{t("Only people who can send from this mailbox can change forwarding.")}</div>}
    </>
  );
}
