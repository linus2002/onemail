"use client";
/** Admin console → Spam control → Reported: messages people reported as phishing (server: mail/phishing-reports.ts). */
import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "../api";
import { LoadingMail, useToast } from "../mail/ui";
import { askConfirm, errText } from "../apps/dialogs";
import { fmt as fmtDate } from "../time";
import { LoadError } from "./LoadError";
import { TableScroll } from "./listTools";
import { EmptyState } from "./EmptyState";
import { t } from "../i18n";

const I = { size: 16, strokeWidth: 1.6 } as const;
type Report = {
  id: string; messageIdHeader: string | null; subject: string; fromAddress: string | null; fromName: string | null; snippet: string; status: "open" | "released" | "deleted";
  reporters: { name: string; email: string }[]; firstReportedAt: string; lastReportedAt: string; resolvedAt: string | null; copies: number;
};

export function PhishingReports({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<Report[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { void api<{ reports: Report[] }>("admin/phishing-reports").then((r) => { setError(null); setRows(r.reports); }, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);

  const release = async (r: Report) => {
    if (!await askConfirm(t("Release this message? Copies in people's Spam folders go back to their Inbox."), { title: "Not phishing", ok: "Release", danger: false })) return;
    setBusy(r.id);
    try {
      const res = await api<{ released: number }>(`admin/phishing-reports/${r.id}/release`, { method: "POST" });
      toast({ text: t(res.released === 1 ? "Released {n} copy" : "Released {n} copies", { n: res.released }) });
      load(); onChanged();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(null); }
  };
  const remove = async (r: Report) => {
    if (!await askConfirm(t(r.copies === 1 ? "Delete this message from every mailbox in the organization ({n} copy)? This can't be undone." : "Delete this message from every mailbox in the organization ({n} copies)? This can't be undone.", { n: r.copies }), { title: "Delete everywhere", ok: "Delete everywhere", danger: true })) return;
    setBusy(r.id);
    try {
      const res = await api<{ deleted: number; kept: number }>(`admin/phishing-reports/${r.id}/delete`, { method: "POST" });
      toast({ text: res.kept ? t("Deleted {n}; {kept} kept by a legal hold or retention lock", { n: res.deleted, kept: res.kept }) : t(res.deleted === 1 ? "Deleted {n} copy" : "Deleted {n} copies", { n: res.deleted }) });
      load(); onChanged();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(null); }
  };
  const STATUS: Record<Report["status"], string> = { open: "Waiting for review", released: "Released", deleted: "Deleted everywhere" };

  return (
    <div style={{ display: "grid", gap: 10 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div className="muted" style={{ fontSize: 11.5 }}>{t("Messages people reported as phishing. They were moved to the reporter's Spam. Delete one to remove every copy in the organization, or release it if it's safe.")}</div>
        <button className="btn" onClick={load}><RefreshCw {...I} />{t("Refresh")}</button>
      </div>
      {error ? <LoadError error={error} onRetry={load} /> : !rows ? <LoadingMail /> : rows.length === 0 ? <EmptyState text={t("No reported messages.")} /> : (
        <TableScroll><table className="table">
          <thead><tr><th>{t("From")}</th><th>{t("Subject")}</th><th>{t("Reported by")}</th><th>{t("Copies")}</th><th>{t("Status")}</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td><div>{r.fromName || r.fromAddress || t("Unknown sender")}</div>{r.fromName && <div className="muted" style={{ fontSize: 11.5 }}>{r.fromAddress}</div>}</td>
                <td><div>{r.subject || t("(no subject)")}</div>{r.snippet && <div className="muted ellipsis" style={{ fontSize: 11.5, maxWidth: 320 }}>{r.snippet}</div>}</td>
                <td className="muted" style={{ fontSize: 12 }} title={r.reporters.map((x) => x.email).join(", ")}>
                  {r.reporters.length === 1 ? (r.reporters[0]!.name || r.reporters[0]!.email) : t("{n} people", { n: r.reporters.length })}
                  <div style={{ fontSize: 11 }}>{fmtDate(r.lastReportedAt, "dateTimeLong")}</div>
                </td>
                <td>{r.status === "open" ? r.copies : "—"}</td>
                <td className="muted">{t(STATUS[r.status])}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {r.status === "open" && <>
                    <button className="btn" disabled={busy !== null} onClick={() => void release(r)}><ShieldCheck {...I} />{t("Release")}</button>{" "}
                    <button className="btn btn-danger" disabled={busy !== null} onClick={() => void remove(r)}><Trash2 {...I} />{t("Delete everywhere")}</button>
                  </>}
                </td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
    </div>
  );
}
