"use client";
/** Settings → Large files: download links sent from this mailbox (files over 25 MB), with downloads and revoke. */
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useToast, LoadingMail } from "./ui";
import { formatSize } from "./types";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { t } from "../i18n";

type Row = { id: string; filename: string; sizeBytes: number; receivedBytes: number; status: "uploading" | "ready" | "revoked" | "expired" | "used_up"; expiresAt: string; maxDownloads: number | null; downloadCount: number; lastDownloadAt: string | null; scanStatus: string; createdAt: string };
const STATUS: Record<Row["status"], string> = { uploading: "Uploading", ready: "Active", revoked: "Revoked", expired: "Expired", used_up: "Download limit reached" }; // translated where shown

export function LargeFiles({ mailboxId }: { mailboxId: string }) {
  const toast = useToast();
  const [rows, setRows] = useState<Row[] | null>(null);
  const load = useCallback(() => api<Row[]>(`mailboxes/${mailboxId}/large-files`).then(setRows, (e: unknown) => { toast({ text: errText(e), kind: "error" }); setRows([]); }), [mailboxId, toast]);
  useEffect(() => { void load(); }, [load]);
  const revoke = async (r: Row) => {
    if (!await askConfirm(t("Revoke the link to “{name}”? People who haven't downloaded it yet won't be able to.", { name: r.filename }), { title: t("Revoke link"), ok: t("Revoke"), danger: true })) return;
    try { await api(`mailboxes/${mailboxId}/large-files/${r.id}`, { method: "DELETE" }); toast({ text: t("Link revoked and file deleted") }); void load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <p className="muted" style={{ margin: 0 }}>
        {t("Files over 25 MB that you attach are sent as a download link (up to 2 GB each, 20 GB of active links). Links work for 14 days; anyone with the link can download. Files are deleted when the link expires or you revoke it.")}
      </p>
      {rows === null ? <LoadingMail compact /> : rows.length === 0 ? <div className="muted">{t("No large files sent yet.")}</div> : (
        <table className="table">
          <thead><tr><th>{t("File")}</th><th>{t("Status")}</th><th className="num">{t("Downloads")}</th><th>{t("Available until")}</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} style={r.status === "ready" ? undefined : { opacity: 0.6 }}>
                <td><div>{r.filename}</div><div className="muted" style={{ fontSize: 11.5 }}>{formatSize(r.sizeBytes)} · {t("sent {time}", { time: fmtDate(r.createdAt) })}{r.scanStatus === "too_large" ? ` · ${t("too large to scan for viruses")}` : ""}</div></td>
                <td>{t(STATUS[r.status])}{r.status === "uploading" && r.sizeBytes ? ` (${Math.round((r.receivedBytes / r.sizeBytes) * 100)}%)` : ""}</td>
                <td className="num">{r.maxDownloads !== null ? t("{n} of {max}", { n: r.downloadCount, max: r.maxDownloads }) : r.downloadCount}{r.lastDownloadAt && <div className="muted" style={{ fontSize: 11 }}>{t("last {time}", { time: fmtDate(r.lastDownloadAt) })}</div>}</td>
                <td className="muted">{fmtDate(r.expiresAt)}</td>
                <td>{(r.status === "ready" || r.status === "uploading") && <button className="btn" onClick={() => void revoke(r)}>{t("Revoke")}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
