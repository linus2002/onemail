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

export function Forwarding({ mailboxId, canChange }: { mailboxId: string; canChange: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `mailboxes/${mailboxId}/forwarding`;
  const load = useCallback(() => { void api<Overview>(base).then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [base, toast]);
  useEffect(load, [load]);
  // Confirmation happens in another inbox; check back while something is waiting.
  useEffect(() => { if (!d?.addresses.some((a) => !a.verified)) return; const t = setInterval(load, 10_000); return () => clearInterval(t); }, [d, load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { setBusy(true); try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
  if (!d) return <LoadingMail compact />;
  const confirmed = d.addresses.filter((a) => a.verified && !a.blocked);

  return (
    <>
      <h2>{t("Forwarding")}</h2>
      <div className="muted">Send a copy of every message that arrives here to up to {d.max} other addresses. Each address must confirm first. Spam isn&apos;t forwarded, and messages arrive with their original sender and attachments.</div>
      {!d.externalAllowed && <div className="banner">Your organization only allows forwarding to addresses inside the organization.</div>}

      <div className="admin-card">
        <label className="row" style={{ display: "flex" }}>
          <input type="checkbox" className="check" disabled={!canChange || busy || (!d.enabled && !confirmed.length)} checked={d.enabled}
            onChange={(e) => void run(() => api(base, { method: "PUT", body: { enabled: e.target.checked } }), e.target.checked ? "Forwarding is on" : "Forwarding is off")} />
          <strong>Forward incoming mail</strong>
        </label>
        {!d.enabled && !confirmed.length && <div className="muted" style={{ fontSize: 11.5 }}>Add an address below and confirm it to turn this on.</div>}
        <label className="muted" style={{ maxWidth: 360 }}>After forwarding
          <select className="input" disabled={!canChange || busy} value={d.mode} onChange={(e) => void run(() => api(base, { method: "PUT", body: { mode: e.target.value } }), "Saved")}>
            {MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        {d.mode === "trash" && <div className="muted" style={{ fontSize: 11.5 }}>Trash is emptied after 30 days, unless your organization keeps mail longer.</div>}
      </div>

      <h3>Forward to</h3>
      {d.addresses.length === 0 ? <div className="muted">No forwarding addresses.</div> : (
        <table className="table" style={{ maxWidth: 640 }}><tbody>
          {d.addresses.map((a) => (
            <tr key={a.id}>
              <td style={{ wordBreak: "break-all" }}>{a.address}</td>
              <td>{a.blocked ? <span className="att-status declined" title={a.blocked}>Not allowed</span> : a.verified ? <span className="att-status accepted">Confirmed</span> : <span className="att-status tentative">Waiting for confirmation</span>}
                {a.blocked && <div className="muted" style={{ fontSize: 11 }}>{a.blocked}</div>}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                {canChange && !a.verified && <button className="btn" disabled={busy} onClick={() => void run(() => api(`${base}/addresses/${a.id}/resend`, { method: "POST" }), `Sent a new confirmation to ${a.address}`)}>Resend</button>}{" "}
                {canChange && <button className="icon-btn sm" title="Remove" onClick={async () => { if (await askConfirm(`Stop forwarding to ${a.address}?`)) void run(() => api(`${base}/addresses/${a.id}`, { method: "DELETE" }), "Address removed"); }}><Trash2 size={15} /></button>}
              </td>
            </tr>
          ))}
        </tbody></table>
      )}
      {canChange && d.addresses.length < d.max && (
        <form className="row" style={{ maxWidth: 480 }} onSubmit={(e) => { e.preventDefault(); void run(async () => { await api(`${base}/addresses`, { body: { address } }); setAddress(""); }, `We sent a confirmation email to ${address}`); }}>
          <input className="input" type="email" required placeholder="name@example.com" value={address} onChange={(e) => setAddress(e.target.value)} />
          <button className="btn btn-primary" disabled={busy}><Plus {...I} />Add</button>
        </form>
      )}
      {!canChange && <div className="muted" style={{ fontSize: 11.5 }}>Only people who can send from this mailbox can change forwarding.</div>}
    </>
  );
}
