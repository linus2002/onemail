"use client";
import { useCallback, useEffect, useState } from "react";
import { FolderSync, Play, Plug, Search, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { useToast } from "../mail/ui";
import { fmt as fmtDate } from "../time";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
type Attrs = { id: string; email: string; name: string; firstName: string; lastName: string };
type Item = { email: string; name?: string; reason?: string };
interface Report { dryRun: boolean; directoryUsers: number; created: Item[]; linked: Item[]; updated: Item[]; suspended: Item[]; restored: Item[]; skipped: Item[]; removalSkipped: string | null; counts: Record<string, number> }
interface Config {
  enabled: boolean; url: string; startTls: boolean; bindDn: string; baseDn: string; userFilter: string; attributes: Attrs; groupDn: string | null;
  createUsers: boolean; linkExisting: boolean; onRemoved: "suspend" | "ignore"; intervalHours: number; lastRunAt: string | null; lastStatus: string | null; lastError: string | null; lastReport: Report | null;
}
interface Overview { config: Config | null; managedUsers: number; presets: Record<"ad" | "openldap", { userFilter: string; attributes: Attrs }> }

const LABELS: [keyof Report["counts"], string][] = [["created", "New accounts"], ["linked", "Linked to existing accounts"], ["updated", "Names updated"], ["suspended", "Suspended"], ["restored", "Restored"], ["skipped", "Skipped"]];

function ReportView({ r }: { r: Report }) {
  return (
    <div className="admin-card">
      <strong>{r.dryRun ? "Preview: nothing has been changed yet" : "Last sync"} · {r.directoryUsers} people in the directory</strong>
      {r.removalSkipped && <div className="error" style={{ fontSize: 12 }}>{r.removalSkipped}</div>}
      <div className="tiles">{LABELS.map(([k, l]) => <div key={k} className="stat-tile"><span className="muted">{l}</span><span className="v">{r.counts[k] ?? 0}</span></div>)}</div>
      {LABELS.map(([k, l]) => {
        const list = r[k as "created"] as Item[];
        return list?.length ? (
          <details key={k}><summary>{l} ({r.counts[k]})</summary>
            <table className="table" style={{ fontSize: 12 }}><tbody>{list.map((x, i) => <tr key={i}><td>{x.email}</td><td className="muted">{x.name ?? ""}</td><td className="muted">{x.reason ?? ""}</td></tr>)}</tbody></table>
            {(r.counts[k] ?? 0) > list.length && <div className="muted" style={{ fontSize: 11 }}>Showing the first {list.length}.</div>}
          </details>
        ) : null;
      })}
    </div>
  );
}

export function DirectorySection() {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [f, setF] = useState<(Omit<Config, "lastRunAt" | "lastStatus" | "lastError" | "lastReport"> & { preset: "ad" | "openldap" | "custom"; bindPassword: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<{ count: number; sample: { email: string; name: string; disabled: boolean; dn: string }[] } | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const load = useCallback(() => {
    void api<Overview>("admin/directory").then((o) => {
      setD(o);
      const c = o.config;
      setF({
        preset: c ? "custom" : "ad", bindPassword: "", enabled: c?.enabled ?? false, url: c?.url ?? "ldaps://", startTls: c?.startTls ?? false, bindDn: c?.bindDn ?? "", baseDn: c?.baseDn ?? "",
        userFilter: c?.userFilter ?? o.presets.ad.userFilter, attributes: (c?.attributes as Attrs) ?? o.presets.ad.attributes, groupDn: c?.groupDn ?? "",
        createUsers: c?.createUsers ?? true, linkExisting: c?.linkExisting ?? true, onRemoved: c?.onRemoved ?? "suspend", intervalHours: c?.intervalHours ?? 6,
      });
    }, (e) => toast({ text: errText(e) }));
  }, [toast]);
  useEffect(load, [load]);
  if (!d || !f) return <div className="empty">Loading…</div>;
  const c = d.config;
  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => { setBusy(key); try { await fn(); if (ok) toast({ text: ok }); } catch (e) { toast({ text: errText(e) }); } finally { setBusy(null); } };
  const save = (enabled = f.enabled) => act("save", async () => {
    const body = { ...f, enabled, groupDn: f.groupDn || null, bindPassword: f.bindPassword || undefined };
    await api("admin/directory", { method: "PUT", body });
    setF({ ...f, bindPassword: "", enabled });
    load();
  }, "Directory settings saved");
  const usePreset = (p: "ad" | "openldap") => setF({ ...f, preset: p, userFilter: d.presets[p].userFilter, attributes: d.presets[p].attributes });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF({ ...f, [k]: v });

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>Directory sync</h2>
        {c && <span className={`att-status ${c.enabled ? "accepted" : ""}`}>{c.enabled ? `On · every ${c.intervalHours} h` : "Off"}</span>}</div>
      <div className="muted">Keep people in step with your LDAP or Active Directory: new directory users get a mailbox, name changes follow, and people disabled or removed in the directory are suspended (and restored if they come back). Synced people sign in with their directory password; two-factor still applies. The super admin always keeps a Relaymail password.</div>

      <div className="admin-card">
        <div className="row" style={{ flexWrap: "wrap" }}><span className="muted">Directory type:</span>
          <div className="seg"><button className={f.preset === "ad" ? "on" : ""} onClick={() => usePreset("ad")}>Active Directory</button><button className={f.preset === "openldap" ? "on" : ""} onClick={() => usePreset("openldap")}>OpenLDAP</button><button className={f.preset === "custom" ? "on" : ""} onClick={() => set("preset", "custom")}>Custom</button></div></div>
        <div className="row" style={{ alignItems: "end", flexWrap: "wrap" }}>
          <label className="muted" style={{ flex: 2, minWidth: 260 }}>Server<input className="input" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="ldaps://dc1.example.com:636" /></label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.startTls} disabled={f.url.toLowerCase().startsWith("ldaps")} onChange={(e) => set("startTls", e.target.checked)} />Use StartTLS (for ldap://)</label>
        </div>
        {f.url.toLowerCase().startsWith("ldap://") && !f.startTls && <div className="error" style={{ fontSize: 11.5 }}>Without ldaps:// or StartTLS, directory passwords travel unencrypted.</div>}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <label className="muted" style={{ flex: 1, minWidth: 260 }}>Service account (bind DN)<input className="input" value={f.bindDn} onChange={(e) => set("bindDn", e.target.value)} placeholder="CN=relaymail-sync,OU=Service,DC=example,DC=com" /></label>
          <label className="muted" style={{ flex: 1, minWidth: 200 }}>Password<input className="input" type="password" autoComplete="new-password" value={f.bindPassword} onChange={(e) => set("bindPassword", e.target.value)} placeholder={c ? "Unchanged" : ""} /></label>
        </div>
        <label className="muted">Search under (base DN)<input className="input" value={f.baseDn} onChange={(e) => set("baseDn", e.target.value)} placeholder="OU=Staff,DC=example,DC=com" /></label>
        <label className="muted">Only members of this group (optional DN)<input className="input" value={f.groupDn ?? ""} onChange={(e) => set("groupDn", e.target.value)} placeholder="CN=Mail users,OU=Groups,DC=example,DC=com" /></label>
        <details open={f.preset === "custom"}>
          <summary className="muted">User filter and attributes</summary>
          <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
            <label className="muted">User filter<input className="input" style={{ fontFamily: "monospace" }} value={f.userFilter} onChange={(e) => setF({ ...f, preset: "custom", userFilter: e.target.value })} /></label>
            <div className="row" style={{ flexWrap: "wrap" }}>
              {(["id", "email", "name", "firstName", "lastName"] as (keyof Attrs)[]).map((k) => (
                <label key={k} className="muted" style={{ width: 150 }}>{({ id: "Unique id", email: "Email", name: "Display name", firstName: "First name", lastName: "Last name" })[k]}
                  <input className="input" value={f.attributes[k]} onChange={(e) => setF({ ...f, preset: "custom", attributes: { ...f.attributes, [k]: e.target.value } })} /></label>
              ))}
            </div>
          </div>
        </details>
        <div style={{ display: "grid", gap: 6 }}>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.createUsers} onChange={(e) => set("createUsers", e.target.checked)} />Create accounts for new directory users on our domains</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.linkExisting} onChange={(e) => set("linkExisting", e.target.checked)} />Link existing accounts with the same address (they then sign in with their directory password)</label>
          <label className="muted" style={{ maxWidth: 420 }}>When someone is disabled or removed in the directory
            <select className="input" value={f.onRemoved} onChange={(e) => set("onRemoved", e.target.value as Config["onRemoved"])}><option value="suspend">Suspend their account (mail is kept)</option><option value="ignore">Do nothing</option></select></label>
          <label className="muted" style={{ maxWidth: 240 }}>Sync every
            <select className="input" value={f.intervalHours} onChange={(e) => set("intervalHours", Number(e.target.value))}>{[1, 3, 6, 12, 24].map((h) => <option key={h} value={h}>{h} hour{h === 1 ? "" : "s"}</option>)}</select></label>
        </div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void save()}>Save</button>
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("test", async () => setTest(await api("admin/directory/test", { method: "POST" })))}><Plug {...I} />{busy === "test" ? "Connecting…" : "Test connection"}</button>}
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("preview", async () => setReport(await api<Report>("admin/directory/preview", { method: "POST" })))}><Search {...I} />{busy === "preview" ? "Reading…" : "Preview changes"}</button>}
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("sync", async () => { setReport(await api<Report>("admin/directory/sync", { method: "POST", body: {} })); load(); })}><FolderSync {...I} />{busy === "sync" ? "Syncing…" : "Sync now"}</button>}
          {c && !c.enabled && <button className="btn" disabled={busy !== null} onClick={() => void save(true)}><Play {...I} />Turn on automatic sync</button>}
          {c?.enabled && <button className="btn" disabled={busy !== null} onClick={() => void save(false)}>Turn off automatic sync</button>}
          {c && <button className="btn btn-danger" disabled={busy !== null} onClick={() => { if (confirm(`Disconnect the directory? The ${d.managedUsers} synced people keep their accounts and mail, but can't sign in until they get a Relaymail password (send reset links from Users).`)) void act("remove", async () => { await api("admin/directory", { method: "DELETE" }); load(); setReport(null); setTest(null); }, "Directory disconnected"); }}><Trash2 {...I} />Disconnect</button>}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>Use a read-only service account. Its password is stored encrypted and never shown again. Always preview before the first sync.</div>
      </div>

      {test && (
        <div className="admin-card">
          <strong>Connected · {test.count} people match</strong>
          <table className="table" style={{ fontSize: 12 }}><tbody>{test.sample.map((u) => <tr key={u.dn}><td>{u.email || <span className="error">no email</span>}</td><td>{u.name}</td><td className="muted">{u.disabled ? "disabled" : ""}</td><td className="muted" style={{ wordBreak: "break-all" }}>{u.dn}</td></tr>)}</tbody></table>
        </div>
      )}
      {report && <ReportView r={report} />}
      {report?.removalSkipped && !report.dryRun && <button className="btn btn-danger" style={{ justifySelf: "start" }} disabled={busy !== null} onClick={() => { if (confirm("Suspend everyone the directory no longer lists? Check the preview first.")) void act("force", async () => { setReport(await api<Report>("admin/directory/sync", { method: "POST", body: { force: true } })); load(); }); }}>Run anyway</button>}
      {!report && c?.lastReport && <ReportView r={c.lastReport} />}
      {c?.lastRunAt && <div className="muted" style={{ fontSize: 11.5 }}>Last run {fmtDate(c.lastRunAt)} · {d.managedUsers} people synced{c.lastStatus === "error" && c.lastError ? <span className="error"> · {c.lastError}</span> : ""}</div>}
    </div>
  );
}
