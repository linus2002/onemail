"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Gavel, Mail, Pencil, Play, Plus, RefreshCw, Table2, UserPlus } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { formatSize } from "../mail/types";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";
import { fmt as fmtDate, num, regionNow } from "../time";
import { askConfirm } from "../apps/dialogs";
import { LoadError } from "./LoadError";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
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
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [r, setR] = useState<Report | null>(null);
  const [sort, setSort] = useState<"received" | "sent" | "usedBytes" | "name">("received");
  const [scheduling, setScheduling] = useState(false);
  const load = useCallback(() => { setR(null); void api<Report>(`admin/reports?days=${days}`).then(setR, (e) => toast({ text: errText(e), kind: "error" })); }, [days, toast]);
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
        <h2>Reports</h2>
        <div className="row">
          <div className="seg">{[7, 30, 90].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>Last {d} days</button>)}</div>
          <button className="btn" onClick={load}><RefreshCw {...I} />Refresh</button>
          <button className="btn" onClick={() => setScheduling(true)}><Mail {...I} />Email this report</button>
        </div>
      </div>
      {scheduling && <ScheduleModal days={days} onClose={() => setScheduling(false)} />}
      {!r ? <LoadingMail /> : (
        <>
          <div className="tiles">
            {([["Mail received", r.totals.received], ["Mail sent", r.totals.sent], ["Moved to spam", r.totals.spam], ["Held in quarantine", r.totals.quarantined], ["Refused", r.totals.rejected], ["Bounced", r.totals.bounced]] as const).map(([l, v]) => (
              <div key={l} className="stat-tile"><span className="muted">{l}</span><span className="v">{fmt(v)}</span></div>
            ))}
            <div className="stat-tile"><span className="muted">Sign-ins</span><span className="v">{fmt(r.signIns.ok)}</span><span className="muted" style={{ fontSize: 11 }}>{r.signIns.people} {r.signIns.people === 1 ? "person" : "people"} · {fmt(r.signIns.failed)} failed</span></div>
            <div className="stat-tile"><span className="muted">Storage used</span><span className="v">{formatSize(r.storage.used)}</span><span className="muted" style={{ fontSize: 11 }}>of {formatSize(r.storage.quota)} across {r.storage.mailboxes} mailboxes</span></div>
          </div>

          <TrafficChart daily={r.daily} />
          <div className="muted" style={{ fontSize: 11.5 }}>Traffic is counted as mail arrives and leaves, so the numbers stay the same if messages are deleted later. Mail from before reports were added is not included. Sent counts messages, and bounce notices count as received mail.</div>

          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <h3>People</h3>
            <div className="row">
              <label className="row muted" style={{ display: "flex" }}>Sort by<select className="input" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
                <option value="received">Mail received</option><option value="sent">Mail sent</option><option value="usedBytes">Storage used</option><option value="name">Name</option></select></label>
              <button className="btn" onClick={() => downloadCsv(`people-${r.days}-days.csv`, ["Name", "Address", "Received", "Spam", "Sent", "Bounced", "Storage used (bytes)", "Quota (bytes)"],
                users.map((u) => [u.displayName, u.address, u.received, u.spam, u.sent, u.bounced, u.usedBytes, u.quotaBytes]))}><Download {...I} />Export CSV</button>
            </div>
          </div>
          <table className="table">
            <thead><tr><th>Name</th><th className="num">Received</th><th className="num">Spam</th><th className="num">Sent</th><th className="num">Bounced</th><th>Storage</th></tr></thead>
            <tbody>
              {users.map((u) => {
                const pct = u.quotaBytes ? Math.min(100, (u.usedBytes / u.quotaBytes) * 100) : 0;
                return (
                  <tr key={u.mailboxId} style={u.disabled ? { opacity: 0.55 } : undefined}>
                    <td><div>{u.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{u.address}</div></td>
                    <td className="num">{fmt(u.received)}</td><td className="num">{fmt(u.spam)}</td><td className="num">{fmt(u.sent)}</td><td className="num">{fmt(u.bounced)}</td>
                    <td style={{ minWidth: 150 }}><div className="muted" style={{ fontSize: 11 }}>{formatSize(u.usedBytes)} of {formatSize(u.quotaBytes)}</div><div className="meter" title={`${pct.toFixed(1)}%`}><span style={{ width: `${pct}%` }} /></div></td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {r.byDomain.length > 0 && (
            <>
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <h3>By domain</h3>
                <button className="btn" onClick={() => downloadCsv(`domains-${r.days}-days.csv`, ["Domain", "Mailboxes", "Received", "Sent", "Sent outside (recipients)", "Spam", "Quarantined", "Refused", "Bounced"],
                  r.byDomain.map((d) => [d.domain, d.mailboxes, d.received, d.sent, d.external_recipients, d.spam, d.quarantined, d.rejected, d.bounced]))}><Download {...I} />Export CSV</button>
              </div>
              <table className="table">
                <thead><tr><th>Domain</th><th className="num">Mailboxes</th><th className="num">Received</th><th className="num">Sent</th><th className="num">Spam</th><th className="num">Quarantined</th><th className="num">Bounced</th></tr></thead>
                <tbody>{r.byDomain.map((d) => (
                  <tr key={d.domain}><td>{d.domain}</td><td className="num">{fmt(d.mailboxes)}</td><td className="num">{fmt(d.received)}</td><td className="num">{fmt(d.sent)}</td><td className="num">{fmt(d.spam)}</td><td className="num">{fmt(d.quarantined)}</td><td className="num">{fmt(d.bounced)}</td></tr>
                ))}</tbody>
              </table>
              <div className="muted" style={{ fontSize: 11.5 }}>Mail refused before it reached anyone isn&apos;t tied to a mailbox, so it appears in the totals above but not under a domain.</div>
            </>
          )}

          {r.byGroup.length > 0 && (
            <>
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <h3>By group</h3>
                <button className="btn" onClick={() => downloadCsv(`groups-${r.days}-days.csv`, ["Group", "Address", "Members", "Received", "Sent", "Spam", "Bounced"],
                  r.byGroup.map((g) => [g.name, g.address, g.members, g.received, g.sent, g.spam, g.bounced]))}><Download {...I} />Export CSV</button>
              </div>
              <table className="table">
                <thead><tr><th>Group</th><th className="num">Members</th><th className="num">Received</th><th className="num">Sent</th><th className="num">Spam</th><th className="num">Bounced</th></tr></thead>
                <tbody>{r.byGroup.map((g) => (
                  <tr key={g.groupId}><td><div>{g.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{g.address}</div></td><td className="num">{fmt(g.members)}</td><td className="num">{fmt(g.received)}</td><td className="num">{fmt(g.sent)}</td><td className="num">{fmt(g.spam)}</td><td className="num">{fmt(g.bounced)}</td></tr>
                ))}</tbody>
              </table>
              <div className="muted" style={{ fontSize: 11.5 }}>A group&apos;s numbers add up its direct members&apos; mail (a person in two groups counts in both). Members of groups inside a group aren&apos;t included.</div>
            </>
          )}

          <div style={{ display: "grid", gap: 14, gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
            <TopList title="Top outside senders" rows={r.topSenders} empty="No mail from outside senders in this period." unit="messages" />
            <TopList title="Top outside recipients" rows={r.topRecipients} empty="No mail sent outside the organization in this period." unit="deliveries" />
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
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => { void api<Schedule>("admin/reports/schedule").then(setS, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  // The picker works with mailbox ids; the schedule stores email addresses.
  useEffect(() => { if (s && people.length) setPicked(new Set(people.filter((p) => s.recipients.includes(p.email.toLowerCase())).map((p) => p.mailboxId!))); }, [s, people]);
  const emails = () => people.filter((p) => picked.has(p.mailboxId!)).map((p) => p.email);
  const save = async () => {
    if (!s) return;
    setBusy(true);
    try { setS(await api<Schedule>("admin/reports/schedule", { method: "PUT", body: { frequency: s.frequency, recipients: emails() } })); toast({ text: s.frequency === "off" ? "Scheduled report turned off" : "Saved" }); onClose(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const sendNow = async () => {
    setBusy(true);
    try {
      await api("admin/reports/schedule", { method: "PUT", body: { frequency: s?.frequency ?? "off", recipients: emails() } });
      const r = await api<{ sent: number }>("admin/reports/schedule/send-now", { body: { days } });
      toast({ text: r.sent ? `Report for the last ${days} days sent to ${r.sent} ${r.sent === 1 ? "person" : "people"}` : "Nobody to send it to" });
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title="Email this report" onClose={onClose}>
      {!s ? <LoadingMail compact /> : (
        <div style={{ display: "grid", gap: 12, minWidth: "min(480px, 80vw)" }}>
          <label className="muted">Send automatically
            <select className="input" value={s.frequency} onChange={(e) => setS({ ...s, frequency: e.target.value as Schedule["frequency"] })}>
              <option value="off">Off</option>
              <option value="weekly">Every week (last 7 days)</option>
              <option value="monthly">Every month (last 30 days)</option>
            </select>
          </label>
          {s.frequency !== "off" && <div className="muted" style={{ fontSize: 11.5 }}>
            {s.lastSentAt ? `Last sent ${fmtDate(s.lastSentAt)}. ` : ""}{s.nextAt ? `Next one ${new Date(s.nextAt).getTime() <= Date.now() + 3600_000 ? "within the hour" : fmtDate(s.nextAt)}.` : "The first one goes out within the hour after you save."}
          </div>}
          <div>
            <div className="muted" style={{ marginBottom: 6 }}>Send to ({picked.size}) — people in your organization only, because the report names senders and colleagues</div>
            <PeoplePicker people={people} selected={picked} onToggle={(id) => setPicked((x) => toggleIn(x, id))} />
          </div>
          <div className="row" style={{ justifyContent: "space-between" }}>
            <button className="btn" disabled={busy || !picked.size} onClick={() => void sendNow()}><Play {...I} />Send the last {days} days now</button>
            <div className="row"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={() => void save()}>Save</button></div>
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
      {rows.length === 0 ? <div className="muted">{empty}</div> : (
        <table className="table"><thead><tr><th>Address</th><th className="num">{unit[0]!.toUpperCase() + unit.slice(1)}</th></tr></thead>
          <tbody>{rows.map((x) => <tr key={x.address}><td style={{ wordBreak: "break-all" }}>{x.address}</td><td className="num">{fmt(x.n)}</td></tr>)}</tbody></table>
      )}
    </div>
  );
}

/** Received vs sent per day: two 2px lines, one axis, legend + end labels, crosshair tooltip, and a table view. */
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
        <div style={{ display: "grid", gap: 2 }}><span>Mail traffic per day</span>
          <div className="chart-legend">{SERIES.map((s) => <span key={s.key}><i style={{ background: s.color }} />{s.label}</span>)}</div></div>
        <button className="btn" onClick={() => setTable((t) => !t)}><Table2 {...I} />{table ? "Show chart" : "Show table"}</button>
      </div>
      {table ? (
        <div style={{ maxHeight: 260, overflow: "auto" }}>
          <table className="table"><thead><tr><th>Day</th><th className="num">Received</th><th className="num">Sent</th><th className="num">Spam</th><th className="num">Refused</th><th className="num">Bounced</th></tr></thead>
            <tbody>{[...daily].reverse().map((d) => <tr key={d.day}><td>{shortDay(d.day)}</td><td className="num">{fmt(d.received)}</td><td className="num">{fmt(d.sent)}</td><td className="num">{fmt(d.spam)}</td><td className="num">{fmt(d.rejected)}</td><td className="num">{fmt(d.bounced)}</td></tr>)}</tbody></table>
        </div>
      ) : (
        <svg className="chart-svg" viewBox={`0 0 ${w} ${H}`} style={{ height: H }} role="img" aria-label="Mail received and sent per day">
          {ticks.map((t) => <g key={t}><line className="grid" x1={L} x2={w - R} y1={y(t)} y2={y(t)} /><text x={L - 6} y={y(t) + 3.5} textAnchor="end">{fmt(t)}</text></g>)}
          {daily.map((d, i) => (i % labelEvery === 0 || i === n - 1) && (i === n - 1 || n - 1 - i >= labelEvery / 2) ? <text key={d.day} x={x(i)} y={H - 6} textAnchor="middle">{shortDay(d.day)}</text> : null)}
          {SERIES.map((s) => <path key={s.key} className="line" d={path(s.key)} stroke={s.color} />)}
          {last && SERIES.map((s, k) => <text key={s.key} x={w - R + 8} y={ly[k]! + 3.5}>{s.label}</text>)}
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
          {SERIES.map((s) => <span key={s.key} className="k"><span><i style={{ background: s.color }} />{s.label}</span><span>{fmt(h[s.key])}</span></span>)}
          {h.spam > 0 && <span className="k muted"><span>Spam</span><span>{fmt(h.spam)}</span></span>}
        </div>
      )}
    </div>
  );
}

// ================================================================ retention
const FOLDERS: Record<string, string> = { inbox: "Inbox", sent: "Sent", archive: "Archive", custom: "Folders people created", spam: "Spam", trash: "Trash" };
const MIN_OPTIONS: [string, number | null][] = [["Off", null], ["30 days", 30], ["90 days", 90], ["180 days", 180], ["1 year", 365], ["2 years", 730], ["7 years", 2555]];
interface Rule { id: string; name: string; enabled: boolean; folderKinds: string[]; days: number; appliesToAll: boolean; mailboxIds: string[]; tagNames: string[]; senders: string[]; lastRunAt: string | null; lastDeleted: number; matching: number }
interface Hold { mailboxId: string; address: string; displayName: string; legalHoldAt: string; note: string | null }
const daysText = (d: number) => (d % 365 === 0 ? `${d / 365} year${d === 365 ? "" : "s"}` : `${d} day${d === 1 ? "" : "s"}`);

export function RetentionSection() {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [data, setData] = useState<{ settings: { minimumDays: number | null; preserveDeletedDays?: number | null }; rules: Rule[]; holds: Hold[] } | null>(null);
  const [minDays, setMinDays] = useState<number | null>(null);
  const [editing, setEditing] = useState<Rule | "new" | null>(null);
  const [holding, setHolding] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof data>>("admin/retention").then((r) => { setData(r); setMinDays(r.settings.minimumDays); }, (e) => setLoadErr(errText(e))); }, [toast]);
  useEffect(load, [load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  const nameOf = (id: string) => people.find((p) => p.mailboxId === id)?.displayName ?? "1 person";
  if (loadErr && (!data)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!data) return <LoadingMail />;

  return (
    <div className="admin-page">
      <h2>Retention</h2>
      <div className="muted">Decide how long mail is kept. Retention rules permanently delete old mail automatically. The minimum retention period and legal holds stop mail from being permanently deleted too early.</div>

      <div className="admin-card">
        <h3 style={{ margin: 0 }}>Minimum retention period</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>No one can permanently delete mail younger than this, including by emptying Trash or Spam. People can still move it to Trash; it stays there until the period has passed.</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" style={{ maxWidth: 200 }} value={MIN_OPTIONS.findIndex(([, v]) => v === minDays) === -1 ? "x" : MIN_OPTIONS.findIndex(([, v]) => v === minDays)} onChange={(e) => setMinDays(MIN_OPTIONS[Number(e.target.value)]![1])}>
            {MIN_OPTIONS.findIndex(([, v]) => v === minDays) === -1 && <option value="x">{minDays} days</option>}
            {MIN_OPTIONS.map(([l], i) => <option key={l} value={i}>{l}</option>)}
          </select>
          <button className="btn btn-primary" disabled={minDays === data.settings.minimumDays} onClick={() => void run(() => api("admin/retention/settings", { method: "PUT", body: { minimumDays: minDays } }), "Minimum retention saved")}>Save</button>
        </div>
      </div>
      <div className="admin-card">
        <h3 style={{ margin: 0 }}>Keep copies of deleted mail</h3>
        <div className="muted" style={{ fontSize: 11.5 }}>When mail is permanently deleted (Trash emptied, deleted for good, retention rules, recalls), a hidden copy is kept for this long. Super admins find it in eDiscovery → Preserved mail. People don&apos;t see these copies, and they don&apos;t count toward anyone&apos;s storage.</div>
        <select className="input" style={{ maxWidth: 220 }} value={data.settings.preserveDeletedDays ?? ""} onChange={(e) => void run(() => api("admin/retention/settings", { method: "PUT", body: { preserveDeletedDays: e.target.value ? Number(e.target.value) : null } }), e.target.value ? "Deleted mail will be kept" : "No longer keeping deleted mail")}>
          <option value="">Off</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option><option value="1095">3 years</option><option value="2555">7 years</option>
        </select>
      </div>

      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3>Retention rules</h3>
        <div className="row">
          {data.rules.some((r) => r.enabled) && <button className="btn" onClick={async () => { if (await askConfirm("Run all turned-on rules now? Matching mail is permanently deleted and cannot be recovered.")) void api<{ deleted: number }>("admin/retention/run", { method: "POST" }).then((r) => { toast({ text: `Permanently deleted ${fmt(r.deleted)} message${r.deleted === 1 ? "" : "s"}` }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); }}><Play {...I} />Run all now</button>}
          <button className="btn btn-primary" onClick={() => setEditing("new")}><Plus {...I} />Create rule</button>
        </div>
      </div>
      <div className="muted" style={{ fontSize: 11.5 }}>Rules run automatically every hour. Mailboxes on legal hold are always skipped.</div>
      {data.rules.length === 0 ? <div className="muted">No retention rules. Mail is kept until people delete it (Trash is emptied after 30 days).</div> : (
        <table className="table">
          <thead><tr><th>Rule</th><th>Deletes mail</th><th>Applies to</th><th className="num">Matching now</th><th>Last run</th><th /></tr></thead>
          <tbody>
            {data.rules.map((r) => (
              <tr key={r.id} style={r.enabled ? undefined : { opacity: 0.6 }}>
                <td><div>{r.name}</div>{!r.enabled && <div className="muted" style={{ fontSize: 11.5 }}>Turned off</div>}</td>
                <td>Older than {daysText(r.days)} in {r.folderKinds.map((k) => FOLDERS[k] ?? k).join(", ")}</td>
                <td className="muted">{r.appliesToAll ? "Everyone" : r.mailboxIds.length === 1 ? nameOf(r.mailboxIds[0]!) : `${r.mailboxIds.length} people`}
                  {(r.tagNames.length > 0 || r.senders.length > 0) && <div style={{ fontSize: 11.5 }}>{[r.tagNames.length ? `tagged ${r.tagNames.join(", ")}` : "", r.senders.length ? `from ${r.senders.slice(0, 3).join(", ")}${r.senders.length > 3 ? ` +${r.senders.length - 3}` : ""}` : ""].filter(Boolean).join(" · ")}</div>}</td>
                <td className="num">{fmt(r.matching)}</td>
                <td className="muted" style={{ fontSize: 11.5 }}>{r.lastRunAt ? `${fmtDate(r.lastRunAt)} · ${fmt(r.lastDeleted)} deleted` : "Not yet"}</td>
                <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: "Edit…", onClick: () => setEditing(r) },
                  { label: r.enabled ? "Turn off" : "Turn on", onClick: () => void run(() => api(`admin/retention/rules/${r.id}`, { method: "PATCH", body: { enabled: !r.enabled } }), r.enabled ? "Rule turned off" : "Rule turned on") },
                  ...(r.enabled ? [{ label: "Run now", onClick: async () => { if (await askConfirm(`Permanently delete the ${fmt(r.matching)} matching messages now? This cannot be undone.`)) void api<{ deleted: number }>(`admin/retention/rules/${r.id}/run`, { method: "POST" }).then((x) => { toast({ text: `Permanently deleted ${fmt(x.deleted)} message${x.deleted === 1 ? "" : "s"}` }); load(); }, (e) => toast({ text: errText(e), kind: "error" })); } }] : []),
                  { divider: true, label: "" },
                  { label: "Delete rule", danger: true, onClick: async () => { if (await askConfirm(`Delete the rule "${r.name}"? Mail it would have deleted is kept.`)) void run(() => api(`admin/retention/rules/${r.id}`, { method: "DELETE" }), "Rule deleted"); } },
                ])}>Manage</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="row" style={{ justifyContent: "space-between" }}><h3>Legal holds ({data.holds.length})</h3><button className="btn" onClick={() => setHolding(true)}><Gavel {...I} />Place on hold</button></div>
      <div className="muted" style={{ fontSize: 11.5 }}>While a mailbox is on hold, nothing in it can be permanently deleted: not by its owner, by emptying Trash, or by retention rules. People can still read, file and move mail as usual.</div>
      {data.holds.length > 0 && (
        <table className="table"><thead><tr><th>Person</th><th>Reason</th><th>On hold since</th><th /></tr></thead>
          <tbody>{data.holds.map((h) => (
            <tr key={h.mailboxId}>
              <td><div>{h.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{h.address}</div></td>
              <td className="muted">{h.note || "No reason given"}</td>
              <td className="muted">{fmtDate(h.legalHoldAt, "dateLong")}</td>
              <td style={{ width: 1 }}><button className="btn" onClick={async () => { if (await askConfirm(`Release the legal hold on ${h.address}? Retention rules and deletion apply again.`)) void run(() => api(`admin/retention/holds/${h.mailboxId}`, { method: "DELETE" }), "Hold released"); }}>Release</button></td>
            </tr>
          ))}</tbody></table>
      )}

      {editing && <RuleModal rule={editing === "new" ? null : editing} people={people} minimumDays={data.settings.minimumDays} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {holding && <HoldModal people={people} exclude={new Set(data.holds.map((h) => h.mailboxId))} onClose={() => setHolding(false)}
        onHold={(ids, note) => void run(() => api("admin/retention/holds", { body: { mailboxIds: ids, note } }), `Placed ${ids.length} mailbox${ids.length === 1 ? "" : "es"} on hold`).then(() => setHolding(false))} />}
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
  return (
    <Modal title={rule ? "Edit retention rule" : "Create retention rule"} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const split = (v: string) => v.split(/[,\n;]+/).map((x) => x.trim()).filter(Boolean);
        const body = { name: f.name, days: f.days, folderKinds: [...f.folderKinds], appliesToAll: f.appliesToAll, enabled: f.enabled, mailboxIds: f.appliesToAll ? [] : [...members], tagNames: split(f.tags), senders: split(f.senders) };
        try { await (rule ? api(`admin/retention/rules/${rule.id}`, { method: "PATCH", body }) : api("admin/retention/rules", { body })); onSaved(); }
        catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">Rule name<input className="input" required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Delete mail after 1 year" /></label>
        <label className="muted">Permanently delete mail older than
          <div className="row" style={{ flexWrap: "wrap" }}>
            <input className="input" type="number" min={minimumDays ?? 1} max={3650} required value={f.days} onChange={(e) => setF({ ...f, days: Number(e.target.value) })} style={{ width: 100 }} />
            <span className="muted">days</span>
            <div className="seg">{DAY_PRESETS.map(([l, v]) => <button key={l} type="button" className={f.days === v ? "on" : ""} onClick={() => setF({ ...f, days: v })}>{l}</button>)}</div>
          </div>
        </label>
        <div className="muted">In these folders</div>
        <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
          {Object.entries(FOLDERS).map(([k, l]) => <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.folderKinds.has(k)} onChange={() => setF({ ...f, folderKinds: toggleIn(f.folderKinds, k) })} />{l}</label>)}
        </div>
        <label className="muted">Applies to<select className="input" value={f.appliesToAll ? "all" : "some"} onChange={(e) => setF({ ...f, appliesToAll: e.target.value === "all" })}><option value="all">Everyone in the organization</option><option value="some">Selected people</option></select></label>
        {!f.appliesToAll && <PeoplePicker people={people} selected={members} onToggle={(id) => setMembers((s) => toggleIn(s, id))} />}
        <div className="muted" style={{ marginTop: 4 }}>Only mail that matches (optional — leave both empty for all mail)</div>
        <label className="muted">Tagged with any of
          <input className="input" value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} placeholder="Newsletters, Receipts" />
          <span style={{ fontSize: 11.5 }}>Tag names, separated by commas. Matches that tag in everyone&apos;s mailbox.</span>
        </label>
        <label className="muted">From any of these senders
          <textarea className="input" rows={3} value={f.senders} onChange={(e) => setF({ ...f, senders: e.target.value })} placeholder={"alerts@monitoring.example.com\nnewsletter.example.com"} />
          <span style={{ fontSize: 11.5 }}>One per line: an email address, or a domain for everyone there (subdomains included). With tags too, mail must match both.</span>
        </label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />Turn this rule on</label>
        <div className="muted" style={{ fontSize: 11.5 }}>Deleted mail cannot be recovered. Drafts, templates and scheduled mail are never touched.{minimumDays ? ` Rules cannot be shorter than the minimum retention period (${minimumDays} days).` : ""}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy}>{rule ? <Pencil {...I} /> : <Plus {...I} />}{rule ? "Save rule" : "Create rule"}</button></div>
      </form>
    </Modal>
  );
}

function HoldModal({ people, exclude, onClose, onHold }: { people: ReturnType<typeof usePeople>; exclude: Set<string>; onClose: () => void; onHold: (ids: string[], note: string) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState("");
  return (
    <Modal title="Place mailboxes on legal hold" onClose={onClose}>
      <PeoplePicker people={people} exclude={exclude} selected={selected} onToggle={(id) => setSelected((s) => toggleIn(s, id))} />
      <label className="muted">Reason (optional, visible to admins only)<input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Case reference" /></label>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!selected.size} onClick={() => onHold([...selected], note)}><UserPlus {...I} />Place {selected.size || ""} on hold</button>
      </div>
    </Modal>
  );
}

