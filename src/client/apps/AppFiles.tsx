"use client";
/** Files attached to a note or task: list, upload (button or drop), open, remove. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import { api } from "../api";
import { useToast } from "../mail/ui";
import { askConfirm } from "./dialogs";
import { t } from "../i18n";

type AppFile = { id: string; filename: string; contentType: string; sizeBytes: number; createdAt: string };
const size = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

export function AppFiles({ kind, id, readOnly = false }: { kind: "notes" | "tasks"; id: string; readOnly?: boolean }) {
  const toast = useToast();
  const [files, setFiles] = useState<AppFile[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const base = `${kind}/${id}/files`;
  const load = useCallback(() => { void api<AppFile[]>(base).then(setFiles, () => setFiles([])); }, [base]);
  useEffect(load, [load]);

  async function upload(list: FileList | File[]) {
    setBusy(true);
    for (const f of Array.from(list)) {
      const form = new FormData(); form.append("file", f);
      try { await api(base, { method: "POST", form }); } catch (e) { toast({ text: `${f.name}: ${(e as Error).message}`, kind: "error" }); }
    }
    setBusy(false); load();
  }

  return (
    <div onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }} onDrop={(e) => { if (!e.dataTransfer.types.includes("Files")) return; e.preventDefault(); /* read-only: never let the browser open the file instead */ if (!readOnly && e.dataTransfer.files.length) void upload(e.dataTransfer.files); }}
      style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
      {files.map((f) => (
        <span key={f.id} className="tag-pill" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <a href={`/api/${base}/${f.id}`} target="_blank" rel="noreferrer" title={`${f.filename} (${size(f.sizeBytes)})`}>{f.filename.length > 32 ? `${f.filename.slice(0, 30)}…` : f.filename}</a>
          <span className="muted" style={{ fontSize: 11 }}>{size(f.sizeBytes)}</span>
          {!readOnly && <button className="icon-btn sm" title={t("Remove {name}", { name: f.filename })} onClick={async () => { if (!await askConfirm(t("Remove {name}?", { name: f.filename }), { ok: "Remove", danger: true })) return; try { await api(`${base}/${f.id}`, { method: "DELETE" }); load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } }}><X size={12} /></button>}
        </span>
      ))}
      {readOnly && files.length === 0 && <span className="muted" style={{ fontSize: 12 }}>{t("No files")}</span>}
      {!readOnly && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => input.current?.click()}><Paperclip size={16} strokeWidth={1.6} />{busy ? t("Uploading…") : t("Attach file")}</button>}
      <input ref={input} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) void upload(e.target.files); e.target.value = ""; }} />
    </div>
  );
}
