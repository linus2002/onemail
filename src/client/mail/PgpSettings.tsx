"use client";
import { useCallback, useEffect, useState } from "react";
import { Download, KeyRound, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { askConfirm, errText } from "../apps/dialogs";
import { fmt as fmtDate } from "../time";
import { t } from "../i18n";

type Key = { id: string; fingerprint: string; emails: string[]; createdAt: string; expiresAt: string | null };
/** personal: imported by this person and used by them alone; otherwise shared with the whole organization. */
type Person = { id: string; email: string; fingerprint: string; source: "autocrypt" | "import" | "wkd"; lastSeenAt: string; personal: boolean; canRemove: boolean };
const I = { size: 16, strokeWidth: 1.6 } as const;
const fp = (f: string) => f.replace(/(.{4})/g, "$1 ").trim();

/** Settings → OpenPGP: your keys, and the keys of people you write to. */
export function PgpSettings({ address }: { address: string }) {
  const toast = useToast();
  const [d, setD] = useState<{ keys: Key[]; people: Person[]; admin?: boolean } | null>(null);
  const [importing, setImporting] = useState<"private" | "public" | null>(null);
  const [armored, setArmored] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api<NonNullable<typeof d>>("me/pgp").then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  if (!d) return <LoadingMail compact />;

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast({ text: ok }); load(); return true; } catch (e) { toast({ text: errText(e), kind: "error" }); return false; } finally { setBusy(false); }
  };
  const lower = address.toLowerCase();
  // A usable key for this address already: creating another needs an explicit "replace".
  const hasKey = d.keys.some((k) => k.emails.includes(lower) && (!k.expiresAt || Date.parse(k.expiresAt) > Date.now()));

  return (
    <>
      <h2>{t("OpenPGP")}</h2>
      <div className="muted">{t("Sign and encrypt mail with OpenPGP, which works with Thunderbird, Proton Mail, GnuPG and other PGP apps. Your key is kept encrypted on the server. People who write to you with Autocrypt, and domains that publish keys, are found automatically.")}</div>

      <h3>{t("Your keys")}</h3>
      {d.keys.length === 0 && <div className="muted">{t("You have no key yet.")}</div>}
      {d.keys.map((k) => (
        <div key={k.id} className="row" style={{ justifyContent: "space-between" }}>
          <div><KeyRound {...I} /> {k.emails.join(", ")}<div className="muted" style={{ fontSize: 11.5, fontFamily: "monospace" }}>{fp(k.fingerprint)}</div>
            <div className="muted" style={{ fontSize: 11.5 }}>{t("Created {date}", { date: fmtDate(k.createdAt, "dateLong") })}{k.expiresAt ? ` · ${t("Expires {date}", { date: fmtDate(k.expiresAt, "dateLong") })}` : ""}</div></div>
          <div className="row" style={{ gap: 4 }}>
            <a className="btn" href={`/api/me/pgp/${k.id}/public`} download><Download {...I} />{t("Public key")}</a>
            <button className="icon-btn sm" title={t("Delete")} onClick={async () => {
              if (await askConfirm(t("Delete this key? Mail encrypted to it can't be opened here any more."), { ok: t("Delete"), danger: true })) await run(() => api(`me/pgp/${k.id}`, { method: "DELETE" }), t("Deleted"));
            }}><Trash2 size={15} /></button>
          </div>
        </div>
      ))}
      <div className="row">
        {hasKey
          ? <button className="btn" disabled={busy} onClick={async () => {
            if (await askConfirm(t("Replace your key for {address} with a new one? People will need your new public key; mail encrypted to the old key can still be opened here.", { address }), { ok: "Create a new key", danger: true })) {
              await run(() => api("me/pgp/generate", { body: { emails: [address], replace: true } }), t("Key created"));
            }
          }}>{t("Replace with a new key")}</button>
          : <button className="btn btn-primary" disabled={busy} onClick={() => void run(() => api("me/pgp/generate", { body: { emails: [address] } }), t("Key created"))}>{t("Create a key for {address}", { address })}</button>}
        <button className="btn" onClick={() => { setImporting("private"); setArmored(""); setPassphrase(""); }}>{t("Import my key")}</button>
      </div>

      <h3>{t("Other people's keys")}</h3>
      <div className="muted" style={{ fontSize: 12 }}>{t("Used to encrypt mail to them and to check their signatures.")}</div>
      <div className="muted" style={{ fontSize: 12 }}>{d.admin
        ? t("Keys you add here are shared with everyone in your organization, because you're an administrator. Keys found automatically are shared too.")
        : t("Keys you add here are yours alone: nobody else in your organization uses them. Keys found automatically, and keys your administrators add, are shared with the organization.")}</div>
      {d.people.length > 0 && (
        <table className="table"><tbody>{d.people.map((p) => (
          <tr key={p.id}><td>{p.email}</td><td className="muted" style={{ fontSize: 11.5, fontFamily: "monospace" }}>{fp(p.fingerprint).slice(-19)}</td>
            <td className="muted" style={{ fontSize: 11.5 }}>{t(p.source === "autocrypt" ? "From their mail (Autocrypt)" : p.source === "wkd" ? "From their domain (WKD)" : p.personal ? "Imported by you (only you)" : "Imported by an administrator")}
              {" · "}{p.personal ? t("Personal") : t("Shared with the organization")}</td>
            <td>{p.canRemove && <button className="icon-btn sm" title={t("Remove")} disabled={busy} onClick={async () => {
              const q = p.personal ? t("Remove this key for {email}? You won't use it any more.", { email: p.email }) : t("Remove this key for {email} for everyone in the organization?", { email: p.email });
              if (await askConfirm(q, { ok: t("Remove"), danger: true })) await run(() => api(`me/pgp/people/${p.id}`, { method: "DELETE" }), t("Removed"));
            }}><Trash2 size={15} /></button>}</td></tr>
        ))}</tbody></table>
      )}
      <div className="row"><button className="btn" onClick={() => { setImporting("public"); setArmored(""); }}>{t("Add someone's public key")}</button></div>

      {importing && (
        <Modal title={importing === "private" ? t("Import my key") : t("Add someone's public key")} onClose={() => setImporting(null)}>
          <label className="muted">{importing === "private" ? t("Your private key (begins with -----BEGIN PGP PRIVATE KEY BLOCK-----)") : t("Their public key (begins with -----BEGIN PGP PUBLIC KEY BLOCK-----)")}
            <textarea className="input" rows={8} style={{ fontFamily: "monospace", fontSize: 11 }} value={armored} onChange={(e) => setArmored(e.target.value)} />
          </label>
          {importing === "private" && <label className="muted">{t("Its passphrase")}<input className="input" type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} /></label>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn" onClick={() => setImporting(null)}>{t("Cancel")}</button>
            <button className="btn btn-primary" disabled={busy || !armored.trim()} onClick={async () => {
              const ok = await run(() => api(importing === "private" ? "me/pgp/import" : "me/pgp/people", { body: importing === "private" ? { armored, passphrase } : { armored } }), t("Imported"));
              if (ok) setImporting(null);
            }}>{t("Import")}</button>
          </div>
        </Modal>
      )}
    </>
  );
}
