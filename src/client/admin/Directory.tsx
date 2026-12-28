"use client";
import { useCallback, useEffect, useState } from "react";
import { FolderSync, Play, Plug, Search, Trash2 } from "lucide-react";
import { api } from "../api";
import { useToast, LoadingMail } from "../mail/ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, askPrompt, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { t as tr } from "../i18n";
import { EmptyState } from "./EmptyState";

const I = { size: 16, strokeWidth: 1.6 } as const;
type Attrs = { id: string; email: string; name: string; firstName: string; lastName: string };
type Item = { email: string; name?: string; reason?: string };
interface Report { dryRun: boolean; directoryUsers: number; created: Item[]; linked: Item[]; updated: Item[]; suspended: Item[]; restored: Item[]; skipped: Item[]; removalSkipped: string | null; counts: Record<string, number>;
  groups?: { directoryGroups: number; created: Item[]; changed: Item[]; removed: Item[]; skipped: string | null } }
interface Config {
  enabled: boolean; url: string; startTls: boolean; bindDn: string; baseDn: string; userFilter: string; attributes: Attrs; groupDn: string | null; syncGroups?: boolean; groupFilter?: string | null;
  createUsers: boolean; linkExisting: boolean; onRemoved: "suspend" | "ignore"; intervalHours: number; lastRunAt: string | null; lastStatus: string | null; lastError: string | null; lastReport: Report | null;
}
interface Overview { config: Config | null; managedUsers: number; plaintextBlocked?: boolean; presets: Record<"ad" | "openldap", { userFilter: string; groupFilter: string; attributes: Attrs }> }

const LABELS: [keyof Report["counts"], string][] = [["created", "New accounts"], ["linked", "Linked to existing accounts"], ["updated", "Names updated"], ["suspended", "Suspended"], ["restored", "Restored"], ["skipped", "Skipped"]];

