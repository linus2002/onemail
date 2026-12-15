"use client";
import { useRef, useState } from "react";
import { Download, FileUp, Upload } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal } from "../mail/ui";
import { askConfirm } from "../apps/dialogs";
import { accessNow } from "./Roles";
import { useAdminDirty } from "./dirty";
import { readSpreadsheet } from "../spreadsheet";
import { t as tr } from "../i18n";

const I = { size: 16, strokeWidth: 1.6 } as const;
/** Puts elements where a translated text has {placeholders}. */
const fill = (s: string, parts: Record<string, React.ReactNode>) => s.split(/\{(\w+)\}/).map((p, i) => (i % 2 ? <span key={i}>{parts[p] ?? `{${p}}`}</span> : p));
/** CSV column names stay as they are in every language: they must match the file. */
const COLS = { personal: "Personal email", role: "Role", user: "user", admin: "admin", quota: "Quota (GB)", adminRole: "Admin role", password: "Password", first: "First name", last: "Last name" };
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
type Mode = "invite" | "create";
interface Row { line: number; address: string; displayName: string; role: string; adminRole: string | null; quotaGb: number | null; notifyEmail: string | null; hasPassword: boolean; errors: string[] }
interface Preview { rows: Row[]; ready: number; columns: string[]; unknownColumns: string[] }
interface Result { line: number; address: string; status: "invited" | "created" | "skipped" | "failed"; message?: string; link?: string; emailed?: boolean; password?: string }

