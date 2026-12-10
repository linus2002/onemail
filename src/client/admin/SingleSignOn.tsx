"use client";
import { useCallback, useEffect, useState } from "react";
import { Copy, FileUp, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { useToast, LoadingMail } from "../mail/ui";
import { fmt as fmtDate } from "../time";
import { askConfirm } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { t } from "../i18n";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
interface Cert { pem: string; subject: string; validFrom: string; validTo: string; fingerprint256: string }
interface Config {
  enabled: boolean; idpEntityId: string; idpSsoUrl: string; idpCerts: Cert[]; emailAttribute: string | null; nameAttribute: string | null;
  enforce: boolean; createUsers: boolean; lastLoginAt: string | null; lastError: string | null; lastErrorAt: string | null;
  idpSloUrl: string | null; allowIdpInitiated: boolean; signRequests: boolean; spCert: Cert | null;
}
interface Overview { config: Config | null; sp: { entityId: string; acsUrl: string; metadataUrl: string; sloUrl: string }; canEdit: boolean }
type Form = { enabled: boolean; idpEntityId: string; idpSsoUrl: string; idpCerts: string; emailAttribute: string; nameAttribute: string; enforce: boolean; createUsers: boolean; idpSloUrl: string; allowIdpInitiated: boolean; signRequests: boolean };

const SOON_MS = 30 * 24 * 3600_000;

function CopyField({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <label className="muted">{label}
      <div className="row"><input className="input" readOnly value={value} style={{ fontFamily: "monospace", fontSize: 12 }} onFocus={(e) => e.target.select()} />
        <button type="button" className="btn" title={t("Copy")} onClick={() => void navigator.clipboard.writeText(value).then(() => toast({ text: t("Copied") }))}><Copy {...I} /></button></div>
    </label>
  );
}

export function SingleSignOnSection() {
  const toast = useToast();
  const [d, setD] = useState<Overview | null>(null);
  const [f, setF] = useState<Form | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // The form as loaded: switching sections with edits not saved asks first.
  const [savedF, setSavedF] = useState("");
  useAdminDirty(f !== null && snapshot(f) !== savedF);
  const load = useCallback(() => {
    void api<Overview>("admin/sso").then((o) => {
      setD(o);
      const c = o.config;
      const form: NonNullable<typeof f> = {
        enabled: c?.enabled ?? false, idpEntityId: c?.idpEntityId ?? "", idpSsoUrl: c?.idpSsoUrl ?? "", idpCerts: c?.idpCerts.map((x) => x.pem).join("\n") ?? "",
        emailAttribute: c?.emailAttribute ?? "", nameAttribute: c?.nameAttribute ?? "", enforce: c?.enforce ?? false, createUsers: c?.createUsers ?? false,
        idpSloUrl: c?.idpSloUrl ?? "", allowIdpInitiated: c?.allowIdpInitiated ?? false, signRequests: c?.signRequests ?? true,
      };
      setF(form);
      setSavedF(snapshot(form));
    }, (e) => setLoadErr(errText(e)));
  }, [toast]);
  useEffect(load, [load]);
  if (loadErr && (!d || !f)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d || !f) return <LoadingMail />;
  const c = d.config;
  const ro = !d.canEdit;
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF({ ...f, [k]: v });
  const act = async (key: string, fn: () => Promise<unknown>, ok?: string) => { setBusy(key); try { await fn(); if (ok) toast({ text: ok }); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(null); } };
  const save = (patch: Partial<Form> = {}) => act("save", async () => {
    const body = { ...f, ...patch, emailAttribute: (patch.emailAttribute ?? f.emailAttribute) || null, nameAttribute: (patch.nameAttribute ?? f.nameAttribute) || null, idpSloUrl: (patch.idpSloUrl ?? f.idpSloUrl) || null };
    await api("admin/sso", { method: "PUT", body });
    load();
  }, t("Single sign-on settings saved"));
  const importMetadata = (file: File) => act("import", async () => {
    const m = await api<{ idpEntityId: string; idpSsoUrl: string; idpCerts: string[]; idpSloUrl: string | null }>("admin/sso/metadata", { body: { xml: await file.text() } });
    setF({ ...f, idpEntityId: m.idpEntityId, idpSsoUrl: m.idpSsoUrl, idpCerts: m.idpCerts.join("\n"), idpSloUrl: m.idpSloUrl ?? f.idpSloUrl });
  }, t("Read the identity provider's metadata. Check the details and save."));

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{t("Single sign-on (SAML)")}</h2>
        {c && <span className={`att-status ${c.enabled ? "accepted" : ""}`}>{c.enabled ? (c.enforce ? t("On · required") : t("On")) : t("Off")}</span>}</div>
      <div className="muted">{t("People sign in through your identity provider (Okta, Microsoft Entra ID, Google Workspace, OneLogin or any SAML 2.0 provider) by choosing “Sign in with single sign-on”. Only addresses on your organization's domains can sign in this way. Relaymail two-factor still applies to people who turned it on.")}</div>
      {ro && <div className="admin-card muted">{t("Only the super admin can change single sign-on: whoever controls the identity provider can sign in as anyone in the organization.")}</div>}

      <div className="admin-card">
        <strong>{t("1. Add Relaymail to your identity provider")}</strong>
        <div className="muted" style={{ fontSize: 12 }}>{t("Create a SAML app with these values, or give it the metadata URL. Send the email address as the NameID (format emailAddress), or as an attribute you name below.")}</div>
        <CopyField label={t("Entity ID (Audience)")} value={d.sp.entityId} />
        <CopyField label={t("Assertion Consumer Service (ACS / Reply URL)")} value={d.sp.acsUrl} />
        <CopyField label={t("Metadata URL")} value={d.sp.metadataUrl} />
        <CopyField label={t("Single logout URL (SLO)")} value={d.sp.sloUrl} />
        {c?.spCert && <div className="muted" style={{ fontSize: 11.5 }}>{t("Relaymail's signing and encryption certificate (in the metadata): {subject} · valid until {date}", { subject: c.spCert.subject, date: fmtDate(c.spCert.validTo) })} · SHA-256 {c.spCert.fingerprint256.slice(0, 23)}…</div>}
      </div>

      <fieldset className="admin-card" disabled={ro || busy !== null} style={{ border: 0, margin: 0 }}>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}><strong>{t("2. Connect your identity provider")}</strong>
          <label className="btn" style={{ cursor: "pointer" }}><FileUp {...I} />{busy === "import" ? t("Reading…") : t("Import metadata XML")}
            <input type="file" accept=".xml,application/xml,text/xml,application/samlmetadata+xml" hidden onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importMetadata(file); }} /></label></div>
        <label className="muted">{t("Identity provider entity ID (Issuer)")}<input className="input" value={f.idpEntityId} onChange={(e) => set("idpEntityId", e.target.value)} placeholder="http://www.okta.com/exk1abcd" /></label>
        <label className="muted">{t("Sign-in URL (SSO URL, HTTP-Redirect)")}<input className="input" value={f.idpSsoUrl} onChange={(e) => set("idpSsoUrl", e.target.value)} placeholder="https://example.okta.com/app/…/sso/saml" /></label>
        <label className="muted">{t("Signing certificate (PEM). Paste two during a certificate rollover.")}
          <textarea className="input" rows={5} style={{ fontFamily: "monospace", fontSize: 11.5 }} value={f.idpCerts} onChange={(e) => set("idpCerts", e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" /></label>
        {c?.idpCerts.map((x) => {
          const expiresSoon = new Date(x.validTo).getTime() - Date.now() < SOON_MS;
          return <div key={x.fingerprint256} className={expiresSoon ? "error" : "muted"} style={{ fontSize: 11.5 }}>{x.subject} · {t("valid until {date}", { date: fmtDate(x.validTo) })}{expiresSoon && ` · ${t("expires soon: add the new certificate before it does")}`} · SHA-256 {x.fingerprint256.slice(0, 23)}…</div>;
        })}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <label className="muted" style={{ flex: 1, minWidth: 220 }}>{t("Email attribute (empty = NameID)")}<input className="input" value={f.emailAttribute} onChange={(e) => set("emailAttribute", e.target.value)} placeholder="NameID" /></label>
          <label className="muted" style={{ flex: 1, minWidth: 220 }}>{t("Display name attribute (optional)")}<input className="input" value={f.nameAttribute} onChange={(e) => set("nameAttribute", e.target.value)} placeholder="displayName" /></label>
        </div>
        <div style={{ display: "grid", gap: 6 }}>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.createUsers} onChange={(e) => set("createUsers", e.target.checked)} />{t("Create an account and mailbox the first time someone on our domains signs in")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.enforce} disabled={!f.enabled} onChange={(e) => set("enforce", e.target.checked)} />{t("Require single sign-on: turn off password sign-in for everyone except the super admin")}</label>
          {f.enforce && <div className="muted" style={{ fontSize: 11.5, marginLeft: 24 }}>{t("Mail apps (IMAP, POP, SMTP) then need app passwords. Test a sign-in with another account before requiring it.")}</div>}
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.signRequests} onChange={(e) => set("signRequests", e.target.checked)} />{t("Sign sign-in and logout requests (upload the metadata again after changing this)")}</label>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.allowIdpInitiated} onChange={(e) => set("allowIdpInitiated", e.target.checked)} />{t("Allow sign-in from the identity provider's app dashboard (IdP-initiated)")}</label>
          {f.allowIdpInitiated && <div className="muted" style={{ fontSize: 11.5, marginLeft: 24 }}>{t("Convenient, but such sign-ins can't be tied to a request from this browser. Each assertion is still checked (signature, audience, age) and accepted only once.")}</div>}
        </div>
        <label className="muted">{t("Single logout URL (SLO, HTTP-Redirect; optional)")}<input className="input" value={f.idpSloUrl} onChange={(e) => set("idpSloUrl", e.target.value)} placeholder="https://example.okta.com/app/…/slo/saml" />
          <span style={{ fontSize: 11.5 }}>{t("When set, signing out of Relaymail also signs out of the identity provider, and logging out there ends Relaymail sessions.")}</span></label>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-primary" onClick={() => void save()}>{t("Save")}</button>
          {c && !c.enabled && <button className="btn" onClick={() => void save({ enabled: true })}>{t("Turn on")}</button>}
          {c?.enabled && <button className="btn" onClick={() => void save({ enabled: false, enforce: false })}>{t("Turn off")}</button>}
          {c && <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Remove single sign-on? People who only ever signed in with it will need a password (send reset links from Users)."), { ok: "Remove", danger: true })) void act("remove", async () => { await api("admin/sso", { method: "DELETE" }); load(); }, t("Single sign-on removed")); }}><Trash2 {...I} />{t("Remove")}</button>}
        </div>
      </fieldset>

      {c && (
        <div className="muted" style={{ fontSize: 11.5 }}>
          {c.lastLoginAt ? t("Last single sign-on {date}", { date: fmtDate(c.lastLoginAt) }) : t("Nobody has signed in with single sign-on yet")}
          {c.lastError && c.lastErrorAt && (!c.lastLoginAt || c.lastErrorAt > c.lastLoginAt) && <div className="error">{t("Last failure ({date}): {error}", { date: fmtDate(c.lastErrorAt), error: c.lastError })}</div>}
        </div>
      )}
    </div>
  );
}
