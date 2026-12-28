"use client";
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import type { MenuItem } from "./ui";
import type { MessageDetail, Preferences } from "./types";

/** Whether a smart view is shown in the folder pane (on unless turned off in Settings → Folders). */
export const smartViewOn = (prefs: Pick<Preferences, "views">, kind: string) =>
  kind === "newsletters" ? prefs.views?.newsletters !== false : kind === "notifications" ? prefs.views?.notifications !== false
    : kind === "important" ? prefs.views?.important !== false : true;

/**
 * The reader's "Not a newsletter" / "Not a notification": the message (and the sender's other categorized mail)
 * becomes ordinary mail, and later mail from the sender isn't sorted into either view.
 */
export function notCategoryItems(mailboxId: string, m: MessageDetail, toast: (x: { text: string; kind?: "info" | "error" }) => void, onCleared: (id: string) => void): MenuItem[] {
  if (!m.category || m.direction !== "inbound") return [];
  const run = async () => {
    try {
      await api(`mailboxes/${mailboxId}/messages/${m.id}/not-category`, { method: "POST" });
      onCleared(m.id);
      toast({ text: m.fromAddress
        ? t("Mail from {address} won't be sorted into Newsletters or Notifications", { address: m.fromAddress })
        : t("Done") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return [{ label: t(m.category === "newsletter" ? "Not a newsletter" : "Not a notification"), onClick: () => void run() }];
}

type Excluded = { address: string; category: string; createdAt: string };

/** Settings → Folders: which smart views the folder pane shows, and the senders kept out of them. */
export function SmartViewSettings({ mailboxId, prefs, update, canWrite }: { mailboxId: string; prefs: Preferences; update: (patch: Record<string, unknown>) => Promise<void>; canWrite: boolean }) {
  const [senders, setSenders] = useState<Excluded[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<Excluded[]>(`mailboxes/${mailboxId}/smart-view-senders`).then((r) => { if (live) setSenders(r); }, (e: unknown) => { if (live) setError(errText(e)); });
    return () => { live = false; };
  }, [mailboxId]);
  const forget = async (address: string) => {
    try {
      await api(`mailboxes/${mailboxId}/smart-view-senders?address=${encodeURIComponent(address)}`, { method: "DELETE" });
      setSenders((s) => s && s.filter((x) => x.address !== address));
    } catch (e) { setError(errText(e)); }
  };
  const views = { newsletters: true, notifications: true, important: true, ...prefs.views };
  return (
    <section className="smart-view-settings">
      <h3>{t("Smart views")}</h3>
      <p className="muted" style={{ marginTop: 0 }}>{t("Newsletters and Notifications collect bulk mail and automatic messages as they arrive. The mail stays in its folder; these views only gather it.")}</p>
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={views.newsletters} onChange={(e) => void update({ views: { newsletters: e.target.checked } })} />
        {t("Show Newsletters in the folder pane")}
      </label>
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={views.notifications} onChange={(e) => void update({ views: { notifications: e.target.checked } })} />
        {t("Show Notifications in the folder pane")}
      </label>
      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={views.important !== false} onChange={(e) => void update({ views: { important: e.target.checked } })} />
        {t("Show Important mail in the folder pane")}
      </label>
      <p className="muted" style={{ margin: "0 0 0 26px", fontSize: 12.5 }}>{t("Important mail ranks your unread mail by who it's from (people you write to, favourite contacts, colleagues) and whether it was sent to you directly. It works without AI.")}</p>
      <h4>{t("Senders kept out of these views")}</h4>
      <p className="muted" style={{ marginTop: 0 }}>{t("Mail from these senders isn't sorted into either view. Removing a sender sorts their new mail again; mail already received stays as it is.")}</p>
      {error && <p className="muted" role="alert">{error}</p>}
      {senders === null && !error ? <p className="muted">{t("Loading…")}</p>
        : senders && senders.length === 0 ? <p className="muted">{t("None yet. Use “Not a newsletter” or “Not a notification” in a message's More menu.")}</p>
        : senders && (
          <ul className="smart-view-senders">
            {senders.map((s) => (
              <li key={s.address}>
                <span className="addr">{s.address}</span>
                <span className="muted">{t(s.category === "notification" ? "Both views (taken out of Notifications)" : "Both views (taken out of Newsletters)")}</span>
                {canWrite && <button type="button" className="icon-btn sm" title={t("Sort mail from {address} again", { address: s.address })} aria-label={t("Sort mail from {address} again", { address: s.address })} onClick={() => void forget(s.address)}><X size={14} /></button>}
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
