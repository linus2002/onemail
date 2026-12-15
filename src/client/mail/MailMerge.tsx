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
  // The preview of which file (a slow answer for a file chosen before mustn't show under this one).
  const [previewOf, setPreviewOf] = useState<{ csv: { name: string; text: string }; p: Preview | null } | null>(null);
  const preview = csv && previewOf?.csv === csv ? previewOf.p : null;
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!csv) return;
    let cancelled = false;
    void api<Preview>(`mailboxes/${mailboxId}/merges/preview`, { body: { from, subject, html, csv: csv.text } }).then((p) => { if (!cancelled) setPreviewOf({ csv, p }); }, (e) => { if (cancelled) return; setPreviewOf({ csv, p: null }); toast({ text: errText(e), kind: "error" }); });
    return () => { cancelled = true; };
  }, [csv, mailboxId, from, subject, html, toast]);
  const start = async () => {
    if (!csv || !preview || busy) return;
    if (!await askConfirm(t(preview.recipients === 1 ? "Send this message to {n} person, personalized? They get their own copy." : "Send this message to {n} people, each personalized? Each gets their own copy, a few seconds apart.", { n: preview.recipients }), { ok: "Send" })) return;
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/merges`, { body: { from, subject, html, attachmentIds, csv: csv.text, name: csv.name.replace(/\.csv$/i, "") } });
      toast({ text: t("Mail merge started for {n} recipients. Follow it in Settings → Mail merges.", { n: preview.recipients }) });
      onStarted();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title={t("Mail merge")} onClose={onClose} dirty={Boolean(csv)}>
      <div className="muted" style={{ fontSize: 12.5 }}>{t("Send this message to everyone in a spreadsheet, each with their own copy. Save it as CSV with a header row and an Email column; write {example} (any column name) in the subject or text to fill in each person's value.", { example: "{{First name}}" })}</div>
      <label className="btn" style={{ justifySelf: "start" }}><FileSpreadsheet size={16} />{csv ? csv.name : t("Choose CSV file")}
        <input type="file" accept=".csv,text/csv" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; if (f.size > 10_000_000) { toast({ text: t("The file is too large (10 MB at most)") }); return; } setCsv({ name: f.name, text: await f.text() }); }} /></label>
      {preview && <>
        <div>{t("{n} recipients", { n: preview.recipients })}{preview.skipped ? <span className="muted"> · {t("{n} rows skipped (no valid or a repeated address)", { n: preview.skipped })}</span> : null}</div>
        <div className="muted" style={{ fontSize: 12 }}>{t("Columns: {list}", { list: preview.columns.map((c) => `{{${c}}}`).join(" ") })}</div>
        {preview.unknown.length > 0 && <div className="error" style={{ fontSize: 12.5 }}>{t("No column for {list}: it will be left empty.", { list: preview.unknown.map((u) => `{{${u}}}`).join(", ") })}</div>}
        <div className="admin-card" style={{ fontSize: 13 }}>
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Preview for {address}", { address: preview.sample.to })}</div>
          <strong>{preview.sample.subject || t("(no subject)")}</strong>
          <iframe title={t("Preview")} sandbox="" style={{ width: "100%", height: 220, border: 0, background: "#fff" }} srcDoc={`<meta charset="utf-8"><body style="font:14px system-ui;margin:8px">${preview.sample.html}</body>`} />
        </div>
      </>}
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn btn-ghost" onClick={onClose}>{t("Cancel")}</button>
        <button className="btn btn-primary" disabled={!preview || busy} onClick={() => void start()}><Send size={16} />{t("Send to {n}", { n: preview?.recipients ?? "…" })}</button>
      </div>
    </Modal>
  );
}

type Merge = { id: string; name: string; subject: string; status: string; note: string | null; createdAt: string; finishedAt: string | null; total: number; sent: number };
type Report = { id: string; name: string; status: string; note: string | null; totals: { total: number; delivered: number; sending: number; waiting: number; bounced: number; failed: number };
  recipients: { email: string; status: string; detail: string | null }[] };
/** Labels translated where shown. */
const STATUS: Record<string, string> = { queued: "Starting", sending: "Sending", paused: "Paused (sending limit)", done: "Finished", cancelled: "Stopped" };
const RSTATUS: Record<string, [string, string]> = { delivered: ["Delivered", "accepted"], sending: ["On its way", "tentative"], waiting: ["Not sent yet", ""], bounced: ["Bounced", "declined"], failed: ["Not sent", "declined"] };

/** Settings → Mail merges: progress and per-recipient results. */
/** `visible`: the Settings tab is in front (it stays mounted, hidden, behind other tabs and apps): only then it polls. */
export function MailMerges({ mailboxId, visible = true }: { mailboxId: string; visible?: boolean }) {
  const toast = useToast();
  const [list, setList] = useState<Merge[] | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  // A refresh in the background that fails stays quiet (no toast every 10 seconds while offline); the first load says so.
  const load = useCallback((quiet = false) => { void api<Merge[]>(`mailboxes/${mailboxId}/merges`).then(setList, (e) => { if (!quiet) toast({ text: errText(e), kind: "error" }); }); }, [mailboxId, toast]);
  useEffect(() => { if (!visible) return; load(); const tm = setInterval(() => load(true), 10_000); return () => clearInterval(tm); }, [load, visible]);
  const open = (id: string) => void api<Report>(`mailboxes/${mailboxId}/merges/${id}`).then(setReport, (e) => toast({ text: errText(e), kind: "error" }));
  if (!list) return <LoadingMail compact />;
  return (
    <>
      <h2>{t("Mail merges")}</h2>
      <div className="muted">{t("Start one from the composer: write the message, then choose Mail merge… and pick a CSV file.")}</div>
      {list.length === 0 ? <div className="muted" style={{ marginTop: 10 }}>{t("None yet.")}</div> : (
        <table className="table" style={{ maxWidth: 760 }}><tbody>{list.map((m) => (
          <tr key={m.id}>
            <td><button className="link" onClick={() => open(m.id)}>{m.name}</button><div className="muted" style={{ fontSize: 11 }}>{fmtDate(m.createdAt)}</div></td>
            <td>{t("{sent} of {total} sent", { sent: m.sent, total: m.total })}</td>
            <td className="muted">{STATUS[m.status] ? t(STATUS[m.status]!) : m.status}{m.note ? ` · ${m.note}` : ""}</td>
            <td style={{ width: 1 }}>{["queued", "sending", "paused"].includes(m.status) && <button className="btn" title={t("Stop sending the rest")} onClick={async () => { if (await askConfirm(t("Stop this mail merge? Messages already sent aren't recalled."), { ok: "Stop", danger: true })) void api(`mailboxes/${mailboxId}/merges/${m.id}/cancel`, { method: "POST" }).then(() => load(), (e) => toast({ text: errText(e), kind: "error" })); }}><Square size={14} />{t("Stop")}</button>}</td>
          </tr>
        ))}</tbody></table>
      )}
      {report && (
        <Modal title={report.name} onClose={() => setReport(null)}>
          <div className="row" style={{ gap: 14, flexWrap: "wrap" }}>
            <span>{t("{n} delivered", { n: report.totals.delivered })}</span><span>{t("{n} on their way", { n: report.totals.sending })}</span>
            <span>{t("{n} not sent yet", { n: report.totals.waiting })}</span><span>{t("{n} bounced or failed", { n: report.totals.bounced + report.totals.failed })}</span>
          </div>
          {report.note && <div className="muted">{report.note}</div>}
          <div style={{ maxHeight: 360, overflow: "auto" }}>
            <table className="table" style={{ fontSize: 12 }}><tbody>{report.recipients.map((r) => (
              <tr key={r.email}><td>{r.email}</td><td><span className={`att-status ${RSTATUS[r.status]?.[1] ?? ""}`}>{RSTATUS[r.status] ? t(RSTATUS[r.status]![0]) : r.status}</span></td><td className="muted">{r.detail ?? ""}</td></tr>
            ))}</tbody></table>
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setReport(null)}>{t("Close")}</button></div>
        </Modal>
      )}
    </>
  );
}
