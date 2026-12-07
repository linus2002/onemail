"use client";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleAlert, RefreshCw } from "lucide-react";
import { api } from "../api";
import { formatSize } from "../mail/types";
import { fmt as fmtDate } from "../time";
import { errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";

type Status = {
  checkedAt: string; overall: "ok" | "warning" | "critical";
  problems: { level: "critical" | "warning"; text: string }[];
  services: { kind: string; label: string; running: number; lastSeenAt: string | null; hosts: string[] }[];
  queue: { due: number; backlogMinutes: number; running: number; failed24h: number; failedByQueue: { queue: string; n: number; last_error: string | null }[] };
  deliveries: { sent24h: number; bounced24h: number; failed24h: number; waiting: number; oldestWaitingAt: string | null; waitingReasons: { reason: string; n: number }[]; outboundMode: string };
  storage: { usedBytes: number; quotaBytes: number; nearlyFull: number; diskFreeBytes: number | null; diskTotalBytes: number | null; databaseBytes: number };
  backups: { enabled: boolean; lastSnapshotAt: string | null; freeBytes: number | null };
  domains: { name: string; issue: string }[];
};
const I = { size: 16, strokeWidth: 1.6 } as const;

/** Admin console → Status: services, queue, deliveries, storage, backups, with problems first. Refreshes every 30 seconds. */
export function StatusSection() {
  const [s, setS] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { api<Status>("admin/status").then((r) => { setS(r); setError(null); }, (e) => setError(errText(e))); }, []);
  useEffect(() => { load(); const t = setInterval(load, 30_000); return () => clearInterval(t); }, [load]);
  const card = (title: string, children: React.ReactNode) => <div className="admin-card" style={{ display: "grid", gap: 6 }}><h3 style={{ margin: 0 }}>{title}</h3>{children}</div>;
  const n = (x: number) => x.toLocaleString();
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Status</h2><button className="btn" onClick={load}><RefreshCw {...I} />Refresh</button></div>
      {error && <LoadError error={error} onRetry={load} what="the status" />}
      {s && <>
        <div className={`banner${s.overall === "ok" ? "" : " error"}`} role="status" style={{ display: "block" }}>
          {s.overall === "ok" ? <><CheckCircle2 {...I} style={{ verticalAlign: -3 }} /> Everything is working.</>
            : s.problems.map((p, i) => <div key={i}>{p.level === "critical" ? <CircleAlert {...I} style={{ verticalAlign: -3 }} /> : <AlertTriangle {...I} style={{ verticalAlign: -3 }} />} {p.text}</div>)}
          <div className="muted" style={{ fontSize: 11 }}>Checked {fmtDate(s.checkedAt)}</div>
        </div>
        <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", marginTop: 14 }}>
          {card("Services", <table className="table" style={{ fontSize: 12.5 }}><tbody>{s.services.map((x) => (
            <tr key={x.kind}><td>{x.label}</td><td>{x.running ? <span className="att-status accepted">Running{x.running > 1 ? ` ×${x.running}` : ""}</span> : x.lastSeenAt ? <span className="att-status declined">Stopped</span> : <span className="muted">Not started</span>}</td>
              <td className="muted" style={{ fontSize: 11 }}>{x.running ? x.hosts.join(", ") : x.lastSeenAt ? `last seen ${fmtDate(x.lastSeenAt)}` : ""}</td></tr>
          ))}</tbody></table>)}
          {card("Outgoing mail, last 24 hours", <>
            <div className="row" style={{ gap: 16, flexWrap: "wrap" }}><span><strong>{n(s.deliveries.sent24h)}</strong> delivered</span><span><strong>{n(s.deliveries.bounced24h)}</strong> bounced</span><span><strong>{n(s.deliveries.failed24h)}</strong> gave up</span></div>
            <div className={s.deliveries.waiting ? "" : "muted"}>{s.deliveries.waiting ? `${n(s.deliveries.waiting)} waiting to be delivered${s.deliveries.oldestWaitingAt ? `, the oldest since ${fmtDate(s.deliveries.oldestWaitingAt)}` : ""}` : "Nothing waiting."}</div>
            {s.deliveries.waitingReasons.map((r) => <div key={r.reason} className="muted" style={{ fontSize: 11.5 }}>{r.n} × {r.reason}</div>)}
            <div className="muted" style={{ fontSize: 11 }}>Sending {s.deliveries.outboundMode === "relay" ? "through a relay" : "directly to recipients' servers"}.</div>
          </>)}
          {card("Job queue", <>
            <div>{s.queue.due ? `${n(s.queue.due)} jobs waiting, ${s.queue.backlogMinutes} minutes behind` : "Up to date"} · {s.queue.running} running</div>
            <div className={s.queue.failed24h ? "" : "muted"}>{s.queue.failed24h ? `${n(s.queue.failed24h)} failed in the last day:` : "No failures in the last day."}</div>
            {s.queue.failedByQueue.map((f) => <div key={f.queue} className="muted" style={{ fontSize: 11.5 }}>{f.queue}: {f.n}{f.last_error ? ` (${f.last_error.slice(0, 120)})` : ""}</div>)}
          </>)}
          {card("Storage", <>
            <div>Mailboxes use {formatSize(s.storage.usedBytes)} of {formatSize(s.storage.quotaBytes)}{s.storage.nearlyFull ? ` · ${s.storage.nearlyFull} nearly full` : ""}</div>
            {s.storage.diskFreeBytes !== null && s.storage.diskTotalBytes ? <div className="muted">Disk: {formatSize(s.storage.diskFreeBytes)} free of {formatSize(s.storage.diskTotalBytes)}</div> : null}
            <div className="muted">Database: {formatSize(s.storage.databaseBytes)}</div>
          </>)}
          {card("Backups", <div className={s.backups.enabled ? "" : "error"}>{!s.backups.enabled ? "Turned off" : s.backups.lastSnapshotAt ? `Last backup ${fmtDate(s.backups.lastSnapshotAt)}` : "No backup yet"}{s.backups.freeBytes !== null ? <span className="muted"> · {formatSize(s.backups.freeBytes)} free</span> : null}</div>)}
          {card("Domains", s.domains.length ? s.domains.map((d) => <div key={d.name}><strong>{d.name}</strong>: <span className="muted">{d.issue}</span></div>) : <div className="muted">All set up.</div>)}
        </div>
      </>}
    </div>
  );
}
