"use client";
/**
 * Settings → Import mail: .mbox exports and .eml files into a folder of this mailbox.
 * The file is read and split here, in the browser, and uploaded in batches (see server/mail/mail-import.ts),
 * so large files work and an interrupted import can just be run again (messages already there are skipped).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { FileUp, Square } from "lucide-react";
import { api } from "../api";
import { useToast } from "./ui";
import { mboxMessages } from "./mbox";
import { formatSize, type Folder } from "./types";
import { templateFolderIds } from "./folders";
import { t } from "../i18n";

const BATCH_BYTES = 16 * 1024 * 1024;
const BATCH_MESSAGES = 100;
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
const PST_CHUNK = 8 * 1024 * 1024;
/** "" in the folder list: a new folder named after the file. */
const NEW_FOLDER = "";

type PstImport = { id: string; fileName: string; sizeBytes: number; receivedBytes: number; status: "uploading" | "queued" | "running" | "done" | "failed" | "stopped"; progress: { imported: number; duplicates: number; skipped: number; folders: number; errors: string[] }; error: string | null; createdAt: string };
/** Translated where shown. */
const PST_STATUS: Record<PstImport["status"], string> = { uploading: "uploading", queued: "waiting to start", running: "importing", done: "finished", failed: "stopped by an error", stopped: "stopped" };

type Progress = { file: string; bytesDone: number; bytesTotal: number; imported: number; duplicates: number; skipped: number; errors: string[]; state: "running" | "done" | "stopped" | "failed" | "full" };