const TEMPLATE = "Name,Email,Personal email,Role,Quota (GB),Admin role,Password\r\nAda Lovelace,ada,ada@home.example,user,10,,\r\nAlan Turing,alan,,admin,,,\r\n";
const cell = (v: string | number | boolean | null | undefined) => { let s = v === null || v === undefined ? "" : String(v); if (/^[=+\-@]/.test(s)) s = `'${s}`; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function ImportUsersModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [csv, setCsv] = useState("");
  const [mode, setMode] = useState<Mode>("invite");
  const [sendEmails, setSendEmails] = useState(true);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [results, setResults] = useState<{ results: Result[]; invited: number; created: number; skipped: number; failed: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  // Temporary passwords and invitation links are shown only here: closing before downloading them loses them.
  const shareable = results ? results.results.filter((r) => r.link || r.password) : [];
  const dirty = results ? shareable.length > 0 && !downloaded : Boolean(csv.trim()) && !busy;
  useAdminDirty(dirty);

  const check = async (text = csv, m = mode) => {
    setError(null); setPreview(null);
    if (!text.trim()) return;
    setBusy(true);
    try { setPreview(await api<Preview>("admin/users/import/preview", { body: { csv: text, mode: m } })); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const run = async () => {
    setError(null); setBusy(true);
    try { setResults(await api("admin/users/import", { body: { csv, mode, sendEmails } })); onDone(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  if (results) {
    return (
      <Modal title={tr("Import finished")} onClose={onClose} dirty={dirty}
        confirmClose={tr("The temporary passwords and invitation links won't be shown again. Close without downloading them?")}>
        <div>{[
          mode === "invite" ? tr("{n} invited", { n: results.invited }) : tr(results.created === 1 ? "{n} account created" : "{n} accounts created", { n: results.created }),
          results.skipped ? tr("{n} skipped", { n: results.skipped }) : "",
          results.failed ? tr("{n} failed", { n: results.failed }) : "",
        ].filter(Boolean).join(", ")}.</div>
        {shareable.length > 0 && (
          <div className="banner">
            {mode === "create" ? tr("Download the temporary passwords now: they won't be shown again. People must choose a new password when they first sign in.") : tr("Download the invitation links for people who weren't emailed. Each link works once and expires in 7 days.")}
          </div>
        )}
        <div style={{ maxHeight: "40vh", overflowY: "auto" }}>
          <table className="table" style={{ fontSize: 12 }}><tbody>{results.results.map((r) => (
            <tr key={r.line}><td className="muted">{r.line}</td><td>{r.address}</td>
              <td className={r.status === "failed" || r.status === "skipped" ? "error" : ""}>{r.status === "invited" ? (r.emailed ? tr("Invited · emailed") : tr("Invited · share the link")) : r.status === "created" ? (r.password ? tr("Created · temporary password") : tr("Created")) : r.status === "skipped" ? tr("Skipped") : tr("Failed")}
                {r.message && <div style={{ fontSize: 11 }}>{r.message}</div>}</td></tr>
          ))}</tbody></table>
        </div>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={() => { download(`user-import-results.csv`, ["Line,Address,Status,Invitation link,Temporary password,Note", ...results.results.map((r) => [r.line, r.address, r.status, r.link ?? "", r.password ?? "", r.message ?? ""].map(cell).join(","))].join("\r\n") + "\r\n"); setDownloaded(true); }}><Download {...I} />{tr("Download results")}</button>
          <button className="btn btn-primary" onClick={async () => {
            // Same guard as closing the dialog: the passwords and links are shown only this once.
            if (dirty && !await askConfirm(tr("The temporary passwords and invitation links won't be shown again. Close without downloading them?"), { title: tr("Discard changes?"), ok: tr("Close without downloading"), danger: true })) return;
            onClose();
          }}>{tr("Done")}</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={tr("Import users")} onClose={onClose} dirty={dirty}>
      <div style={{ display: "grid", gap: 10, width: "min(760px, 86vw)", maxWidth: "100%", minWidth: 0 }}>
        <div className="seg" style={{ justifySelf: "start" }}>
          <button className={mode === "invite" ? "on" : ""} onClick={() => { setMode("invite"); void check(csv, "invite"); }}>{tr("Send invitations")}</button>
          <button className={mode === "create" ? "on" : ""} onClick={() => { setMode("create"); void check(csv, "create"); }}>{tr("Create accounts now")}</button>
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>
          {mode === "invite" ? tr("Each person gets a one-time link to choose their own password. Up to 1,000 people per file.")
            : tr("Accounts and mailboxes are ready immediately (for example, to migrate mail into them). Use the {password} column or let us generate one; people must change it at first sign-in. Up to 200 people per file.", { password: COLS.password })}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>
          {fill(tr("Columns: {name} (or {first} + {last}) and {email} (the new address, or just the part before @ for your primary domain) are required."), { name: <strong>Name</strong>, email: <strong>Email</strong>, first: COLS.first, last: COLS.last })}{" "}
          {mode === "invite"
            ? tr("Optional: {personal} (where the invitation is sent), {role} ({user} or {admin}), {quota}, {adminRole}.", COLS)
            : tr("Optional: {personal} (becomes the recovery email), {role} ({user} or {admin}), {quota}, {adminRole}, {password}.", COLS)}
          {accessNow().full ? "" : ` ${tr("Only an administrator can add admins.")}`}{" "}
          <button className="link-btn" onClick={() => download("user-import-template.csv", TEMPLATE)}>{tr("Download a template")}</button>
        </div>
        <div className="row">
          <input ref={file} type="file" accept=".csv,.xlsx,.xlsm,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; setPreview(null);
              void readSpreadsheet(f).then((t) => { setCsv(t); void check(t); }, (err: Error) => { setCsv(""); setError(err.message); }); }} />
          <button className="btn" onClick={() => file.current?.click()}><FileUp {...I} />{tr("Choose a CSV or Excel file")}</button>
          <span className="muted" style={{ fontSize: 11.5 }}>{tr("or paste below")}</span>
        </div>
        <textarea className="input" rows={5} value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(null); }} onBlur={() => void check()} placeholder={TEMPLATE} style={{ fontFamily: "monospace", fontSize: 11.5, width: "100%", boxSizing: "border-box", resize: "vertical" }} />
        {error && <div className="error">{error}</div>}
        {preview && (
          <>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <strong>{tr("{ready} of {total} ready", { ready: preview.ready, total: preview.rows.length })}</strong>
              {preview.unknownColumns.length > 0 && <span className="muted" style={{ fontSize: 11.5 }}>{tr("Ignored columns: {columns}", { columns: preview.unknownColumns.join(", ") })}</span>}
            </div>
            <div style={{ maxHeight: "34vh", overflowY: "auto" }}>
              <table className="table" style={{ fontSize: 12 }}>
                <thead><tr><th>{tr("Line")}</th><th>{tr("Address")}</th><th>{tr("Name")}</th><th>{tr("Role")}</th><th>{tr("Details")}</th></tr></thead>
                <tbody>{preview.rows.map((r) => (
                  <tr key={r.line} style={r.errors.length ? { background: "color-mix(in srgb, var(--danger) 8%, transparent)" } : undefined}>
                    <td className="muted">{r.line}</td><td>{r.address || "—"}</td><td>{r.displayName || "—"}</td>
                    <td>{r.role === "admin" ? tr("Admin") : tr("User")}{r.adminRole ? ` · ${r.adminRole}` : ""}</td>
                    <td>{r.errors.length ? <span className="error">{r.errors.join("; ")}</span>
                      : <span className="muted">{[r.quotaGb ? `${r.quotaGb} GB` : null, r.notifyEmail ? (mode === "invite" ? tr("invite to {email}", { email: r.notifyEmail }) : tr("recovery {email}", { email: r.notifyEmail })) : null, mode === "create" ? (r.hasPassword ? tr("password from file") : tr("password generated")) : null].filter(Boolean).join(" · ") || tr("Ready")}</span>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            {preview.ready < preview.rows.length && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Rows with problems are skipped. Fix them in the file and import again, or import the ready rows now.")}</div>}
          </>
        )}
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={sendEmails} onChange={(e) => setSendEmails(e.target.checked)} />
          {mode === "invite" ? tr("Email the invitation to each person's personal email (when the file has one)") : tr("Ask people to confirm their personal email as a recovery address")}</label>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className="btn btn-primary" disabled={busy || !preview || !preview.ready} onClick={() => void run()}><Upload {...I} />{busy ? tr("Working…") : mode === "invite" ? tr("Invite {n}", { n: preview?.ready ?? "" }) : tr((preview?.ready ?? 0) === 1 ? "Create {n} account" : "Create {n} accounts", { n: preview?.ready ?? "" })}</button>
        </div>
      </div>
    </Modal>
  );
}
