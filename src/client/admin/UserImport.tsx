"use client";
import { useRef, useState } from "react";
import { Download, FileUp, Upload } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal } from "../mail/ui";
import { accessNow } from "./Roles";
import { readSpreadsheet } from "../spreadsheet";

const I = { size: 16, strokeWidth: 1.6 } as const;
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
  const file = useRef<HTMLInputElement>(null);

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
    const shareable = results.results.filter((r) => r.link || r.password);
    return (
      <Modal title="Import finished" onClose={onClose}>
        <div>{mode === "invite" ? `${results.invited} invited` : `${results.created} accounts created`}{results.skipped ? `, ${results.skipped} skipped` : ""}{results.failed ? `, ${results.failed} failed` : ""}.</div>
        {shareable.length > 0 && (
          <div className="banner">
            {mode === "create" ? "Download the temporary passwords now: they won't be shown again. People must choose a new password when they first sign in." : "Download the invitation links for people who weren't emailed. Each link works once and expires in 7 days."}
          </div>
        )}
        <div style={{ maxHeight: "40vh", overflowY: "auto" }}>
          <table className="table" style={{ fontSize: 12 }}><tbody>{results.results.map((r) => (
            <tr key={r.line}><td className="muted">{r.line}</td><td>{r.address}</td>
              <td className={r.status === "failed" || r.status === "skipped" ? "error" : ""}>{r.status === "invited" ? (r.emailed ? "Invited · emailed" : "Invited · share the link") : r.status === "created" ? (r.password ? "Created · temporary password" : "Created") : r.status === "skipped" ? "Skipped" : "Failed"}
                {r.message && <div style={{ fontSize: 11 }}>{r.message}</div>}</td></tr>
          ))}</tbody></table>
        </div>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={() => download(`user-import-results.csv`, ["Line,Address,Status,Invitation link,Temporary password,Note", ...results.results.map((r) => [r.line, r.address, r.status, r.link ?? "", r.password ?? "", r.message ?? ""].map(cell).join(","))].join("\r\n") + "\r\n")}><Download {...I} />Download results</button>
          <button className="btn btn-primary" onClick={onClose}>Done</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Import users" onClose={onClose}>
      <div style={{ display: "grid", gap: 10, width: "min(760px, 86vw)", maxWidth: "100%", minWidth: 0 }}>
        <div className="seg" style={{ justifySelf: "start" }}>
          <button className={mode === "invite" ? "on" : ""} onClick={() => { setMode("invite"); void check(csv, "invite"); }}>Send invitations</button>
          <button className={mode === "create" ? "on" : ""} onClick={() => { setMode("create"); void check(csv, "create"); }}>Create accounts now</button>
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>
          {mode === "invite" ? "Each person gets a one-time link to choose their own password. Up to 1,000 people per file."
            : "Accounts and mailboxes are ready immediately (for example, to migrate mail into them). Use the Password column or let us generate one; people must change it at first sign-in. Up to 200 people per file."}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>
          Columns: <strong>Name</strong> (or First name + Last name) and <strong>Email</strong> (the new address, or just the part before @ for your primary domain) are required. Optional: Personal email{mode === "invite" ? " (where the invitation is sent)" : " (becomes the recovery email)"}, Role (user or admin{accessNow().full ? "" : ", admins need an administrator"}), Quota (GB), Admin role{mode === "create" ? ", Password" : ""}.{" "}
          <button className="link-btn" onClick={() => download("user-import-template.csv", TEMPLATE)}>Download a template</button>
        </div>
        <div className="row">
          <input ref={file} type="file" accept=".csv,.xlsx,.xlsm,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; setPreview(null);
              void readSpreadsheet(f).then((t) => { setCsv(t); void check(t); }, (err: Error) => { setCsv(""); setError(err.message); }); }} />
          <button className="btn" onClick={() => file.current?.click()}><FileUp {...I} />Choose a CSV or Excel file</button>
          <span className="muted" style={{ fontSize: 11.5 }}>or paste below</span>
        </div>
        <textarea className="input" rows={5} value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(null); }} onBlur={() => void check()} placeholder={TEMPLATE} style={{ fontFamily: "monospace", fontSize: 11.5, width: "100%", boxSizing: "border-box", resize: "vertical" }} />
        {error && <div className="error">{error}</div>}
        {preview && (
          <>
            <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
              <strong>{preview.ready} of {preview.rows.length} ready</strong>
              {preview.unknownColumns.length > 0 && <span className="muted" style={{ fontSize: 11.5 }}>Ignored columns: {preview.unknownColumns.join(", ")}</span>}
            </div>
            <div style={{ maxHeight: "34vh", overflowY: "auto" }}>
              <table className="table" style={{ fontSize: 12 }}>
                <thead><tr><th>Line</th><th>Address</th><th>Name</th><th>Role</th><th>Details</th></tr></thead>
                <tbody>{preview.rows.map((r) => (
                  <tr key={r.line} style={r.errors.length ? { background: "color-mix(in srgb, var(--danger) 8%, transparent)" } : undefined}>
                    <td className="muted">{r.line}</td><td>{r.address || "—"}</td><td>{r.displayName || "—"}</td>
                    <td>{r.role === "admin" ? "Admin" : "User"}{r.adminRole ? ` · ${r.adminRole}` : ""}</td>
                    <td>{r.errors.length ? <span className="error">{r.errors.join("; ")}</span>
                      : <span className="muted">{[r.quotaGb ? `${r.quotaGb} GB` : null, r.notifyEmail ? `${mode === "invite" ? "invite to" : "recovery"} ${r.notifyEmail}` : null, mode === "create" ? (r.hasPassword ? "password from file" : "password generated") : null].filter(Boolean).join(" · ") || "Ready"}</span>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            {preview.ready < preview.rows.length && <div className="muted" style={{ fontSize: 11.5 }}>Rows with problems are skipped. Fix them in the file and import again, or import the ready rows now.</div>}
          </>
        )}
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={sendEmails} onChange={(e) => setSendEmails(e.target.checked)} />
          {mode === "invite" ? "Email the invitation to each person's personal email (when the file has one)" : "Ask people to confirm their personal email as a recovery address"}</label>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !preview || !preview.ready} onClick={() => void run()}><Upload {...I} />{busy ? "Working…" : mode === "invite" ? `Invite ${preview?.ready ?? ""}` : `Create ${preview?.ready ?? ""} accounts`}</button>
        </div>
      </div>
    </Modal>
  );
}
