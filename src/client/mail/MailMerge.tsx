"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { FileSpreadsheet, Send, Square } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";

type Preview = { recipients: number; skipped: number; columns: string[]; unknown: string[]; sample: { to: string; subject: string; html: string } };

/** Composer → Mail merge: send the message being written to every row of a CSV, personalized with {{column}}. */
export function MailMergeDialog({ mailboxId, from, subject, html, attachmentIds, onClose, onStarted }: {
  mailboxId: string; from: string; subject: string; html: string; attachmentIds: string[]; onClose: () => void; onStarted: () => void;
}) {
  const toast = useToast();
  const [csv, setCsv] = useState<{ name: string; text: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!csv) { setPreview(null); return; }
    void api<Preview>(`mailboxes/${mailboxId}/merges/preview`, { body: { from, subject, html, csv: csv.text } }).then(setPreview, (e) => { setPreview(null); toast({ text: errText(e), kind: "error" }); });
  }, [csv, mailboxId, from, subject, html, toast]);
  const start = async () => {
    if (!csv || !preview || busy) return;
    if (!await askConfirm(`Send this message to ${preview.recipients} ${preview.recipients === 1 ? "person" : "people"}, each personalized? Each gets their own copy, a few seconds apart.`)) return;
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/merges`, { body: { from, subject, html, attachmentIds, csv: csv.text, name: csv.name.replace(/\.csv$/i, "") } });
      toast({ text: `Mail merge started for ${preview.recipients} recipients. Follow it in Settings → Mail merges.` });
      onStarted();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title="Mail merge" onClose={onClose}>
      <div className="muted" style={{ fontSize: 12.5 }}>Send this message to everyone in a spreadsheet, each with their own copy. Save it as CSV with a header row and an <strong>Email</strong> column; write <code>{"{{First name}}"}</code> (any column name) in the subject or text to fill in each person&apos;s value.</div>
      <label className="btn" style={{ justifySelf: "start" }}><FileSpreadsheet size={16} />{csv ? csv.name : "Choose CSV file"}
        <input type="file" accept=".csv,text/csv" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; if (f.size > 10_000_000) { toast({ text: "The file is too large (10 MB at most)" }); return; } setCsv({ name: f.name, text: await f.text() }); }} /></label>
      {preview && <>
        <div><strong>{preview.recipients}</strong> recipients{preview.skipped ? <span className="muted"> · {preview.skipped} rows skipped (no valid or a repeated address)</span> : null}</div>
        <div className="muted" style={{ fontSize: 12 }}>Columns: {preview.columns.map((c) => `{{${c}}}`).join(" ")}</div>
        {preview.unknown.length > 0 && <div className="error" style={{ fontSize: 12.5 }}>No column for {preview.unknown.map((u) => `{{${u}}}`).join(", ")}: it will be left empty.</div>}
        <div className="admin-card" style={{ fontSize: 13 }}>
          <div className="muted" style={{ fontSize: 11.5 }}>Preview for {preview.sample.to}</div>
          <strong>{preview.sample.subject || "(no subject)"}</strong>
          <iframe title="Preview" sandbox="" style={{ width: "100%", height: 220, border: 0, background: "#fff" }} srcDoc={`<meta charset="utf-8"><body style="font:14px system-ui;margin:8px">${preview.sample.html}</body>`} />
        </div>
      </>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!preview || busy} onClick={() => void start()}><Send size={16} />Send to {preview?.recipients ?? "…"}</button>
      </div>
    </Modal>
  );
}

type Merge = { id: string; name: string; subject: string; status: string; note: string | null; createdAt: string; finishedAt: string | null; total: number; sent: number };
type Report = { id: string; name: string; status: string; note: string | null; totals: { total: number; delivered: number; sending: number; waiting: number; bounced: number; failed: number };
  recipients: { email: string; status: string; detail: string | null }[] };
const STATUS: Record<string, string> = { queued: "Starting", sending: "Sending", paused: "Paused (sending limit)", done: "Finished", cancelled: "Stopped" };
const RSTATUS: Record<string, [string, string]> = { delivered: ["Delivered", "accepted"], sending: ["On its way", "tentative"], waiting: ["Not sent yet", ""], bounced: ["Bounced", "declined"], failed: ["Not sent", "declined"] };

/** Settings → Mail merges: progress and per-recipient results. */
export function MailMerges({ mailboxId }: { mailboxId: string }) {
  const toast = useToast();
  const [list, setList] = useState<Merge[] | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const load = useCallback(() => { void api<Merge[]>(`mailboxes/${mailboxId}/merges`).then(setList, (e) => toast({ text: errText(e), kind: "error" })); }, [mailboxId, toast]);
  useEffect(() => { load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);
  const open = (id: string) => void api<Report>(`mailboxes/${mailboxId}/merges/${id}`).then(setReport, (e) => toast({ text: errText(e), kind: "error" }));
  if (!list) return <LoadingMail compact />;
  return (
    <>
      <h2>{t("Mail merges")}</h2>
      <div className="muted">Start one from the composer: write the message, then choose Mail merge… and pick a CSV file.</div>
      {list.length === 0 ? <div className="muted" style={{ marginTop: 10 }}>None yet.</div> : (
        <table className="table" style={{ maxWidth: 760 }}><tbody>{list.map((m) => (
          <tr key={m.id}>
            <td><button className="link" onClick={() => open(m.id)}>{m.name}</button><div className="muted" style={{ fontSize: 11 }}>{fmtDate(m.createdAt)}</div></td>
            <td>{m.sent} of {m.total} sent</td>
            <td className="muted">{STATUS[m.status] ?? m.status}{m.note ? ` · ${m.note}` : ""}</td>
            <td style={{ width: 1 }}>{["queued", "sending", "paused"].includes(m.status) && <button className="btn" title="Stop sending the rest" onClick={async () => { if (await askConfirm("Stop this mail merge? Messages already sent aren't recalled.")) void api(`mailboxes/${mailboxId}/merges/${m.id}/cancel`, { method: "POST" }).then(load, (e) => toast({ text: errText(e), kind: "error" })); }}><Square size={14} />Stop</button>}</td>
          </tr>
        ))}</tbody></table>
      )}
      {report && (
        <Modal title={report.name} onClose={() => setReport(null)}>
          <div className="row" style={{ gap: 14, flexWrap: "wrap" }}>
            <span><strong>{report.totals.delivered}</strong> delivered</span><span><strong>{report.totals.sending}</strong> on their way</span>
            <span><strong>{report.totals.waiting}</strong> not sent yet</span><span><strong>{report.totals.bounced + report.totals.failed}</strong> bounced or failed</span>
          </div>
          {report.note && <div className="muted">{report.note}</div>}
          <div style={{ maxHeight: 360, overflow: "auto" }}>
            <table className="table" style={{ fontSize: 12 }}><tbody>{report.recipients.map((r) => (
              <tr key={r.email}><td>{r.email}</td><td><span className={`att-status ${RSTATUS[r.status]?.[1] ?? ""}`}>{RSTATUS[r.status]?.[0] ?? r.status}</span></td><td className="muted">{r.detail ?? ""}</td></tr>
            ))}</tbody></table>
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setReport(null)}>Close</button></div>
        </Modal>
      )}
    </>
  );
}
