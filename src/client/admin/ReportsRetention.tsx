"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Gavel, Mail, Pencil, Play, Plus, RefreshCw, Table2, UserPlus } from "lucide-react";
import { api } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";
import { fmt as fmtDate, num, regionNow } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { folderLabel, t as tr } from "../i18n";
import { EmptyState } from "./EmptyState";

const I = { size: 16, strokeWidth: 1.6 } as const;
const fmt = (n: number) => num(n);
// Report days are UTC calendar days (that is how counters are stored), shown in the chosen language.
const shortDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(regionNow().locale, { month: "short", day: "numeric", timeZone: "UTC" });

function downloadCsv(name: string, header: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const blob = new Blob([[header, ...rows].map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ================================================================ reports
export type Counts = { received: number; spam: number; quarantined: number; rejected: number; sent: number; external_recipients: number; bounced: number };
interface Report {
  days: number; since: string; totals: Counts; daily: (Counts & { day: string })[];
  users: { mailboxId: string; address: string; displayName: string; disabled: boolean; usedBytes: number; quotaBytes: number; received: number; spam: number; sent: number; bounced: number }[];
  topSenders: { address: string; n: number }[]; topRecipients: { address: string; n: number }[];
  signIns: { ok: number; failed: number; people: number }; storage: { used: number; quota: number; mailboxes: number };
  byDomain: (Counts & { domain: string; mailboxes: number })[];
  byGroup: (Counts & { groupId: string; name: string; address: string; members: number })[];
}
type Schedule = { frequency: "off" | "weekly" | "monthly"; recipients: string[]; lastSentAt: string | null; nextAt: string | null };

export function ReportsSection() {
  const [days, setDays] = useState(30);
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<"received" | "sent" | "usedBytes" | "name">("received");
  const [scheduling, setScheduling] = useState(false);
  // Only the latest request may fill the page: a slow answer for an earlier period is dropped.
  const version = useRef(0);
  const load = useCallback(() => {
    const v = ++version.current;
    setR(null); setError(null);
    void api<Report>(`admin/reports?days=${days}`).then((x) => { if (v === version.current) setR(x); }, (e) => { if (v === version.current) setError(errText(e)); });
  }, [days]);
  useEffect(load, [load]);

  const users = useMemo(() => {
    if (!r) return [];
    const list = [...r.users];
    if (sort === "name") list.sort((a, b) => a.displayName.localeCompare(b.displayName));
    else list.sort((a, b) => b[sort] - a[sort]);
    return list;
  }, [r, sort]);

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h2>{tr("Reports")}</h2>
        <div className="row">
          <div className="seg">{[7, 30, 90].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{tr("Last {n} days", { n: d })}</button>)}</div>
          <button className="btn" onClick={load}><RefreshCw {...I} />{tr("Refresh")}</button>
          <button className="btn" onClick={() => setScheduling(true)}><Mail {...I} />{tr("Email this report")}</button>
        </div>
      </div>
      {scheduling && <ScheduleModal days={days} onClose={() => setScheduling(false)} />}
      {error ? <LoadError error={error} onRetry={load} what="the reports" /> : !r ? <LoadingMail /> : (
        <>
          <div className="tiles">
            {([["Mail received", r.totals.received], ["Mail sent", r.totals.sent], ["Moved to spam", r.totals.spam], ["Held in quarantine", r.totals.quarantined], ["Refused", r.totals.rejected], ["Bounced", r.totals.bounced]] as const).map(([l, v]) => (
              <div key={l} className="stat-tile"><span className="muted">{tr(l)}</span><span className="v">{fmt(v)}</span></div>
            ))}
            <div className="stat-tile"><span className="muted">{tr("Sign-ins")}</span><span className="v">{fmt(r.signIns.ok)}</span><span className="muted" style={{ fontSize: 11 }}>{tr(r.signIns.people === 1 ? "{n} person · {failed} failed" : "{n} people · {failed} failed", { n: r.signIns.people, failed: fmt(r.signIns.failed) })}</span></div>
            <div className="stat-tile"><span className="muted">{tr("Storage used")}</span><span className="v">{formatSize(r.storage.used)}</span><span className="muted" style={{ fontSize: 11 }}>{tr("of {quota} across {n} mailboxes", { quota: formatSize(r.storage.quota), n: r.storage.mailboxes })}</span></div>
          </div>

          <TrafficChart daily={r.daily} />
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Traffic is counted as mail arrives and leaves, so the numbers stay the same if messages are deleted later. Mail from before reports were added is not included. Sent counts messages, and bounce notices count as received mail.")}</div>

          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <h3>{tr("People")}</h3>
            <div className="row">
              <label className="row muted" style={{ display: "flex" }}>{tr("Sort by")}<select className="input" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
                <option value="received">{tr("Mail received")}</option><option value="sent">{tr("Mail sent")}</option><option value="usedBytes">{tr("Storage used")}</option><option value="name">{tr("Name")}</option></select></label>
              <button className="btn" onClick={() => downloadCsv(`people-${r.days}-days.csv`, [tr("Name"), tr("Address"), tr("Received"), tr("Spam"), tr("Sent"), tr("Bounced"), tr("Storage used (bytes)"), tr("Quota (bytes)")],
                users.map((u) => [u.displayName, u.address, u.received, u.spam, u.sent, u.bounced, u.usedBytes, u.quotaBytes]))}><Download {...I} />{tr("Export CSV")}</button>
            </div>
          </div>
          <table className="table">
            <thead><tr><th>{tr("Name")}</th><th className="num">{tr("Received")}</th><th className="num">{tr("Spam")}</th><th className="num">{tr("Sent")}</th><th className="num">{tr("Bounced")}</th><th>{tr("Storage")}</th></tr></thead>
            <tbody>
              {users.map((u) => {
                const pct = u.quotaBytes ? Math.min(100, (u.usedBytes / u.quotaBytes) * 100) : 0;
                return (
                  <tr key={u.mailboxId} style={u.disabled ? { opacity: 0.55 } : undefined}>
                    <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.address}</div></td>
                    <td className="num">{fmt(u.received)}</td><td className="num">{fmt(u.spam)}</td><td className="num">{fmt(u.sent)}</td><td className="num">{fmt(u.bounced)}</td>
                    <td style={{ minWidth: 150 }}><div className="muted" style={{ fontSize: 11 }}>{tr("{used} of {quota}", { used: formatSize(u.usedBytes), quota: formatSize(u.quotaBytes) })}</div><div className="meter" title={`${pct.toFixed(1)}%`}><span style={{ width: `${pct}%` }} /></div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {r.byDomain.length > 0 && (
            <>
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <h3>{tr("By domain")}</h3>
                <button className="btn" onClick={() => downloadCsv(`domains-${r.days}-days.csv`, [tr("Domain"), tr("Mailboxes"), tr("Received"), tr("Sent"), tr("Sent outside (recipients)"), tr("Spam"), tr("Quarantined"), tr("Refused"), tr("Bounced")],
                  r.byDomain.map((d) => [d.domain, d.mailboxes, d.received, d.sent, d.external_recipients, d.spam, d.quarantined, d.rejected, d.bounced]))}><Download {...I} />{tr("Export CSV")}</button>
              </div>
              <table className="table">
                <thead><tr><th>{tr("Domain")}</th><th className="num">{tr("Mailboxes")}</th><th className="num">{tr("Received")}</th><th className="num">{tr("Sent")}</th><th className="num">{tr("Spam")}</th><th className="num">{tr("Quarantined")}</th><th className="num">{tr("Bounced")}</th></tr></thead>
                <tbody>{r.byDomain.map((d) => (
                  <tr key={d.domain}><td>{d.domain}</td><td className="num">{fmt(d.mailboxes)}</td><td className="num">{fmt(d.received)}</td><td className="num">{fmt(d.sent)}</td><td className="num">{fmt(d.spam)}</td><td className="num">{fmt(d.quarantined)}</td><td className="num">{fmt(d.bounced)}</td></tr>
                ))}</tbody>
              </table>
              <div className="muted" style={{ fontSize: 11.5 }}>{tr("Mail refused before it reached anyone isn't tied to a mailbox, so it appears in the totals above but not under a domain.")}</div>
            </>
          )}

          {r.byGroup.length > 0 && (
            <>
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <h3>{tr("By group")}</h3>
                <button className="btn" onClick={() => downloadCsv(`groups-${r.days}-days.csv`, [tr("Group"), tr("Address"), tr("Members"), tr("Received"), tr("Sent"), tr("Spam"), tr("Bounced")],
                  r.byGroup.map((g) => [g.name, g.address, g.members, g.received, g.sent, g.spam, g.bounced]))}><Download {...I} />{tr("Export CSV")}</button>
              </div>
              <table className="table">
                <thead><tr><th>{tr("Group")}</th><th className="num">{tr("Members")}</th><th className="num">{tr("Received")}</th><th className="num">{tr("Sent")}</th><th className="num">{tr("Spam")}</th><th className="num">{tr("Bounced")}</th></tr></thead>
                <tbody>{r.byGroup.map((g) => (
                  <tr key={g.groupId}><td><div>{g.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{g.address}</div></td><td className="num">{fmt(g.members)}</td><td className="num">{fmt(g.received)}</td><td className="num">{fmt(g.sent)}</td><td className="num">{fmt(g.spam)}</td><td className="num">{fmt(g.bounced)}</td></tr>
                ))}</tbody>
              </table>
              <div className="muted" style={{ fontSize: 11.5 }}>{tr("A group's numbers add up its direct members' mail (a person in two groups counts in both). Members of groups inside a group aren't included.")}</div>
            </>
          )}

          <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
            <TopList title={tr("Top outside senders")} rows={r.topSenders} empty={tr("No mail from outside senders in this period.")} unit={tr("Messages")} />
            <TopList title={tr("Top outside recipients")} rows={r.topRecipients} empty={tr("No mail sent outside the organization in this period.")} unit={tr("Deliveries")} />
          </div>
        </>
      )}
    </div>
  );
}

function ScheduleModal({ days, onClose }: { days: number; onClose: () => void }) {
  const toast = useToast();
  const people = usePeople();
  const [s, setS] = useState<Schedule | null>(null);
  const [saved, setSaved] = useState<Schedule | null>(null); // as last loaded or saved, to tell whether anything changed
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const loaded = (x: Schedule) => { setSaved(x); setS(x); };
  useEffect(() => { void api<Schedule>("admin/reports/schedule").then((x) => { setSaved(x); setS(x); }, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  // The picker works with mailbox ids; the schedule stores email addresses. (Keyed on the saved schedule, so
  // changing the frequency doesn't reset the people picked.)
  const savedPicked = useMemo(() => new Set(saved ? people.filter((p) => saved.recipients.includes(p.email.toLowerCase())).map((p) => p.mailboxId!) : []), [saved, people]);
  useEffect(() => { if (saved && people.length) setPicked(savedPicked); }, [saved, people, savedPicked]);
  const dirty = Boolean(s && saved && (s.frequency !== saved.frequency || snapshot(picked) !== snapshot(savedPicked))) && !busy;
  useAdminDirty(dirty);
  const emails = () => people.filter((p) => picked.has(p.mailboxId!)).map((p) => p.email);
  const save = async () => {
    if (!s) return;
    setBusy(true);
    try { loaded(await api<Schedule>("admin/reports/schedule", { method: "PUT", body: { frequency: s.frequency, recipients: emails() } })); toast({ text: s.frequency === "off" ? tr("Scheduled report turned off") : tr("Saved") }); onClose(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const sendNow = async () => {
    setBusy(true);
    try {
      loaded(await api<Schedule>("admin/reports/schedule", { method: "PUT", body: { frequency: s?.frequency ?? "off", recipients: emails() } }));
      const r = await api<{ sent: number }>("admin/reports/schedule/send-now", { body: { days } });
      toast({ text: r.sent ? tr(r.sent === 1 ? "Report for the last {days} days sent to {n} person" : "Report for the last {days} days sent to {n} people", { days, n: r.sent }) : tr("Nobody to send it to") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title={tr("Email this report")} onClose={onClose} dirty={dirty}>
      {!s ? <LoadingMail compact /> : (
        <div style={{ display: "grid", gap: 12, minWidth: "min(480px, 80vw)" }}>
          <label className="muted">{tr("Send automatically")}
            <select className="input" value={s.frequency} onChange={(e) => setS({ ...s, frequency: e.target.value as Schedule["frequency"] })}>
              <option value="off">{tr("Off")}</option>
              <option value="weekly">{tr("Every week (last 7 days)")}</option>
              <option value="monthly">{tr("Every month (last 30 days)")}</option>
            </select>
          </label>
          {s.frequency !== "off" && <div className="muted" style={{ fontSize: 11.5 }}>
            {s.lastSentAt ? `${tr("Last sent {date}.", { date: fmtDate(s.lastSentAt) })} ` : ""}{s.nextAt ? (new Date(s.nextAt).getTime() <= Date.now() + 3600_000 ? tr("Next one within the hour.") : tr("Next one {date}.", { date: fmtDate(s.nextAt) })) : tr("The first one goes out within the hour after you save.")}
          </div>}
          <div>
            <div className="muted" style={{ marginBottom: 6 }}>{tr("Send to ({n}) — people in your organization only, because the report names senders and colleagues", { n: picked.size })}</div>
            <PeoplePicker people={people} selected={picked} onToggle={(id) => setPicked((x) => toggleIn(x, id))} />
          </div>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <button className="btn" disabled={busy || !picked.size} onClick={() => void sendNow()}><Play {...I} />{tr("Send the last {n} days now", { n: days })}</button>
            <div className="row"><button className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{tr("Save")}</button></div>
          </div>
        </div>
      )}
    </Modal>
  );
}

function TopList({ title, rows, empty, unit }: { title: string; rows: { address: string; n: number }[]; empty: string; unit: string }) {
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>{title}</h3>
      {rows.length === 0 ? <EmptyState compact text={empty} /> : (
        <table className="table"><thead><tr><th>{tr("Address")}</th><th className="num">{unit}</th></tr></thead>
          <tbody>{rows.map((x) => <tr key={x.address}><td style={{ wordBreak: "break-all" }}>{x.address}</td><td className="num">{fmt(x.n)}</td></tr>)}</tbody></table>
      )}
    </div>
  );
}

/** Received vs sent per day: two 2px lines, one axis, legend + end labels, crosshair tooltip, and a table view. Labels are translated where shown. */
const SERIES = [{ key: "received", label: "Received", color: "var(--series-1)" }, { key: "sent", label: "Sent", color: "var(--series-2)" }] as const;

function niceMax(v: number) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m * 4 >= v) ?? 10 * p;
  return step * 4;
}

export function TrafficChart({ daily }: { daily: (Counts & { day: string })[] }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(280, el.clientWidth - 28)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const H = 220, L = 34, R = 66, T = 10, B = 24;
  const n = daily.length;
  const max = niceMax(Math.max(...daily.map((d) => Math.max(d.received, d.sent)), 0));
  const x = (i: number) => L + (n <= 1 ? 0 : (i / (n - 1)) * (w - L - R));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const ticks = [0, 1, 2, 3, 4].map((k) => (max / 4) * k);
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((w - L - R) / 70))));
  const path = (k: "received" | "sent") => daily.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join(" ");
  // End labels: keep at least 12px apart.
  const last = daily[n - 1];
  let ly = last ? [y(last.received), y(last.sent)] : [0, 0];
  if (Math.abs(ly[0]! - ly[1]!) < 12) { const mid = (ly[0]! + ly[1]!) / 2; ly = ly[0]! <= ly[1]! ? [mid - 6, mid + 6] : [mid + 6, mid - 6]; }

  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * (w - L - R);
    setHover(Math.max(0, Math.min(n - 1, Math.round((px / Math.max(1, w - L - R)) * (n - 1)))));
  };
  const h = hover !== null ? daily[hover] : null;

  return (
    <div className="chart-wrap" ref={wrap}>
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
        <div style={{ display: "grid", gap: 2 }}><span>{tr("Mail traffic per day")}</span>
          <div className="chart-legend">{SERIES.map((s) => <span key={s.key}><i style={{ background: s.color }} />{tr(s.label)}</span>)}</div></div>
        <button className="btn" onClick={() => setTable((t) => !t)}><Table2 {...I} />{table ? tr("Show chart") : tr("Show table")}</button>
      </div>
      {table ? (
        <div style={{ maxHeight: 260, overflow: "auto" }}>
          <table className="table"><thead><tr><th>{tr("Day")}</th><th className="num">{tr("Received")}</th><th className="num">{tr("Sent")}</th><th className="num">{tr("Spam")}</th><th className="num">{tr("Refused")}</th><th className="num">{tr("Bounced")}</th></tr></thead>
            <tbody>{[...daily].reverse().map((d) => <tr key={d.day}><td>{shortDay(d.day)}</td><td className="num">{fmt(d.received)}</td><td className="num">{fmt(d.sent)}</td><td className="num">{fmt(d.spam)}</td><td className="num">{fmt(d.rejected)}</td><td className="num">{fmt(d.bounced)}</td></tr>)}</tbody></table>
        </div>
      ) : (
        <svg className="chart-svg" viewBox={`0 0 ${w} ${H}`} style={{ height: H }} role="img" aria-label={tr("Mail received and sent per day")}>
          {ticks.map((t) => <g key={t}><line className="grid" x1={L} x2={w - R} y1={y(t)} y2={y(t)} /><text x={L - 6} y={y(t) + 3.5} textAnchor="end">{fmt(t)}</text></g>)}
          {daily.map((d, i) => (i % labelEvery === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= labelEvery / 2) ? <text key={d.day} x={x(i)} y={H - 6} textAnchor="middle">{shortDay(d.day)}</text> : null)}
          {SERIES.map((s) => <path key={s.key} className="line" d={path(s.key)} stroke={s.color} />)}
          {last && SERIES.map((s, k) => <text key={s.key} x={w - R + 8} y={ly[k]! + 3.5}>{tr(s.label)}</text>)}
          {h && hover !== null && (
            <g>
              <line className="cross" x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} />
              {SERIES.map((s) => <circle key={s.key} className="dot" cx={x(hover)} cy={y(h[s.key])} r={4.5} fill={s.color} />)}
            </g>
          )}
          <rect x={L} y={T} width={Math.max(1, w - L - R)} height={H - T - B} fill="transparent" onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
        </svg>
      )}
      {!table && h && hover !== null && (
        <div className="chart-tip" style={{ left: Math.min(x(hover) + 24, w - 130), top: 40 }}>
          <span className="muted">{shortDay(h.day)}</span>
          {SERIES.map((s) => <span key={s.key} className="k"><span><i style={{ background: s.color }} />{tr(s.label)}</span><span>{fmt(h[s.key])}</span></span>)}
          {h.spam > 0 && <span className="k muted"><span>{tr("Spam")}</span><span>{fmt(h.spam)}</span></span>}
        </div>
      )}
    </div>
  );
}

// ================================================================ retention
// Folder kinds a rule can cover; system folders use their translated folder names.
const FOLDER_KINDS = ["inbox", "sent", "archive", "custom", "spam", "trash"];
const FOLDERS: Record<string, string> = { inbox: "Inbox", sent: "Sent", archive: "Archive", spam: "Spam", trash: "Trash" };
const folderKindLabel = (k: string) => (k === "custom" ? tr("Folders people created") : FOLDERS[k] ? folderLabel({ kind: k, name: FOLDERS[k] }) : k);
// Period labels are English here and translated where shown.
const MIN_OPTIONS: [string, number | null][] = [["Off", null], ["30 days", 30], ["90 days", 90], ["180 days", 180], ["1 year", 365], ["2 years", 730], ["7 years", 2555]];
interface Rule { id: string; name: string; enabled: boolean; folderKinds: string[]; days: number; appliesToAll: boolean; mailboxIds: string[]; tagNames: string[]; senders: string[]; lastRunAt: string | null; lastDeleted: number; matching: number }
interface Hold { mailboxId: string; address: string; displayName: string; legalHoldAt: string; note: string | null }
const daysText = (d: number) => (d % 365 === 0 ? tr(d === 365 ? "{n} year" : "{n} years", { n: d / 365 }) : tr(d === 1 ? "{n} day" : "{n} days", { n: d }));

/** Compliance journaling (mail/journal.ts): an archive address that gets a copy of the organization's mail. */
function JournalCard() {
  const toast = useToast();
  const [s, setS] = useState<{ address: string | null; scope: "all" | "external"; canChangeAddress?: boolean } | null>(null);
  const [draft, setDraft] = useState("");
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof s>>("admin/retention/journal").then((r) => { setS(r); setDraft(r.address ?? ""); }, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  if (loadErr && !s) return <LoadError what="the journaling settings" error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!s) return null;
  const save = async (next: { address: string | null; scope: "all" | "external" }) => {
    try { setS(await api<NonNullable<typeof s>>("admin/retention/journal", { method: "PUT", body: next })); toast({ text: next.address ? tr("Journaling is on") : tr("Journaling is off") }); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>{tr("Journaling")}</h3>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Send a copy of every message people send and receive to an archive address (an archiving service, or a mailbox here), with the real sender and all recipients, Bcc included. Some regulations require this.")}</div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input className="input" style={{ maxWidth: 300 }} type="email" placeholder="archive@vault.example" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label={tr("Archive address")} disabled={!s.canChangeAddress} />
        <select className="input" style={{ maxWidth: 260 }} value={s.scope} onChange={(e) => setS({ ...s, scope: e.target.value as "all" | "external" })} aria-label={tr("Which mail")}>
          <option value="all">{tr("All mail")}</option><option value="external">{tr("Only mail to or from outside")}</option>
        </select>
        <button className="btn btn-primary" disabled={!draft.trim()} onClick={async () => {
          const address = draft.trim().toLowerCase();
          // Starting to copy everyone's mail somewhere (or somewhere else) names where it goes before it happens.
          if (address !== s.address && !await askConfirm(tr("Send a copy of all of the organization's mail, Bcc included, to {address}? Whoever reads that mailbox can read everyone's mail. The super admin is told about this change.", { address }), { ok: "Turn on journaling" })) return;
          void save({ address, scope: s.scope });
        }}>{tr("Save")}</button>
        {s.address && <button className="btn" onClick={async () => {
          if (!await askConfirm(tr("Turn off journaling? Messages will no longer be copied to {address}.", { address: s.address ?? "" }), { danger: true, ok: "Turn off" })) return;
          setDraft(""); void save({ address: null, scope: s.scope });
        }}>{tr("Turn off")}</button>}
      </div>
      {!s.canChangeAddress && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Only the super admin, or an admin role with eDiscovery, can choose the archive address, because it receives everyone's mail.")}</div>}
    </div>
  );
}

export function RetentionSection() {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [data, setData] = useState<{ settings: { minimumDays: number | null; preserveDeletedDays?: number | null }; rules: Rule[]; holds: Hold[] } | null>(null);
  const [minDays, setMinDays] = useState<number | null>(null);
  const [editing, setEditing] = useState<Rule | "new" | null>(null);
  const [holding, setHolding] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof data>>("admin/retention").then((r) => { setData(r); setMinDays(r.settings.minimumDays); }, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  const nameOf = (id: string) => people.find((p) => p.mailboxId === id)?.displayName ?? tr("1 person");
  const deletedToast = (n: number) => tr(n === 1 ? "Permanently deleted {n} message" : "Permanently deleted {n} messages", { n: fmt(n) });
  if (loadErr && (!data)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!data) return <LoadingMail />;

  return (
    <div className="admin-page">
      <h2>{tr("Retention")}</h2>
      <div className="muted">{tr("Decide how long mail is kept. Retention rules permanently delete old mail automatically. The minimum retention period and legal holds stop mail from being permanently deleted too early.")}</div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>{tr("Minimum retention period")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("No one can permanently delete mail younger than this, including by emptying Trash or Spam. People can still move it to Trash; it stays there until the period has passed.")}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ maxWidth: 200 }} value={MIN_OPTIONS.findIndex(([, v]) => v === minDays) === -1 ? "x" : MIN_OPTIONS.findIndex(([, v]) => v === minDays)} onChange={(e) => setMinDays(MIN_OPTIONS[Number(e.target.value)]![1])}>
            {MIN_OPTIONS.findIndex(([, v]) => v === minDays) === -1 && <option value="x">{tr("{n} days", { n: minDays ?? 0 })}</option>}
            {MIN_OPTIONS.map(([l], i) => <option key={l} value={i}>{tr(l)}</option>)}
          </select>
          <button className="btn btn-primary" disabled={minDays === data.settings.minimumDays} onClick={() => void run(() => api("admin/retention/settings", { method: "PUT", body: { minimumDays: minDays } }), tr("Minimum retention saved"))}>{tr("Save")}</button>
        </div>
      </div>
      <JournalCard />
      <div className="admin-card">
        <h3 style={{ margin: 0 }}>{tr("Keep copies of deleted mail")}</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("When mail is permanently deleted (Trash emptied, deleted for good, retention rules, recalls), a hidden copy is kept for this long. Super admins find it in eDiscovery → Preserved mail. People don't see these copies, and they don't count toward anyone's storage.")}</div>
        <select className="input" style={{ maxWidth: 220 }} value={data.settings.preserveDeletedDays ?? ""} onChange={(e) => void run(() => api("admin/retention/settings", { method: "PUT", body: { preserveDeletedDays: e.target.value ? Number(e.target.value) : null } }), e.target.value ? tr("Deleted mail will be kept") : tr("No longer keeping deleted mail"))}>
          <option value="">{tr("Off")}</option><option value="30">{tr("30 days")}</option><option value="90">{tr("90 days")}</option><option value="365">{tr("1 year")}</option><option value="1095">{tr("3 years")}</option><option value="2555">{tr("7 years")}</option>
        </select>
      </div>

      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3>{tr("Retention rules")}</h3>
        <div className="row">
          {data.rules.some((r) => r.enabled) && <button className="btn" onClick={async () => { if (await askConfirm(tr("Run all turned-on rules now? Matching mail is permanently deleted and cannot be recovered."), { ok: "Run all now", danger: true })) void api<{ deleted: number }>("admin/retention/run", { method: "POST" }).then((r) => { toast({ text: deletedToast(r.deleted) }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Play {...I} />{tr("Run all now")}</button>}
          <button className="btn btn-primary" onClick={() => setEditing("new")}><Plus {...I} />{tr("Create rule")}</button>
        </div>
      </div>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Rules run automatically every hour. Mailboxes on legal hold are always skipped.")}</div>
      {data.rules.length === 0 ? <EmptyState text={tr("No retention rules. Mail is kept until people delete it (Trash is emptied after 30 days).")} /> : (
        <table className="table">
          <thead><tr><th>{tr("Rule")}</th><th>{tr("Deletes mail")}</th><th>{tr("Applies to")}</th><th className="num">{tr("Matching now")}</th><th>{tr("Last run")}</th><th /></tr></thead>
          <tbody>
            {data.rules.map((r) => (
              <tr key={r.id} style={r.enabled ? undefined : { opacity: 0.6 }}>
                <td><div>{r.name}</div>{!r.enabled && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Turned off")}</div>}</td>
                <td>{tr("Older than {period} in {folders}", { period: daysText(r.days), folders: r.folderKinds.map(folderKindLabel).join(", ") })}</td>
                <td className="muted">{r.appliesToAll ? tr("Everyone") : r.mailboxIds.length === 1 ? nameOf(r.mailboxIds[0]!) : tr("{n} people", { n: r.mailboxIds.length })}
                  {(r.tagNames.length > 0 || r.senders.length > 0) && <div style={{ fontSize: 11.5 }}>{[r.tagNames.length ? tr("tagged {tags}", { tags: r.tagNames.join(", ") }) : "", r.senders.length ? tr("from {senders}", { senders: `${r.senders.slice(0, 3).join(", ")}${r.senders.length > 3 ? ` +${r.senders.length - 3}` : ""}` }) : ""].filter(Boolean).join(" · ")}</div>}</td>
                <td className="num">{fmt(r.matching)}</td>
                <td className="muted" style={{ fontSize: 11.5 }}>{r.lastRunAt ? tr("{date} · {n} deleted", { date: fmtDate(r.lastRunAt), n: fmt(r.lastDeleted) }) : tr("Not yet")}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: tr("Edit…"), onClick: () => setEditing(r) },
                  { label: r.enabled ? tr("Turn off") : tr("Turn on"), onClick: () => void run(() => api(`admin/retention/rules/${r.id}`, { method: "PATCH", body: { enabled: !r.enabled } }), r.enabled ? tr("Rule turned off") : tr("Rule turned on")) },
                  ...(r.enabled ? [{ label: tr("Run now"), onClick: async () => { if (await askConfirm(tr("Permanently delete the {n} matching messages now? This cannot be undone.", { n: fmt(r.matching) }), { ok: "Run now", danger: true })) void api<{ deleted: number }>(`admin/retention/rules/${r.id}/run`, { method: "POST" }).then((x) => { toast({ text: deletedToast(x.deleted) }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); } }] : []),
                  { divider: true, label: "" },
                  { label: tr("Delete rule"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete the rule \"{name}\"? Mail it would have deleted is kept.", { name: r.name }), { ok: "Delete rule", danger: true })) void run(() => api(`admin/retention/rules/${r.id}`, { method: "DELETE" }), tr("Rule deleted")); } },
                ])}>{tr("Manage")}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="row" style={{ justifyContent: "space-between" }}><h3>{tr("Legal holds ({n})", { n: data.holds.length })}</h3><button className="btn" onClick={() => setHolding(true)}><Gavel {...I} />{tr("Place on hold")}</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("While a mailbox is on hold, nothing in it can be permanently deleted: not by its owner, by emptying Trash, or by retention rules. People can still read, file and move mail as usual.")}</div>
      {data.holds.length > 0 && (
        <table className="table"><thead><tr><th>{tr("Person")}</th><th>{tr("Reason")}</th><th>{tr("On hold since")}</th><th /></tr></thead>
          <tbody>{data.holds.map((h) => (
            <tr key={h.mailboxId}>
              <td><div>{h.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{h.address}</div></td>
              <td className="muted">{h.note || tr("No reason given")}</td>
              <td className="muted">{fmtDate(h.legalHoldAt, "dateLong")}</td>
              <td style={{ width: 1 }}><button className="btn" onClick={async () => { if (await askConfirm(tr("Release the legal hold on {address}? Retention rules and deletion apply again.", { address: h.address }), { ok: "Release", danger: true })) void run(() => api(`admin/retention/holds/${h.mailboxId}`, { method: "DELETE" }), tr("Hold released")); }}>{tr("Release")}</button></td>
            </tr>
          ))}</tbody></table>
      )}

      {editing && <RuleModal rule={editing === "new" ? null : editing} people={people} minimumDays={data.settings.minimumDays} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {holding && <HoldModal people={people} exclude={new Set(data.holds.map((h) => h.mailboxId))} onClose={() => setHolding(false)}
        onHold={(ids, note) => void run(() => api("admin/retention/holds", { body: { mailboxIds: ids, note } }), tr(ids.length === 1 ? "Placed {n} mailbox on hold" : "Placed {n} mailboxes on hold", { n: ids.length })).then(() => setHolding(false))} />}
      {menu.node}
    </div>
  );
}

const DAY_PRESETS: [string, number][] = [["30 days", 30], ["90 days", 90], ["180 days", 180], ["1 year", 365], ["2 years", 730], ["7 years", 2555]];

function RuleModal({ rule, people, minimumDays, onClose, onSaved }: { rule: Rule | null; people: ReturnType<typeof usePeople>; minimumDays: number | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: rule?.name ?? "", days: rule?.days ?? 365, folderKinds: new Set(rule?.folderKinds ?? ["inbox", "sent", "archive", "custom"]), appliesToAll: rule?.appliesToAll ?? true, enabled: rule?.enabled ?? true,
    tags: (rule?.tagNames ?? []).join(", "), senders: (rule?.senders ?? []).join("\n") });
  const [members, setMembers] = useState<Set<string>>(new Set(rule?.mailboxIds ?? []));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [start] = useState(() => snapshot([f, members]));
  useAdminDirty(snapshot([f, members]) !== start && !busy);
  return (
    <Modal title={rule ? tr("Edit retention rule") : tr("Create retention rule")} onClose={onClose} dirty={snapshot([f, members]) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const split = (v: string) => v.split(/[,\n;]+/).map((x) => x.trim()).filter(Boolean);
        const body = { name: f.name, days: f.days, folderKinds: [...f.folderKinds], appliesToAll: f.appliesToAll, enabled: f.enabled, mailboxIds: f.appliesToAll ? [] : [...members], tagNames: split(f.tags), senders: split(f.senders) };
        try { await (rule ? api(`admin/retention/rules/${rule.id}`, { method: "PATCH", body }) : api("admin/retention/rules", { body })); onSaved(); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{tr("Rule name")}<input className="input" required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={tr("Delete mail after 1 year")} /></label>
        <label className="muted">{tr("Permanently delete mail older than")}
          <div className="row" style={{ flexWrap: "wrap" }}>
            <input className="input" type="number" min={minimumDays ?? 1} max={3650} required value={f.days} onChange={(e) => setF({ ...f, days: Number(e.target.value) })} style={{ width: 100 }} />
            <span className="muted">{tr("days")}</span>
            <div className="seg">{DAY_PRESETS.map(([l, v]) => <button key={l} type="button" className={f.days === v ? "on" : ""} onClick={() => setF({ ...f, days: v })}>{tr(l)}</button>)}</div>
          </div>
        </label>
        <div className="muted">{tr("In these folders")}</div>
        <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
          {FOLDER_KINDS.map((k) => <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.folderKinds.has(k)} onChange={() => setF({ ...f, folderKinds: toggleIn(f.folderKinds, k) })} />{folderKindLabel(k)}</label>)}
        </div>
        <label className="muted">{tr("Applies to")}<select className="input" value={f.appliesToAll ? "all" : "some"} onChange={(e) => setF({ ...f, appliesToAll: e.target.value === "all" })}><option value="all">{tr("Everyone in the organization")}</option><option value="some">{tr("Selected people")}</option></select></label>
        {!f.appliesToAll && <PeoplePicker people={people} selected={members} onToggle={(id) => setMembers((s) => toggleIn(s, id))} />}
        <div className="muted" style={{ marginTop: 4 }}>{tr("Only mail that matches (optional — leave both empty for all mail)")}</div>
        <label className="muted">{tr("Tagged with any of")}
          <input className="input" value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} placeholder={tr("Newsletters, Receipts")} />
          <span style={{ fontSize: 11.5 }}>{tr("Tag names, separated by commas. Matches that tag in everyone's mailbox.")}</span>
        </label>
        <label className="muted">{tr("From any of these senders")}
          <textarea className="input" rows={3} value={f.senders} onChange={(e) => setF({ ...f, senders: e.target.value })} placeholder={"alerts@monitoring.example.com\nnewsletter.example.com"} />
          <span style={{ fontSize: 11.5 }}>{tr("One per line: an email address, or a domain for everyone there (subdomains included). With tags too, mail must match both.")}</span>
        </label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{tr("Turn this rule on")}</label>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Deleted mail cannot be recovered. Drafts, templates and scheduled mail are never touched.")}{minimumDays ? ` ${tr("Rules cannot be shorter than the minimum retention period ({n} days).", { n: minimumDays })}` : ""}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}>{rule ? <Pencil {...I} /> : <Plus {...I} />}{rule ? tr("Save rule") : tr("Create rule")}</button></div>
      </form>
    </Modal>
  );
}

function HoldModal({ people, exclude, onClose, onHold }: { people: ReturnType<typeof usePeople>; exclude: Set<string>; onClose: () => void; onHold: (ids: string[], note: string) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  const dirty = selected.size > 0 || Boolean(note.trim());
  useAdminDirty(dirty);
  return (
    <Modal title={tr("Place mailboxes on legal hold")} onClose={onClose} dirty={dirty}>
      <PeoplePicker people={people} exclude={exclude} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">{tr("Reason (optional, visible to admins only)")}<input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder={tr("Case reference")} /></label>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onHold([...selected], note)}><UserPlus {...I} />{selected.size ? tr("Place {n} on hold", { n: selected.size }) : tr("Place on hold")}</button>
      </div>
    </Modal>
  );
}

