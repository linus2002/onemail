"use client";
/** Reader → Share link: create a permalink to one message, copy it, see and revoke existing ones. */
import { askConfirm } from "../apps/dialogs";
import { useCallback, useEffect, useState } from "react";
import { Copy } from "lucide-react";
import { api, ApiError } from "../api";
import { fmt as fmtDate } from "../time";
import { Modal, useToast } from "./ui";
import { t } from "../i18n";

type Link = { id: string; access: "org" | "anyone"; includeAttachments: boolean; expiresAt: string | null; revokedAt: string | null; viewCount: number; lastViewedAt: string | null; createdAt: string };

export function ShareLinksDialog({ mailboxId, messageId, subject, canShare, onClose }: { mailboxId: string; messageId: string; subject: string; canShare: boolean; onClose: () => void }) {
  const toast = useToast();
  const [links, setLinks] = useState<Link[]>([]);
  const [form, setForm] = useState({ access: "org" as "org" | "anyone", expiresInDays: "7", includeAttachments: false });
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<Link[]>(`mailboxes/${mailboxId}/messages/${messageId}/shares`).then(setLinks, () => undefined), [mailboxId, messageId]);
  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const r = await api<{ url: string }>(`mailboxes/${mailboxId}/messages/${messageId}/share`, { body: { access: form.access, expiresInDays: form.expiresInDays === "never" ? null : Number(form.expiresInDays), includeAttachments: form.includeAttachments } });
      setCreated(r.url);
      await navigator.clipboard?.writeText(r.url).then(() => toast({ text: t("Link copied") }), () => undefined);
      await load();
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } finally { setBusy(false); }
  };
  const now = Date.now();
  const active = links.filter((l) => !l.revokedAt && (!l.expiresAt || new Date(l.expiresAt).getTime() > now));

  return (
    <Modal title={t("Share “{subject}”", { subject: subject || t("(no subject)") })} onClose={onClose}>
      <div style={{ display: "grid", gap: 10, minWidth: "min(460px, 80vw)" }}>
        {canShare && (
          <>
            <label className="muted">{t("Who can open it")}
              <select className="input" value={form.access} onChange={(e) => setForm({ ...form, access: e.target.value as "org" | "anyone" })}>
                <option value="org">{t("People in my organization (they sign in)")}</option>
                <option value="anyone">{t("Anyone with the link")}</option>
              </select>
            </label>
            <label className="muted">{t("Link works for")}
              <select className="input" value={form.expiresInDays} onChange={(e) => setForm({ ...form, expiresInDays: e.target.value })}>
                <option value="1">{t("1 day")}</option><option value="7">{t("{n} days", { n: 7 })}</option><option value="30">{t("{n} days", { n: 30 })}</option><option value="365">{t("1 year")}</option><option value="never">{t("Until I turn it off")}</option>
              </select>
            </label>
            <label className="row muted"><input type="checkbox" checked={form.includeAttachments} onChange={(e) => setForm({ ...form, includeAttachments: e.target.checked })} /> {t("Let them download the attachments")}</label>
            {form.access === "anyone" && <div className="banner">{t("Anyone who gets this link can read the message without signing in, including people outside your organization.")}</div>}
            <button className="btn btn-primary" disabled={busy} onClick={() => void create()}>{t("Create link")}</button>
            {created && (
              <div className="row"><input className="input" readOnly value={created} aria-label={t("Link")} onFocus={(e) => e.currentTarget.select()} />
                <button className="btn" title={t("Copy")} aria-label={t("Copy")} onClick={() => void navigator.clipboard?.writeText(created).then(() => toast({ text: t("Link copied") }))}><Copy size={16} /></button></div>
            )}
          </>
        )}
        <h3 style={{ margin: "8px 0 0", fontSize: 14 }}>{t("Links to this message")}</h3>
        {!links.length && <div className="muted">{t("None yet.")}</div>}
        {links.map((l) => {
          const dead = l.revokedAt ? t("Turned off") : l.expiresAt && new Date(l.expiresAt).getTime() <= now ? t("Expired") : null;
          return (
            <div key={l.id} className="row" style={{ justifyContent: "space-between", fontSize: 12.5, opacity: dead ? 0.6 : 1 }}>
              <span>{l.access === "anyone" ? t("Anyone with the link") : t("Organization")}{l.includeAttachments ? ` · ${t("with attachments")}` : ""}
                <span className="muted"> · {dead ?? (l.expiresAt ? t("until {date}", { date: fmtDate(l.expiresAt) }) : t("no end"))} · {t("opened {n}×", { n: l.viewCount })}</span></span>
              {!dead && canShare && <button className="btn btn-ghost btn-danger" onClick={async () => { if (!(await askConfirm(t("Turn off this link? Anyone who has it won't be able to open it any more."), { title: "Turn off link", ok: "Turn off", danger: true }))) return; try { await api(`mailboxes/${mailboxId}/shares/${l.id}`, { method: "DELETE" }); await load(); } catch (e) { toast({ text: e instanceof Error ? e.message : String(e) }); } }}>{t("Turn off")}</button>}
            </div>
          );
        })}
        {active.length > 0 && <div className="muted" style={{ fontSize: 11.5 }}>{t("The link itself is shown only once, when it’s created.")}</div>}
      </div>
    </Modal>
  );
}
