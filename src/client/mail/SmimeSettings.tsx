"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { FileKey2, ShieldCheck, Trash2, Upload } from "lucide-react";
import { api } from "../api";
import { useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";

type Own = { id: string; emails: string[]; name: string; issuer: string; notBefore: string; notAfter: string; fingerprint: string; createdAt: string };
type Other = { id: string; email: string; name: string; issuer: string; notAfter: string; trusted: boolean; lastSeenAt: string };

/** Settings → S/MIME: the person's certificates (with keys) and the certificates collected from people's signed mail. */
export function SmimeSettings() {
  const toast = useToast();
  const [data, setData] = useState<{ certificates: Own[]; people: Other[] } | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const load = useCallback(() => { void api<{ certificates: Own[]; people: Other[] }>("me/smime").then(setData, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  if (!data) return <LoadingMail compact />;
  const upload = async () => {
    if (!file || busy) return;
    if (file.size > 100_000) return toast({ text: t("That file is too large for a certificate (.p12 / .pfx files are a few KB)") });
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("password", password);
      const c = await api<Own>("me/smime", { method: "POST", form });
      toast({ text: t("Certificate for {emails} imported", { emails: c.emails.join(", ") }) });
      setFile(null); setPassword(""); load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const now = new Date();
  const people = data.people.filter((p) => !filter.trim() || `${p.email} ${p.name}`.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <>
      <h2>{t("S/MIME")}</h2>
      <div className="muted">{t("Sign your mail so recipients can tell it really comes from you and wasn't changed, and encrypt it so only the recipients can read it. You need a certificate for your address from a certificate authority (or your organization's).")}</div>

      <h3>{t("Your certificates")}</h3>
      {data.certificates.length === 0 ? <div className="muted">{t("None yet. Import one below to sign and encrypt mail.")}</div> : (
        <table className="table" style={{ maxWidth: 720 }}><tbody>
          {data.certificates.map((c) => {
            const expired = new Date(c.notAfter) < now;
            return (
              <tr key={c.id}>
                <td><FileKey2 size={14} style={{ marginRight: 6 }} />{c.emails.join(", ")}<div className="muted" style={{ fontSize: 11 }}>{c.name} · {t("issued by {issuer}", { issuer: c.issuer })}</div></td>
                <td className={expired ? "error" : "muted"} style={{ fontSize: 11.5 }}>{expired ? t("Expired {date} (still decrypts older mail)", { date: fmtDate(c.notAfter, "dateLong") }) : t("Valid until {date}", { date: fmtDate(c.notAfter, "dateLong") })}</td>
                <td style={{ width: 1 }}><button className="icon-btn sm" title={t("Remove")} aria-label={t("Remove the certificate for {emails}", { emails: c.emails.join(", ") })} onClick={async () => {
                  if (await askConfirm(t("Remove this certificate and its private key? Mail encrypted to it can no longer be read in Relaymail (keep a copy of the .p12 file)."), { ok: "Remove", danger: true })) {
                    try { await api(`me/smime/${c.id}`, { method: "DELETE" }); toast({ text: t("Certificate removed") }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
                  }
                }}><Trash2 size={15} /></button></td>
              </tr>
            );
          })}
        </tbody></table>
      )}
      <div className="admin-card" style={{ maxWidth: 720, display: "grid", gap: 8 }}>
        <strong>{t("Import a certificate")}</strong>
        <div className="muted" style={{ fontSize: 12 }}>{t("A .p12 or .pfx file with the certificate and its private key, as exported from Windows, macOS Keychain, Firefox or your certificate authority. Relaymail keeps the key encrypted and uses it only to sign your mail and to open mail encrypted to you.")}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <label className="btn"><Upload size={15} />{file ? file.name : t("Choose file")}<input type="file" accept=".p12,.pfx,application/x-pkcs12" hidden onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
          <input className="input" style={{ maxWidth: 240 }} type="password" autoComplete="off" placeholder={t("The file's password")} value={password} onChange={(e) => setPassword(e.target.value)} aria-label={t("The file's password")} />
          <button className="btn btn-primary" disabled={!file || busy} onClick={() => void upload()}>{busy ? t("Importing…") : t("Import")}</button>
        </div>
      </div>

      <h3>{t("People's certificates")}</h3>
      <div className="muted" style={{ fontSize: 12 }}>{t("Collected from correctly signed mail people send to your organization, so you can send them encrypted mail. Colleagues who imported a certificate are included automatically.")}</div>
      {data.people.length > 10 && <input className="input" style={{ maxWidth: 320, margin: "6px 0" }} placeholder={t("Find")} aria-label={t("Find")} value={filter} onChange={(e) => setFilter(e.target.value)} />}
      {people.length === 0 ? <div className="muted">{t("None yet.")}</div> : (
        <table className="table" style={{ maxWidth: 720, fontSize: 12 }}><tbody>
          {people.map((p) => (
            <tr key={p.id}>
              <td>{p.email}<div className="muted" style={{ fontSize: 11 }}>{p.name}</div></td>
              <td className="muted">{t("issued by {issuer}", { issuer: p.issuer })}{p.trusted && <ShieldCheck size={13} style={{ marginLeft: 4, verticalAlign: -2 }} aria-label={t("Trusted authority")} />}</td>
              <td className="muted">{t("until {date}", { date: fmtDate(p.notAfter, "dateLong") })}</td>
            </tr>
          ))}
        </tbody></table>
      )}
    </>
  );
}