/** `visible`: the Settings tab is in front: only then it follows a PST import's progress. */
export function ImportMail({ mailboxId, folders, canChange, onImported, visible = true }: { mailboxId: string; folders: Folder[]; canChange: boolean; onImported?: () => void; visible?: boolean }) {
  const toast = useToast();
  const tpl = templateFolderIds(folders);
  const targets = folders.filter((f) => ["inbox", "sent", "archive", "custom"].includes(f.kind) && !tpl.has(f.id));
  const [folderId, setFolderId] = useState(NEW_FOLDER);
  const [pst, setPst] = useState<PstImport[]>([]);
  const [uploading, setUploading] = useState<{ file: string; done: number; total: number } | null>(null);
  const loadPst = useCallback(() => api<PstImport[]>(`mailboxes/${mailboxId}/imports`).then(setPst, () => undefined), [mailboxId]);
  useEffect(() => { void loadPst(); }, [loadPst]);
  // The worker imports PST files in the background: refresh while one is in progress.
  const active = pst.some((i) => i.status === "queued" || i.status === "running");
  useEffect(() => {
    if (!active || !visible) return;
    void loadPst();
    const t = setInterval(() => { void loadPst(); onImported?.(); }, 3000);
    return () => clearInterval(t);
  }, [active, visible, loadPst, onImported]);
  const [progress, setProgress] = useState<Progress | null>(null);
  const stop = useRef(false);
  const targetRef = useRef("");
  const input = useRef<HTMLInputElement>(null);

  const upload = async (batch: Blob[], p: Progress, final: boolean) => {
    const form = new FormData();
    form.set("folderId", targetRef.current);
    form.set("fileName", p.file);
    if (final) form.set("final", "1");
    batch.forEach((b, i) => form.append("message", b, `m${i}.eml`));
    const body = await api<{ imported: number; duplicates: number; skipped: number; overQuota: boolean; errors: string[] }>(`mailboxes/${mailboxId}/import`, { form });
    p.imported += body.imported; p.duplicates += body.duplicates; p.skipped += body.skipped;
    for (const e of body.errors) if (!p.errors.includes(e) && p.errors.length < 10) p.errors.push(e);
    return body.overQuota;
  };

  /** Outlook .pst: upload in chunks (resuming at the server's offset), then the worker imports it. */
  const runPst = async (file: File) => {
    let imp: PstImport;
    try { imp = await api<PstImport>(`mailboxes/${mailboxId}/imports`, { body: { fileName: file.name, sizeBytes: file.size, folderId: folderId || null } }); }
    catch (e) { toast({ text: e instanceof Error ? e.message : String(e), kind: "error" }); return false; }
    let offset = 0;
    setUploading({ file: file.name, done: 0, total: file.size });
    try {
      while (offset < file.size) {
        if (stop.current) { await api(`mailboxes/${mailboxId}/imports/${imp.id}/stop`, { method: "POST" }); toast({ text: t("Upload stopped") }); return false; }
        const chunk = file.slice(offset, offset + PST_CHUNK);
        let tries = 0;
        for (;;) {
          const res = await fetch(`/api/mailboxes/${mailboxId}/imports/${imp.id}/chunk?offset=${offset}`, { method: "PUT", body: chunk, headers: { "Content-Type": "application/octet-stream" }, credentials: "same-origin" }).catch(() => null);
          const body = res ? await res.json().catch(() => null) as { receivedBytes?: number; error?: { message: string } } | null : null;
          if (res?.ok && typeof body?.receivedBytes === "number") { offset = body.receivedBytes; break; }
          // A dropped connection: wait and resend from where the server is.
          if (!res || res.status >= 500) { if (++tries > 5) throw new Error(t("The connection keeps dropping. Try again later: the upload continues where it stopped.")); await new Promise((r) => setTimeout(r, 2000 * tries)); continue; }
          throw new Error(body?.error?.message ?? t("The upload failed"));
        }
        setUploading({ file: file.name, done: offset, total: file.size });
      }
      await api(`mailboxes/${mailboxId}/imports/${imp.id}/finish`, { method: "POST" });
      toast({ text: t("Uploaded. The import continues in the background; you can leave this page.") });
      return true;
    } catch (e) {
      toast({ text: e instanceof Error ? e.message : String(e), kind: "error" });
      return false;
    } finally {
      setUploading(null);
      void loadPst();
    }
  };

  const run = async (files: File[]) => {
    if (!files.length) return;
    stop.current = false;
    for (const file of files) {
      if (/\.pst$/i.test(file.name)) { if (!(await runPst(file))) break; continue; }
      // mbox / eml into a new folder named after the file.
      let target = folderId;
      if (!target) {
        try { target = (await api<{ id: string }>(`mailboxes/${mailboxId}/folders`, { body: { name: file.name.replace(/\.(mbox|mbx|eml)$/i, "").slice(0, 100) || t("Imported"), parentId: null } })).id; }
        catch (e) { toast({ text: t("{error}. Choose an existing folder instead.", { error: e instanceof Error ? e.message : String(e) }) }); break; }
        onImported?.();
      }
      targetRef.current = target;
      const p: Progress = { file: file.name, bytesDone: 0, bytesTotal: file.size, imported: 0, duplicates: 0, skipped: 0, errors: [], state: "running" };
      setProgress({ ...p });
      let batch: Blob[] = [], size = 0;
      try {
        // .eml files are one message each; anything else is read as mbox (a file without separators is one message too).
        const source = /\.eml$/i.test(file.name) ? (async function* () { yield { blob: file as Blob, offset: file.size }; })() : mboxMessages(file);
        for await (const { blob, offset } of source) {
          if (stop.current) { p.state = "stopped"; break; }
          if (blob.size > MAX_MESSAGE_BYTES) { p.skipped++; if (p.errors.length < 10) p.errors.push(t("A message of {size} is larger than the 50 MB limit", { size: formatSize(blob.size) })); continue; }
          if (batch.length && (size + blob.size > BATCH_BYTES || batch.length >= BATCH_MESSAGES)) {
            if (await upload(batch, p, false)) { p.state = "full"; break; }
            batch = []; size = 0;
          }
          batch.push(blob); size += blob.size;
          p.bytesDone = offset;
          setProgress({ ...p });
        }
        if (p.state === "running" && batch.length) { if (await upload(batch, p, true)) p.state = "full"; }
        if (p.state === "running") { p.state = "done"; p.bytesDone = file.size; }
      } catch (e) {
        p.state = "failed";
        p.errors.unshift(e instanceof Error ? e.message : String(e));
      }
      setProgress({ ...p });
      onImported?.();
      if (p.state !== "done") break;
    }
  };

  if (!canChange) return <div className="muted">{t("Only people who can organize this mailbox can import mail into it.")}</div>;
  const busy = progress?.state === "running" || uploading !== null;
  const pct = progress && progress.bytesTotal ? Math.round((progress.bytesDone / progress.bytesTotal) * 100) : 0;
  return (
    <div style={{ display: "grid", gap: 14, maxWidth: 640 }}>
      <p className="muted" style={{ margin: 0 }}>
        {t("Bring in mail you exported from another program: Outlook data files (.pst), .mbox files (Thunderbird, Apple Mail, Gmail Takeout and most others) or individual .eml messages.")}{" "}
        {t("Messages keep their date and, when the export recorded it, whether they were read, flagged or answered. Spam checks and filters don't run on imported mail.")}
      </p>
      <label className="muted" style={{ display: "grid", gap: 4, maxWidth: 320 }}>{t("Import into")}
        <select className="input" value={folderId} disabled={busy} onChange={(e) => setFolderId(e.target.value)}>
          <option value={NEW_FOLDER}>{t("A new folder named after the file")}</option>
          {targets.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
        </select>
      </label>
      <div className="row">
        <input ref={input} type="file" accept=".pst,.mbox,.mbx,.eml,application/mbox,message/rfc822,application/vnd.ms-outlook" multiple hidden onChange={(e) => { const files = [...(e.target.files ?? [])]; e.target.value = ""; void run(files); }} />
        <button className="btn btn-primary" disabled={busy || !folderId} onClick={() => input.current?.click()}><FileUp size={16} strokeWidth={1.6} />{t("Choose files…")}</button>
        {busy && <button className="btn" onClick={() => { stop.current = true; toast({ text: t("Stopping after the current batch") }); }}><Square size={14} strokeWidth={1.8} />{t("Stop")}</button>}
      </div>
      <div className="muted" style={{ fontSize: 11.5 }}>
        {t("Keep this tab open while a file uploads (and while .mbox and .eml files import). An Outlook file then imports in the background, keeping its folders, and you're notified when it's done.")}{" "}
        {t("If anything stops, choose the same file again: messages already imported are skipped. Outlook calendar, contacts and tasks, and Deleted Items, Junk, Drafts and Outbox, aren't imported.")}
      </div>
      {uploading && (
        <div className="banner" style={{ display: "grid", gap: 6 }}>
          <div><strong>{uploading.file}</strong> — {t("uploading… {n}%", { n: Math.round((uploading.done / uploading.total) * 100) })}</div>
          <div className="meter"><span style={{ width: `${(uploading.done / uploading.total) * 100}%` }} /></div>
          <div className="muted" style={{ fontSize: 12 }}>{t("{done} of {total}", { done: formatSize(uploading.done), total: formatSize(uploading.total) })}</div>
        </div>
      )}
      {pst.length > 0 && (
        <div style={{ display: "grid", gap: 8 }}>
          <div style={{ fontWeight: 500 }}>{t("Outlook imports")}</div>
          {pst.map((i) => (
            <div key={i.id} className="banner" style={{ display: "grid", gap: 4 }}>
              <div className="row" style={{ justifyContent: "space-between" }}>
                <span><strong>{i.fileName}</strong> — {t(PST_STATUS[i.status])}{i.status === "uploading" ? ` (${Math.round((i.receivedBytes / i.sizeBytes) * 100)}%)` : ""}</span>
                {["uploading", "queued", "running"].includes(i.status) && !uploading && <button className="btn" onClick={() => void api(`mailboxes/${mailboxId}/imports/${i.id}/stop`, { method: "POST" }).then(loadPst, (e: Error) => toast({ text: e.message, kind: "error" }))}><Square size={14} strokeWidth={1.8} />{t("Stop")}</button>}
              </div>
              {i.status !== "uploading" && <div className="muted" style={{ fontSize: 12 }}>{t("{imported} imported · {duplicates} already there · {skipped} skipped", { imported: i.progress.imported.toLocaleString(), duplicates: i.progress.duplicates.toLocaleString(), skipped: i.progress.skipped.toLocaleString() })}{i.progress.folders ? ` · ${t("{n} folders", { n: i.progress.folders })}` : ""} · {formatSize(i.sizeBytes)}</div>}
              {i.error && <div className="error" style={{ fontSize: 12 }}>{i.error}</div>}
              {i.progress.errors.length > 0 && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>{i.progress.errors.slice(0, 5).map((e) => <li key={e}>{e}</li>)}</ul>}
            </div>
          ))}
        </div>
      )}
      {progress && (
        <div className="banner" style={{ display: "grid", gap: 6 }}>
          <div><strong>{progress.file}</strong> — {progress.state === "running" ? t("importing… {n}%", { n: pct }) : progress.state === "done" ? t("finished") : progress.state === "stopped" ? t("stopped") : progress.state === "full" ? t("stopped: the mailbox is full") : t("stopped by an error")}</div>
          <div className="meter"><span style={{ width: `${progress.state === "done" ? 100 : pct}%` }} /></div>
          <div className="muted" style={{ fontSize: 12 }}>
            {t("{imported} imported · {duplicates} already there · {skipped} skipped", { imported: progress.imported.toLocaleString(), duplicates: progress.duplicates.toLocaleString(), skipped: progress.skipped.toLocaleString() })} · {t("{done} of {total} read", { done: formatSize(progress.bytesDone), total: formatSize(progress.bytesTotal) })}
          </div>
          {progress.errors.length > 0 && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>{progress.errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        </div>
      )}
    </div>
  );
}
