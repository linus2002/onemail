"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useState } from "react";
import { BellRing, Trash2 } from "lucide-react";
import { api } from "../api";
import { useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { currentSubscription, disablePush, enablePush, needsHomeScreen, pushSupported } from "../pwa";
import type { Preferences } from "./types";

type Device = { id: string; device: string; createdAt: string; lastSuccessAt: string | null; endpoint: string };

/** Settings → Notifications: push notifications on this device and the list of devices that get them. */
export function PushNotifications({ prefs, update, Row }: { prefs: Preferences; update: (patch: Record<string, unknown>) => Promise<void>; Row: React.ComponentType<{ label: string; children: React.ReactNode }> }) {
  const toast = useToast();
  const [data, setData] = useState<{ publicKey: string; devices: Device[]; allowed: boolean } | null>(null);
  const [mine, setMine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState<{ id: string; address: string; displayName: string }[]>([]);
  useEffect(() => { void api<{ mailboxes: { id: string; address: string; displayName: string; kind: string }[] }>("me").then((r) => setShared(r.mailboxes.filter((m) => m.kind === "shared")), () => undefined); }, []);
  const load = useCallback(async () => {
    try {
      setData(await api<{ publicKey: string; devices: Device[]; allowed: boolean }>("me/push"));
      setMine((await currentSubscription().catch(() => null))?.endpoint ?? null);
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }, [toast]);
  useEffect(() => { void load(); }, [load]);
  if (!data) return <LoadingMail compact />;
  const here = Boolean(mine && data.devices.some((d) => d.endpoint === mine));
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); toast({ text: ok }); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); await load(); }
  };
  const supported = pushSupported() && data.allowed;
  return (
    <>
      <h2>{t("Notifications")}</h2>
      <div className="muted">{t("Get notified about new mail and reminders on your phone or computer, even when Bishnoi isn't open.")}</div>
      <div className="admin-card">
        <div className="row" style={{ flexWrap: "wrap" }}>
          <BellRing size={18} strokeWidth={1.6} />
          <strong>{t("This device")}</strong>
          <span className="muted">{!data.allowed ? t("Push notifications are turned off for your organization.") : !supported ? t("This browser can't receive notifications.") : here ? t("Notifications are on.") : needsHomeScreen() ? t("Add Bishnoi to the Home Screen first (Share → Add to Home Screen), then open it from there.") : t("Notifications are off.")}</span>
          {supported && (here
            ? <><button className="btn" disabled={busy} onClick={() => void run(() => api("me/push/test", { method: "POST" }), t("Test notification sent"))}>{t("Send a test")}</button>
                <button className="btn" disabled={busy} onClick={() => void run(disablePush, t("Notifications turned off on this device"))}>{t("Turn off")}</button></>
            : <button className="btn btn-primary" disabled={busy || needsHomeScreen()} onClick={() => void run(() => enablePush(data.publicKey), t("Notifications turned on on this device"))}>{t("Turn on")}</button>)}
        </div>
      </div>
      <Row label="New mail"><label className="row"><input type="checkbox" checked={prefs.notifications.newMail} onChange={(e) => void update({ notifications: { newMail: e.target.checked } })} /> {t("Notify me about new mail in my Inbox and in the folders I turn on in Settings → Folders")}</label></Row>
      <Row label="Show in notifications"><label className="row"><input type="checkbox" checked={prefs.notifications.preview} onChange={(e) => void update({ notifications: { preview: e.target.checked } })} /> {t("The sender and subject (off: just “New message”, for lock screens others can see)")}</label></Row>
      {shared.length > 0 && <Row label="Shared mailboxes"><div style={{ display: "grid", gap: 4 }}>
        {shared.map((m) => <label key={m.id} className="row"><input type="checkbox" checked={prefs.notifications.sharedMailboxes.includes(m.id)}
          onChange={(e) => void update({ notifications: { sharedMailboxes: e.target.checked ? [...prefs.notifications.sharedMailboxes, m.id] : prefs.notifications.sharedMailboxes.filter((x) => x !== m.id) } })} /> {t("New mail to {name} ({address})", { name: m.displayName, address: m.address })}</label>)}
      </div></Row>}
      <h3>{t("Devices")}</h3>
      {data.devices.length === 0
        ? <div className="muted">{t("No devices get notifications yet.")}</div>
        : <table className="table" style={{ maxWidth: 620 }}><tbody>
          {data.devices.map((d) => (
            <tr key={d.id}>
              <td>{d.device}{d.endpoint === mine && <span className="tag-pill" style={{ marginLeft: 8 }}>{t("This device")}</span>}</td>
              <td className="muted" style={{ fontSize: 11.5 }}>{t("Added {date}", { date: fmtDate(d.createdAt, "dateLong") })}{d.lastSuccessAt ? ` · ${t("last notified {time}", { time: fmtDate(d.lastSuccessAt) })}` : ""}</td>
              <td style={{ width: 1 }}><button className="icon-btn sm" title={t("Stop notifications on this device")} aria-label={t("Stop notifications on {device}", { device: d.device })} disabled={busy}
                onClick={async () => { if (await askConfirm(t("Stop notifications on {device}?", { device: d.device }), { ok: "Remove", danger: true })) void run(() => (d.endpoint === mine ? disablePush() : api("me/push/remove", { body: { id: d.id } })), t("Device removed")); }}><Trash2 size={15} /></button></td>
            </tr>
          ))}
        </tbody></table>}
      <div className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>{t("Tip: install Bishnoi as an app (in Chrome or Edge: Install in the address bar; on iPhone: Share → Add to Home Screen) to open it in its own window.")}</div>
    </>
  );
}