function ReportView({ r }: { r: Report }) {
  return (
    <div className="admin-card">
      <strong>{r.dryRun ? tr("Preview: nothing has been changed yet") : tr("Last sync")} · {tr(r.directoryUsers === 1 ? "{n} person in the directory" : "{n} people in the directory", { n: r.directoryUsers })}</strong>
      {r.removalSkipped && <div className="error" style={{ fontSize: 12 }}>{r.removalSkipped}</div>}
      <div className="tiles">{LABELS.map(([k, l]) => <div key={k} className="stat-tile"><span className="muted">{tr(l)}</span><span className="v">{r.counts[k] ?? 0}</span></div>)}</div>
      {r.groups && (
        <div className="muted" style={{ fontSize: 12 }}>
          {tr("Groups: {total} in the directory · {created} created · {changed} changed · {removed} removed", { total: r.groups.directoryGroups, created: r.groups.created.length, changed: r.groups.changed.length, removed: r.groups.removed.length })}
          {r.groups.skipped && <div className="error">{r.groups.skipped}</div>}
        </div>
      )}
      {LABELS.map(([k, l]) => {
        const list = r[k as "created"] as Item[];
        return list?.length ? (
          <details key={k}><summary>{tr(l)} ({r.counts[k]})</summary>
            <table className="table" style={{ fontSize: 12 }}><tbody>{list.map((x, i) => <tr key={i}><td>{x.email}</td><td className="muted">{x.name ?? ""}</td><td className="muted">{x.reason ?? ""}</td></tr>)}</tbody></table>
            {(r.counts[k] ?? 0) > list.length && <div className="muted" style={{ fontSize: 11 }}>{tr("Showing the first {n}.", { n: list.length })}</div>}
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
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // The form as loaded: switching sections with edits not saved asks first.
  const [savedF, setSavedF] = useState("");
  useAdminDirty(f !== null && snapshot(f) !== savedF);
  const load = useCallback(() => {
    void api<Overview>("admin/directory").then((o) => {
      setD(o);
      const c = o.config;
      const form: NonNullable<typeof f> = {
        preset: c ? "custom" : "ad", bindPassword: "", enabled: c?.enabled ?? false, url: c?.url ?? "ldaps://", startTls: c?.startTls ?? false, bindDn: c?.bindDn ?? "", baseDn: c?.baseDn ?? "",
        userFilter: c?.userFilter ?? o.presets.ad.userFilter, attributes: (c?.attributes as Attrs) ?? o.presets.ad.attributes, groupDn: c?.groupDn ?? "",
        syncGroups: c?.syncGroups ?? false, groupFilter: c?.groupFilter ?? "",
        createUsers: c?.createUsers ?? true, linkExisting: c?.linkExisting ?? true, onRemoved: c?.onRemoved ?? "suspend", intervalHours: c?.intervalHours ?? 6,
      };
      setF(form);
      setSavedF(snapshot(form));
    }, (e) => setLoadErr(errText(e)));
  }, []);
  useEffect(load, [load]);
  if (loadErr && (!d || !f)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d || !f) return <LoadingMail />;
  const c = d.config;
  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => { setBusy(key); try { await fn(); if (ok) toast({ text: ok }); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(null); } };
  const save = (enabled = f.enabled) => act("save", async () => {
    const body = { ...f, enabled, groupDn: f.groupDn || null, groupFilter: f.groupFilter || null, bindPassword: f.bindPassword || undefined };
    await api("admin/directory", { method: "PUT", body });
    setF({ ...f, bindPassword: "", enabled });
    load();
  }, tr("Directory settings saved"));
  const applyPreset = (p: "ad" | "openldap") => setF({ ...f, preset: p, userFilter: d.presets[p].userFilter, attributes: d.presets[p].attributes });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF({ ...f, [k]: v });

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{tr("Directory sync")}</h2>
        {c && <span className={`att-status ${c.enabled ? "accepted" : ""}`}>{c.enabled ? tr("On · every {n} h", { n: c.intervalHours }) : tr("Off")}</span>}</div>
      <div className="muted">{tr("Keep people in step with your LDAP or Active Directory: new directory users get a mailbox, name changes follow, and people disabled or removed in the directory are suspended (and restored if they come back). Synced people sign in with their directory password; two-factor still applies. The super admin always keeps a Bishnoi password.")}</div>
      {d.plaintextBlocked && <div className="error" role="alert">{tr("The directory connection isn't encrypted (ldap:// without StartTLS), which this server no longer allows: passwords would cross the network in clear text. Switch to ldaps:// or turn on StartTLS in Admin console → Directory sync.")}</div>}

      <div className="admin-card">
        <div className="row" style={{ flexWrap: "wrap" }}><span className="muted">{tr("Directory type:")}</span>
          <div className="seg"><button className={f.preset === "ad" ? "on" : ""} onClick={() => applyPreset("ad")}>Active Directory</button><button className={f.preset === "openldap" ? "on" : ""} onClick={() => applyPreset("openldap")}>OpenLDAP</button><button className={f.preset === "custom" ? "on" : ""} onClick={() => set("preset", "custom")}>{tr("Custom")}</button></div></div>
        <div className="row" style={{ alignItems: "end", flexWrap: "wrap" }}>
          <label className="muted" style={{ flex: 2, minWidth: 260 }}>{tr("Server")}<input className="input" value={f.url} onChange={(e) => set("url", e.target.value)} placeholder="ldaps://dc1.example.com:636" /></label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.startTls} disabled={f.url.toLowerCase().startsWith("ldaps")} onChange={(e) => set("startTls", e.target.checked)} />{tr("Use StartTLS (for ldap://)")}</label>
        </div>
        {f.url.toLowerCase().startsWith("ldap://") && !f.startTls && <div className="error" style={{ fontSize: 11.5 }}>{tr("Without ldaps:// or StartTLS, directory passwords travel unencrypted.")}</div>}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <label className="muted" style={{ flex: 1, minWidth: 260 }}>{tr("Service account (bind DN)")}<input className="input" value={f.bindDn} onChange={(e) => set("bindDn", e.target.value)} placeholder="CN=bishnoi-sync,OU=Service,DC=example,DC=com" /></label>
          <label className="muted" style={{ flex: 1, minWidth: 200 }}>{tr("Password")}<input className="input" type="password" autoComplete="new-password" value={f.bindPassword} onChange={(e) => set("bindPassword", e.target.value)} placeholder={c ? tr("Unchanged") : ""} /></label>
        </div>
        {c && !f.bindPassword && (f.url !== c.url || f.bindDn !== c.bindDn || (c.startTls && !f.startTls)) && <div className="error" style={{ fontSize: 11.5 }}>{tr("Enter the service account's password again: it's needed whenever the server, the service account or StartTLS changes")}</div>}
        <label className="muted">{tr("Search under (base DN)")}<input className="input" value={f.baseDn} onChange={(e) => set("baseDn", e.target.value)} placeholder="OU=Staff,DC=example,DC=com" /></label>
        <label className="muted">{tr("Only members of this group (optional DN)")}<input className="input" value={f.groupDn ?? ""} onChange={(e) => set("groupDn", e.target.value)} placeholder="CN=Mail users,OU=Groups,DC=example,DC=com" /></label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={Boolean(f.syncGroups)} onChange={(e) => set("syncGroups", e.target.checked)} />{tr("Also sync groups: directory groups become Bishnoi groups with the synced people as members")}</label>
        {f.syncGroups && <label className="muted">{tr("Groups to sync (LDAP filter, optional)")}<input className="input" value={f.groupFilter ?? ""} onChange={(e) => set("groupFilter", e.target.value)} placeholder={d.presets.ad.groupFilter} />
          <span style={{ fontSize: 11.5 }}>{tr("Empty uses (objectClass=group) for Active Directory, groupOfNames / groupOfUniqueNames for OpenLDAP. Groups keep the directory's mail address when it's on your domain, otherwise one is made from the name.")}</span></label>}
        <details open={f.preset === "custom"}>
          <summary className="muted">{tr("User filter and attributes")}</summary>
          <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
            <label className="muted">{tr("User filter")}<input className="input" style={{ fontFamily: "monospace" }} value={f.userFilter} onChange={(e) => setF({ ...f, preset: "custom", userFilter: e.target.value })} /></label>
            <div className="row" style={{ flexWrap: "wrap" }}>
              {(["id", "email", "name", "firstName", "lastName"] as (keyof Attrs)[]).map((k) => (
                <label key={k} className="muted" style={{ width: 150 }}>{tr(({ id: "Unique id", email: "Email", name: "Display name", firstName: "First name", lastName: "Last name" })[k])}
                  <input className="input" value={f.attributes[k]} onChange={(e) => setF({ ...f, preset: "custom", attributes: { ...f.attributes, [k]: e.target.value } })} /></label>
              ))}
            </div>
          </div>
        </details>
        <div style={{ display: "grid", gap: 6 }}>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.createUsers} onChange={(e) => set("createUsers", e.target.checked)} />{tr("Create accounts for new directory users on our domains")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.linkExisting} onChange={(e) => set("linkExisting", e.target.checked)} />{tr("Link existing accounts with the same address (they then sign in with their directory password)")}</label>
          <label className="muted" style={{ maxWidth: 420 }}>{tr("When someone is disabled or removed in the directory")}
            <select className="input" value={f.onRemoved} onChange={(e) => set("onRemoved", e.target.value as Config["onRemoved"])}><option value="suspend">{tr("Suspend their account (mail is kept)")}</option><option value="ignore">{tr("Do nothing")}</option></select></label>
          <label className="muted" style={{ maxWidth: 240 }}>{tr("Sync every")}
            <select className="input" value={f.intervalHours} onChange={(e) => set("intervalHours", Number(e.target.value))}>{[1, 3, 6, 12, 24].map((h) => <option key={h} value={h}>{tr(h === 1 ? "{n} hour" : "{n} hours", { n: h })}</option>)}</select></label>
        </div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void save()}>{tr("Save")}</button>
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("test", async () => setTest(await api("admin/directory/test", { method: "POST" })))}><Plug {...I} />{busy === "test" ? tr("Connecting…") : tr("Test connection")}</button>}
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("preview", async () => setReport(await api<Report>("admin/directory/preview", { method: "POST" })))}><Search {...I} />{busy === "preview" ? tr("Reading…") : tr("Preview changes")}</button>}
          {c && <button className="btn" disabled={busy !== null} onClick={() => void act("sync", async () => { setReport(await api<Report>("admin/directory/sync", { method: "POST", body: {} })); load(); })}><FolderSync {...I} />{busy === "sync" ? tr("Syncing…") : tr("Sync now")}</button>}
          {c && !c.enabled && <button className="btn" disabled={busy !== null} onClick={() => void save(true)}><Play {...I} />{tr("Turn on automatic sync")}</button>}
          {c?.enabled && <button className="btn" disabled={busy !== null} onClick={() => void save(false)}>{tr("Turn off automatic sync")}</button>}
          {c && <button className="btn btn-danger" disabled={busy !== null} onClick={async () => { if (await askConfirm(tr("Disconnect the directory? The {n} synced people keep their accounts and mail, but can't sign in until they get a Bishnoi password (send reset links from Users).", { n: d.managedUsers }), { ok: "Disconnect", danger: true })) void act("remove", async () => { await api("admin/directory", { method: "DELETE" }); load(); setReport(null); setTest(null); }, tr("Directory disconnected")); }}><Trash2 {...I} />{tr("Disconnect")}</button>}
        </div>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Use a read-only service account. Its password is stored encrypted and never shown again. Always preview before the first sync.")}</div>
      </div>

      {test && (
        <div className="admin-card">
          <strong>{tr(test.count === 1 ? "Connected · {n} person matches" : "Connected · {n} people match", { n: test.count })}</strong>
          <table className="table" style={{ fontSize: 12 }}><tbody>{test.sample.map((u) => <tr key={u.dn}><td>{u.email || <span className="error">{tr("no email")}</span>}</td><td>{u.name}</td><td className="muted">{u.disabled ? tr("disabled") : ""}</td><td className="muted" style={{ wordBreak: "break-all" }}>{u.dn}</td></tr>)}</tbody></table>
        </div>
      )}
      {report && <ReportView r={report} />}
      {report?.removalSkipped && !report.dryRun && <button className="btn btn-danger" style={{ justifySelf: "start" }} disabled={busy !== null} onClick={async () => { if (await askConfirm(tr("Suspend everyone the directory no longer lists? Check the preview first."), { ok: "Suspend", danger: true })) void act("force", async () => { setReport(await api<Report>("admin/directory/sync", { method: "POST", body: { force: true } })); load(); }); }}>{tr("Run anyway")}</button>}
      {!report && c?.lastReport && <ReportView r={c.lastReport} />}
      {c?.lastRunAt && <div className="muted" style={{ fontSize: 11.5 }}>{tr(d.managedUsers === 1 ? "Last run {date} · {n} person synced" : "Last run {date} · {n} people synced", { date: fmtDate(c.lastRunAt), n: d.managedUsers })}{c.lastStatus === "error" && c.lastError ? <span className="error"> · {c.lastError}</span> : ""}</div>}
      <ScimSection />
    </div>
  );
}

