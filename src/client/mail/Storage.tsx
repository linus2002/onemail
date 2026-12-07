"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { Paperclip, RefreshCw, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { useToast, LoadingMail } from "./ui";
import { formatSize } from "./types";
import { fmt as fmtDate, num } from "../time";
import { askConfirm } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
interface Overview {
  quotaBytes: number; usedBytes: number; messages: number;
  folders: { id: string; name: string; kind: string; parentId: string | null; count: number; bytes: number }[];
  largest: { id: string; subject: string; fromName: string | null; fromAddress: string | null; receivedAt: string; sizeBytes: number; hasAttachments: boolean; folderId: string; folderName: string }[];
  byAge: { bucket: string; count: number; bytes: number }[];
  topSenders: { address: string; count: number; bytes: number }[];
  attachments: { count: number; bytes: number };
}
const AGE: Record<string, string> = { month: "Last 30 days", half: "1–6 months old", year: "6–12 months old", two: "1–2 years old", older: "Older than 2 years" };

function Bar({ value, max }: { value: number; max: number }) {
  const pct = max ? Math.min(100, (value / max) * 100) : 0;
  return <div className="meter" style={{ minWidth: 120 }}><span style={{ width: `${pct}%` }} /></div>;
}

export function StorageView({ mailboxId, canChange, onShowFolder }: { mailboxId: string; canChange: boolean; onShowFolder?: (folderId: string) => void }) {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setPicked(new Set()); void api<Overview>(`mailboxes/${mailboxId}/storage`).then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [mailboxId, toast]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { setBusy(true); try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
  if (!d) return <LoadingMail compact />;

  const pct = d.quotaBytes ? Math.round((d.usedBytes / d.quotaBytes) * 100) : 0;
  const trash = d.folders.find((f) => f.kind === "trash"), spam = d.folders.find((f) => f.kind === "spam");
  const reclaimable = (trash?.bytes ?? 0) + (spam?.bytes ?? 0);
  const pickedBytes = d.largest.filter((m) => picked.has(m.id)).reduce((s, m) => s + m.sizeBytes, 0);

  return (
    <>
      <h2>{t("Storage")}</h2>
      <div className="admin-card">
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <strong style={{ fontSize: 15 }}>{formatSize(d.usedBytes)} of {formatSize(d.quotaBytes)} used</strong>
          <span className={pct >= 90 ? "error" : "muted"}>{pct}% · {num(d.messages)} messages</span>
        </div>
        <div className="meter" style={{ height: 10 }} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${Math.min(100, pct)}%`, background: pct >= 90 ? "var(--danger)" : undefined }} /></div>
        {pct >= 90 && <div className="error" style={{ fontSize: 11.5 }}>Your mailbox is almost full. New mail is refused once it's full, so free up space or ask your administrator for more.</div>}
        <div className="muted" style={{ fontSize: 11.5 }}>Attachments make up {formatSize(d.attachments.bytes)} ({num(d.attachments.count)} files). Trash is emptied automatically after 30 days, unless your organization keeps mail longer.</div>
        {canChange && reclaimable > 0 && (
          <div className="row" style={{ flexWrap: "wrap" }}>
            {trash && trash.bytes > 0 && <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(`Permanently delete the ${num(trash.count)} messages in Trash?`)) void run(() => api(`mailboxes/${mailboxId}/folders/${trash.id}/empty`, { method: "POST" }), "Trash emptied"); }}><Trash2 {...I} />Empty Trash ({formatSize(trash.bytes)})</button>}
            {spam && spam.bytes > 0 && <button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(`Permanently delete the ${num(spam.count)} messages in Spam?`)) void run(() => api(`mailboxes/${mailboxId}/folders/${spam.id}/empty`, { method: "POST" }), "Spam emptied"); }}><Trash2 {...I} />Empty Spam ({formatSize(spam.bytes)})</button>}
          </div>
        )}
      </div>

      <div className="row" style={{ justifyContent: "space-between" }}><h3>By folder</h3><button className="btn" onClick={load}><RefreshCw {...I} />Refresh</button></div>
      <table className="table" style={{ maxWidth: 720 }}>
        <thead><tr><th>Folder</th><th className="num">Messages</th><th>Size</th><th /></tr></thead>
        <tbody>{d.folders.filter((f) => f.count > 0).map((f) => (
          <tr key={f.id}>
            <td>{f.name}</td><td className="num">{num(f.count)}</td>
            <td><div className="row"><Bar value={f.bytes} max={d.usedBytes} /><span className="muted" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>{formatSize(f.bytes)}</span></div></td>
            <td style={{ width: 1 }}>{onShowFolder && <button className="btn" onClick={() => onShowFolder(f.id)} title="Open this folder, largest messages first">Largest first</button>}</td>
          </tr>
        ))}</tbody>
      </table>

      <h3>Largest messages</h3>
      {d.largest.length === 0 ? <div className="muted">No mail yet.</div> : (
        <>
          <table className="table" style={{ fontSize: 12.5 }}>
            <thead><tr>{canChange && <th style={{ width: 1 }} />}<th>Message</th><th>Folder</th><th>Date</th><th className="num">Size</th></tr></thead>
            <tbody>{d.largest.map((m) => (
              <tr key={m.id}>
                {canChange && <td><input type="checkbox" className="check" checked={picked.has(m.id)} onChange={() => setPicked((s) => { const n = new Set(s); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} aria-label="Select" /></td>}
                <td><div className="ellipsis" style={{ maxWidth: 380 }}>{m.hasAttachments && <Paperclip size={12} style={{ marginRight: 4 }} />}{m.subject || "(no subject)"}</div><div className="muted" style={{ fontSize: 11 }}>{m.fromName || m.fromAddress}</div></td>
                <td className="muted">{m.folderName}</td>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(m.receivedAt, "dateLong")}</td>
                <td className="num">{formatSize(m.sizeBytes)}</td>
              </tr>
            ))}</tbody>
          </table>
          {canChange && picked.size > 0 && (
            <div className="row">
              <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => api(`mailboxes/${mailboxId}/messages/actions`, { body: { ids: [...picked], action: { op: "trash" } } }), `Moved ${picked.size} message${picked.size === 1 ? "" : "s"} to Trash`)}>
                <Trash2 {...I} />Move {picked.size} to Trash ({formatSize(pickedBytes)})
              </button>
              <span className="muted" style={{ fontSize: 11.5 }}>Space is freed when Trash is emptied.</span>
            </div>
          )}
        </>
      )}

      <div className="row" style={{ gap: 24, alignItems: "flex-start", flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 280 }}>
          <h3>By age</h3>
          <table className="table"><tbody>{d.byAge.map((a) => (
            <tr key={a.bucket}><td>{AGE[a.bucket]}</td><td className="num">{num(a.count)}</td><td><div className="row"><Bar value={a.bytes} max={d.usedBytes} /><span className="muted" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>{formatSize(a.bytes)}</span></div></td></tr>
          ))}</tbody></table>
        </div>
        <div style={{ flex: 1, minWidth: 280 }}>
          <h3>Senders using the most space</h3>
          {d.topSenders.length === 0 ? <div className="muted">No received mail yet.</div> : (
            <table className="table"><tbody>{d.topSenders.map((s) => (
              <tr key={s.address}><td className="ellipsis" style={{ maxWidth: 220 }}>{s.address}</td><td className="num">{num(s.count)}</td><td className="muted" style={{ whiteSpace: "nowrap" }}>{formatSize(s.bytes)}</td></tr>
            ))}</tbody></table>
          )}
        </div>
      </div>
    </>
  );
}
