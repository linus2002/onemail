"use client";
/**
 * Admin console → Shared mailboxes → Mailbox delegation: whether people may delegate their own mailbox to colleagues
 * (Settings → Delegation), and every delegation in the organization, each of which can be revoked here.
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { useToast, LoadingMail } from "../mail/ui";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { READ_LABEL, SEND_LABEL } from "../mail/Delegation";
import { t } from "../i18n";

interface Row { mailboxId: string; address: string; ownerName: string; userId: string; name: string; email: string; active: boolean; read: keyof typeof READ_LABEL; send: keyof typeof SEND_LABEL }

export function DelegationsAdmin() {
  const toast = useToast();
  const [data, setData] = useState<{ allowUsers: boolean; delegations: Row[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ allowUsers: boolean; delegations: Row[] }>("admin/delegations").then((d) => { setError(null); setData(d); }, (e) => setError(errText(e))), []);
  useEffect(() => { void load(); }, [load]);

  const toggle = async (allowUsers: boolean) => {
    setBusy(true);
    try {
      await api("admin/delegations/settings", { method: "PUT", body: { allowUsers } });
      toast({ text: allowUsers ? t("People can delegate their mailbox again") : t("Delegations are paused") });
      void load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const revoke = async (r: Row) => {
    if (!(await askConfirm(t("{name} loses access to {address} right away.", { name: r.name, address: r.address }), { title: "Revoke access?", ok: "Revoke", danger: true }))) return;
    try { await api(`admin/delegations/${r.mailboxId}/${r.userId}`, { method: "DELETE" }); toast({ text: t("Access removed") }); void load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };

  return (
    <section style={{ marginTop: 28 }} aria-labelledby="admin-delegation-head">
      <h2 id="admin-delegation-head">{t("Mailbox delegation")}</h2>
      <div className="muted">{t("People can let colleagues open their own mailbox, organize it or send for them (Settings → Delegation). Access you give in shared mailboxes isn't affected.")}</div>
      {error ? <LoadError error={error} onRetry={() => void load()} title="Couldn't load the delegations." /> : !data ? <LoadingMail /> : (
        <>
          <label className="row" style={{ margin: "12px 0" }}>
            <input type="checkbox" checked={data.allowUsers} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
            {t("Users may delegate their mailbox")}
          </label>
          {!data.allowUsers && <div className="muted" style={{ marginBottom: 10 }}>{t("Existing delegations are paused (they open nothing) until this is turned back on.")}</div>}
          {data.delegations.length === 0 ? <div className="muted">{t("Nobody has delegated their mailbox.")}</div> : (
            <table className="table">
              <thead><tr><th>{t("Mailbox")}</th><th>{t("Delegate")}</th><th>{t("Access")}</th><th><span className="sr-only">{t("Actions")}</span></th></tr></thead>
              <tbody>{data.delegations.map((r) => (
                <tr key={`${r.mailboxId}:${r.userId}`}>
                  <td>{r.ownerName}<div className="muted" style={{ fontSize: 11.5 }}>{r.address}</div></td>
                  <td>{r.name}{!r.active && <span className="muted"> · {t("Suspended")}</span>}<div className="muted" style={{ fontSize: 11.5 }}>{r.email}</div></td>
                  <td className="muted">{t(READ_LABEL[r.read])} · {t(SEND_LABEL[r.send])}</td>
                  <td><button className="btn" aria-label={t("Revoke access for {name}", { name: r.name })} onClick={() => void revoke(r)}>{t("Revoke")}</button></td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