type ScimToken = { id: string; name: string; createdAt: string; lastUsedAt: string | null };

/** SCIM provisioning: tokens for Okta, Microsoft Entra ID and other identity providers. */
function ScimSection() {
  const toast = useToast();
  const [tokens, setTokens] = useState<ScimToken[]>([]);
  const [created, setCreated] = useState<{ token: string; baseUrl: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => api<ScimToken[]>("admin/directory/scim-tokens").then(setTokens, (e) => toast({ text: tr("Couldn't load SCIM tokens: {error}", { error: errText(e) }), kind: "error" })), [toast]);
  useEffect(() => { void load(); }, [load]);
  const baseUrl = `${typeof window !== "undefined" ? window.location.origin : ""}/api/scim/v2`;
  const copy = (v: string) => void navigator.clipboard?.writeText(v).then(() => toast({ text: tr("Copied") }), () => toast({ text: tr("Couldn't copy; select it and copy it yourself"), kind: "error" }));
  const create = async () => {
    if (creating) return;
    const name = await askPrompt(tr("Name this token (for example, the identity provider it's for)"), "Okta", { title: tr("New SCIM token"), ok: tr("Create token") });
    if (!name?.trim()) return;
    setCreating(true);
    try { setCreated(await api<{ token: string; baseUrl: string }>("admin/directory/scim-tokens", { body: { name: name.trim() } })); void load(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setCreating(false); }
  };
  const revoke = async (t: ScimToken) => {
    if (!await askConfirm(tr("Revoke “{name}”? The identity provider using it stops provisioning at once.", { name: t.name }), { ok: "Revoke", danger: true })) return;
    try { await api(`admin/directory/scim-tokens/${t.id}`, { method: "DELETE" }); void load(); toast({ text: tr("Token revoked") }); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <div style={{ display: "grid", gap: 10, marginTop: 24 }}>
      <h3 style={{ margin: 0 }}>{tr("User provisioning (SCIM)")}</h3>
      <p className="muted" style={{ margin: 0 }}>
        {tr("Let Okta, Microsoft Entra ID, OneLogin or another identity provider create, update and suspend people here automatically.")}{" "}
        {tr("People it creates get a mailbox on your domain and sign in with single sign-on. Deactivating someone suspends them (their mail is kept). Groups you push become Bishnoi groups with their members, and stay in step.")}
      </p>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <span className="muted">{tr("SCIM base URL")}</span><code style={{ userSelect: "all" }}>{baseUrl}</code>
        <button className="btn" onClick={() => copy(baseUrl)}>{tr("Copy")}</button>
      </div>
      {created && (
        <div className="banner" style={{ display: "grid", gap: 6 }}>
          <strong>{tr("Copy this token now: it won't be shown again.")}</strong>
          <div className="row" style={{ flexWrap: "wrap" }}><code style={{ userSelect: "all", wordBreak: "break-all" }}>{created.token}</code><button className="btn" onClick={() => copy(created.token)}>{tr("Copy")}</button></div>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("In your identity provider, use “HTTP header” / “Bearer token” authentication with this token, and userName = the person's email address.")}</div>
          <div><button className="btn" onClick={() => setCreated(null)}>{tr("Done")}</button></div>
        </div>
      )}
      <table className="table">
        <thead><tr><th>{tr("Token")}</th><th>{tr("Created")}</th><th>{tr("Last used")}</th><th /></tr></thead>
        <tbody>
          {tokens.length === 0 && <tr><td colSpan={4}><EmptyState compact text={tr("No tokens yet.")} /></td></tr>}
          {tokens.map((t) => (
            <tr key={t.id}><td>{t.name}</td><td className="muted">{fmtDate(t.createdAt)}</td><td className="muted">{t.lastUsedAt ? fmtDate(t.lastUsedAt) : tr("Never")}</td>
              <td><button className="btn" onClick={() => void revoke(t)}><Trash2 size={15} strokeWidth={1.6} />{tr("Revoke")}</button></td></tr>
          ))}
        </tbody>
      </table>
      <div><button className="btn btn-primary" disabled={creating} onClick={() => void create()}>{creating ? tr("Creating…") : tr("Create token")}</button></div>
    </div>
  );
}
