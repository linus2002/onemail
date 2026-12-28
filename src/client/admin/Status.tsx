"use client";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, CircleAlert, RefreshCw } from "lucide-react";
import { api } from "../api";
import { formatSize } from "../mail/types";
import { fmt as fmtDate, num } from "../time";
import { errText } from "../apps/dialogs";
import { t as tr } from "../i18n";
import { LoadError } from "./LoadError";

type Status = {
  checkedAt: string; overall: "ok" | "warning" | "critical";
  problems: { level: "critical" | "warning"; text: string; key?: string; vars?: Record<string, string | number> }[];
  services: { kind: string; label: string; running: number; lastSeenAt: string | null; hosts: string[]; tlsProblem?: string | null }[];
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
  const n = num;
  const bold = (text: string, value: number) => {
    // "{n} delivered": the number is shown in bold, the rest of the translated text around it.
    const [before, after] = text.split("{n}");
    return <span>{before}<strong>{n(value)}</strong>{after}</span>;
  };
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{tr("Status")}</h2><button className="btn" onClick={load}><RefreshCw {...I} />{tr("Refresh")}</button></div>
      {error && <LoadError error={error} onRetry={load} what="the status" />}
      {s && <>
        <div className={`banner${s.overall === "ok" ? "" : " error"}`} role="status" style={{ display: "block" }}>
          {s.overall === "ok" ? <><CheckCircle2 {...I} style={{ verticalAlign: -3 }} /> {tr("Everything is working.")}</>
            : s.problems.map((p, i) => <div key={i}>{p.level === "critical" ? <CircleAlert {...I} style={{ verticalAlign: -3 }} /> : <AlertTriangle {...I} style={{ verticalAlign: -3 }} />} {p.key ? tr(p.key, p.vars) : tr(p.text)}</div>)}
          <div className="muted" style={{ fontSize: 11 }}>{tr("Checked {time}", { time: fmtDate(s.checkedAt) })}</div>
        </div>
        <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", marginTop: 14 }}>
          {card(tr("Services"), <table className="table" style={{ fontSize: 12.5 }}><tbody>{s.services.map((x) => (
            <tr key={x.kind}><td>{tr(x.label)}</td><td>{x.running ? <><span className="att-status accepted">{x.running > 1 ? tr("Running ×{n}", { n: x.running }) : tr("Running")}</span>{x.tlsProblem ? <> <span className="att-status declined">{x.tlsProblem === "dav-insecure" ? tr("Refusing apps: no HTTPS") : tr("Without TLS")}</span></> : null}</> : x.lastSeenAt ? <span className="att-status declined">{tr("Stopped")}</span> : <span className="muted">{tr("Not started")}</span>}</td>
              <td className="muted" style={{ fontSize: 11 }}>{x.running ? x.hosts.join(", ") : x.lastSeenAt ? tr("last seen {time}", { time: fmtDate(x.lastSeenAt) }) : ""}</td></tr>
          ))}</tbody></table>)}
          {card(tr("Outgoing mail, last 24 hours"), <>
            <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>{bold(tr("{n} delivered"), s.deliveries.sent24h)}{bold(tr("{n} bounced"), s.deliveries.bounced24h)}{bold(tr("{n} gave up"), s.deliveries.failed24h)}</div>
            <div className={s.deliveries.waiting ? "" : "muted"}>{s.deliveries.waiting
              ? (s.deliveries.oldestWaitingAt ? tr("{n} waiting to be delivered, the oldest since {time}", { n: n(s.deliveries.waiting), time: fmtDate(s.deliveries.oldestWaitingAt) }) : tr("{n} waiting to be delivered", { n: n(s.deliveries.waiting) }))
              : tr("Nothing waiting.")}</div>
            {s.deliveries.waitingReasons.map((r) => <div key={r.reason} className="muted" style={{ fontSize: 11.5 }}>{r.n} × {r.reason}</div>)}
            <div className="muted" style={{ fontSize: 11 }}>{s.deliveries.outboundMode === "relay" ? tr("Sending through a relay.") : tr("Sending directly to recipients' servers.")}</div>
          </>)}
          {card(tr("Job queue"), <>
            <div>{s.queue.due ? tr("{n} jobs waiting, {minutes} minutes behind", { n: n(s.queue.due), minutes: s.queue.backlogMinutes }) : tr("Up to date")} · {tr("{n} running", { n: s.queue.running })}</div>
            <div className={s.queue.failed24h ? "" : "muted"}>{s.queue.failed24h ? tr("{n} failed in the last day:", { n: n(s.queue.failed24h) }) : tr("No failures in the last day.")}</div>
            {s.queue.failedByQueue.map((f) => <div key={f.queue} className="muted" style={{ fontSize: 11.5 }}>{f.queue}: {f.n}{f.last_error ? ` (${f.last_error.slice(0, 120)})` : ""}</div>)}
          </>)}
          {card(tr("Storage"), <>
            <div>{tr("Mailboxes use {used} of {total}", { used: formatSize(s.storage.usedBytes), total: formatSize(s.storage.quotaBytes) })}{s.storage.nearlyFull ? ` · ${tr("{n} nearly full", { n: s.storage.nearlyFull })}` : ""}</div>
            {s.storage.diskFreeBytes !== null && s.storage.diskTotalBytes ? <div className="muted">{tr("Disk: {free} free of {total}", { free: formatSize(s.storage.diskFreeBytes), total: formatSize(s.storage.diskTotalBytes) })}</div> : null}
            <div className="muted">{tr("Database: {size}", { size: formatSize(s.storage.databaseBytes) })}</div>
          </>)}
          {card(tr("Backups"), <div className={s.backups.enabled ? "" : "error"}>{!s.backups.enabled ? tr("Turned off") : s.backups.lastSnapshotAt ? tr("Last backup {time}", { time: fmtDate(s.backups.lastSnapshotAt) }) : tr("No backup yet")}{s.backups.freeBytes !== null ? <span className="muted"> · {tr("{size} free", { size: formatSize(s.backups.freeBytes) })}</span> : null}</div>)}
          {card(tr("Domains"), s.domains.length ? s.domains.map((d) => <div key={d.name}><strong>{d.name}</strong>: <span className="muted">{tr(d.issue)}</span></div>) : <div className="muted">{tr("All set up.")}</div>)}
        </div>
      </>}
    </div>
  );
}
