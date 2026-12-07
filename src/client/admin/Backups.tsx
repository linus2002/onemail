"use client";
import { useCallback, useEffect, useState } from "react";
import { ArchiveRestore, DatabaseBackup, RefreshCw, UserRoundCheck } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { formatSize } from "../mail/types";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { can } from "./Roles";

type Overview = {
  enabled: boolean; keepDays: number; lastRun: string | null;
  mailboxes: { mailboxId: string; address: string; displayName: string; snapshots: number; lastAt: string; messageCount: number; sizeBytes: number; state: "active" | "disabled" | "gone" }[];
  restores: { id: string; mailboxId: string; status: string; parts: { mail: boolean; contacts: boolean; calendar: boolean }; restored: { messages: number; contacts: number; events: number; skipped: number }; folderName: string | null; error: string | null; createdAt: string; finishedAt: string | null }[];
  deletedUsers: { id: string; email: string; displayName: string; updatedAt: string }[];
};
type Snap = { id: string; createdAt: string; messageCount: number; contactCount: number; eventCount: number; sizeBytes: number };
const I = { size: 16, strokeWidth: 1.6 } as const;

/** Admin console → Backups: nightly mailbox backups, restoring from them, and bringing back deleted people. */
export function BackupsSection() {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ mailboxId: string; address: string; snaps: Snap[] } | null>(null);
  const [choice, setChoice] = useState({ snapshotId: "", mail: true, contacts: true, calendar: true });
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { setError(null); api<Overview>("admin/backups").then(setD, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  // While a restore runs, refresh its progress.
  useEffect(() => {
    if (!d?.restores.some((r) => r.status === "pending" || r.status === "running")) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [d, load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const open = async (m: Overview["mailboxes"][number]) => {
    try {
      const snaps = await api<Snap[]>(`admin/backups/${m.mailboxId}/snapshots`);
      setPick({ mailboxId: m.mailboxId, address: m.address, snaps });
      setChoice({ snapshotId: snaps[0]?.id ?? "", mail: true, contacts: true, calendar: true });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const address = (id: string) => d?.mailboxes.find((m) => m.mailboxId === id)?.address ?? "a mailbox";
  return (
    <div className="admin-page">
      <h2>Backups</h2>
      {error && <LoadError error={error} onRetry={load} what="the backups" />}
      {d && <>
        <div className={d.enabled ? "muted" : "banner"} style={{ fontSize: 12.5 }}>
          {d.enabled
            ? <>Every mailbox is backed up every night, with its contacts and calendars, and backups are kept {d.keepDays} days. {d.lastRun ? `Last backup: ${fmtDate(d.lastRun)}.` : "The first backup runs shortly after the worker starts."}</>
            : <>Backups are turned off on this server (BACKUP=off). Ask whoever runs it to turn them on.</>}
        </div>

        {d.deletedUsers.length > 0 && can("users") && <>
          <h3 style={{ marginTop: 18 }}>Deleted people</h3>
          <div className="muted" style={{ fontSize: 12 }}>Bring someone back with their mailbox, contacts and calendars as they were when they were deleted.</div>
          <table className="table" style={{ maxWidth: 720 }}><tbody>
            {d.deletedUsers.map((u) => (
              <tr key={u.id}><td>{u.displayName} <span className="muted">{u.email}</span></td><td className="muted" style={{ fontSize: 11.5 }}>deleted {fmtDate(u.updatedAt, "dateLong")}</td>
                <td style={{ width: 1 }}><button className="btn" disabled={busy} onClick={async () => { if (await askConfirm(`Restore ${u.email}? Their account and mailbox are turned back on; they sign in with their old password.`)) void run(() => api(`admin/backups/deleted-users/${u.id}/restore`, { method: "POST" }), `${u.email} restored`); }}><UserRoundCheck {...I} />Restore</button></td></tr>
            ))}
          </tbody></table>
        </>}

        <h3 style={{ marginTop: 18 }}>Mailboxes</h3>
        {d.mailboxes.length === 0 ? <div className="muted">No backups yet.</div> : (
          <table className="table">
            <thead><tr><th>Mailbox</th><th>Latest backup</th><th>Messages</th><th>Backups</th><th /></tr></thead>
            <tbody>{d.mailboxes.map((m) => (
              <tr key={m.mailboxId}>
                <td>{m.displayName} <span className="muted">{m.address}</span>{m.state !== "active" && <span className="tag-pill" style={{ marginLeft: 6 }}>{m.state === "gone" ? "Removed" : "Turned off"}</span>}</td>
                <td className="muted">{fmtDate(m.lastAt)}</td><td>{m.messageCount.toLocaleString()}</td><td className="muted">{m.snapshots} · {formatSize(m.sizeBytes)}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {m.state !== "gone" && <button className="btn" disabled={busy} title="Back up this mailbox now" onClick={() => void run(() => api(`admin/backups/${m.mailboxId}/now`, { method: "POST" }), `${m.address} backed up`)}><RefreshCw {...I} /></button>}
                  {m.state !== "gone" && <button className="btn" onClick={() => void open(m)}><ArchiveRestore {...I} />Restore…</button>}
                </td>
              </tr>
            ))}</tbody>
          </table>
        )}

        {d.restores.length > 0 && <>
          <h3 style={{ marginTop: 18 }}>Recent restores</h3>
          <table className="table" style={{ fontSize: 12 }}><tbody>
            {d.restores.map((r) => (
              <tr key={r.id}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td><td>{address(r.mailboxId)}</td>
                <td><span className={`att-status ${r.status === "done" ? "accepted" : r.status === "failed" ? "declined" : "tentative"}`}>{r.status === "done" ? "Done" : r.status === "failed" ? "Failed" : "Restoring…"}</span></td>
                <td className="muted">{r.restored.messages} messages{r.folderName ? ` into “${r.folderName}”` : ""} · {r.restored.contacts} contacts · {r.restored.events} events{r.restored.skipped ? ` · ${r.restored.skipped} skipped` : ""}{r.error ? ` · ${r.error}` : ""}</td>
              </tr>
            ))}
          </tbody></table>
        </>}
      </>}

      {pick && (
        <Modal title={`Restore ${pick.address}`} onClose={() => setPick(null)}>
          <div className="muted" style={{ fontSize: 12.5 }}>Puts back what the mailbox had at that time and doesn&apos;t have now. Messages go into a new “Restored &lt;date&gt;” folder; nothing current is changed or overwritten.</div>
          <label className="muted">Backup from
            <select className="input" value={choice.snapshotId} onChange={(e) => setChoice({ ...choice, snapshotId: e.target.value })}>
              {pick.snaps.map((s) => <option key={s.id} value={s.id}>{fmtDate(s.createdAt)} · {s.messageCount.toLocaleString()} messages, {s.contactCount} contacts, {s.eventCount} events</option>)}
            </select>
          </label>
          <div className="row" style={{ flexWrap: "wrap" }}>
            {(["mail", "contacts", "calendar"] as const).map((k) => <label key={k} className="row"><input type="checkbox" checked={choice[k]} onChange={(e) => setChoice({ ...choice, [k]: e.target.checked })} />{k === "mail" ? "Missing messages" : k === "contacts" ? "Deleted contacts" : "Deleted calendar events"}</label>)}
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn btn-ghost" onClick={() => setPick(null)}>Cancel</button>
            <button className="btn btn-primary" disabled={busy || !choice.snapshotId || !(choice.mail || choice.contacts || choice.calendar)} onClick={() => {
              void run(() => api("admin/backups/restore", { body: { snapshotId: choice.snapshotId, parts: { mail: choice.mail, contacts: choice.contacts, calendar: choice.calendar } } }), "Restore started");
              setPick(null);
            }}><DatabaseBackup {...I} />Restore</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
