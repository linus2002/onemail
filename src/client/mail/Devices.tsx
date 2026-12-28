"use client";
import { useCallback, useEffect, useState } from "react";
import { Ban, Smartphone, Trash2, TriangleAlert } from "lucide-react";
import { t } from "../i18n";
import { api } from "../api";
import { useToast } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { withPassword } from "./with-password";

type Device = { deviceId: string; deviceType: string; model: string | null; userAgent: string | null; status: "allowed" | "blocked" | "wipe_pending" | "wiped"; lastSeenAt: string; createdAt: string; wipeRequestedAt: string | null; wipedAt: string | null;
  signedInWith?: "app_password" | "password" | null; appPasswordName?: string | null };

/**
 * Phones and apps syncing with Exchange ActiveSync, with Remove, Block and Wipe. `base` is "me/devices" (Settings →
 * Mail apps; wiping asks for the password) or "admin/users/<id>/devices" (admin console).
 */
export function DevicesList({ base, admin = false }: { base: string; admin?: boolean }) {
  const toast = useToast();
  const [list, setList] = useState<Device[] | null>(null);
  const load = useCallback(() => { void api<Device[]>(base).then(setList, (e) => toast({ text: errText(e), kind: "error" })); }, [base, toast]);
  useEffect(load, [load]);
  if (!list) return null;
  if (!list.length) return <div className="muted" style={{ fontSize: 12.5 }}>{t("No phones or tablets have synced with Exchange ActiveSync yet.")}</div>;

  const act = async (d: Device, action: "remove" | "block" | "wipe") => {
    const name = d.model || d.deviceType || d.deviceId;
    const question = action === "remove" ? t("Remove {name}? It stops syncing; if it connects again it starts over as a new device.", { name })
      : action === "block" ? t("Block {name}? It can't sync until it is removed from this list.", { name })
        : t("Wipe {name}? The next time it connects, it is told to erase all its data and return to factory settings. This can't be undone.", { name });
    // The device id is the device's own choice, so blocking it alone doesn't stop the password it uses.
    const credential = action === "remove" ? ""
      : d.signedInWith === "app_password" && d.appPasswordName ? ` ${action === "block" ? t("Its app password \"{app}\" is revoked too; other apps using it stop working.", { app: d.appPasswordName }) : t("Its app password \"{app}\" is revoked once the wipe is done.", { app: d.appPasswordName })}`
        : d.signedInWith === "password" ? ` ${t("It signs in with the account password: change the password too, or it can sign in again as a new device.")}` : "";
    if (!(await askConfirm(question + credential, { ok: action === "remove" ? "Remove" : action === "block" ? "Block" : "Wipe", danger: action !== "remove" }))) return;
    const url = `${base}/${encodeURIComponent(d.deviceId)}`;
    const send = (password?: string) => api(url, { method: "POST", body: password === undefined ? { action } : { action, password } });
    const done = await (admin || action !== "wipe" ? send() : withPassword(send)).then((r) => r !== null, (e) => { toast({ text: errText(e), kind: "error" }); return false; });
    if (!done) return;
    toast({ text: action === "remove" ? t("Device removed") : action === "block" ? t("Device blocked") : t("The device will be wiped when it next connects") });
    if (action !== "remove" && d.signedInWith === "password") toast({ text: t("Change the account password too: the device signed in with it."), ttl: 10_000 });
    load();
  };
  const state = (d: Device) => d.status === "blocked" ? t("Blocked")
    : d.status === "wipe_pending" ? t("Wipe requested {date}", { date: fmtDate(d.wipeRequestedAt ?? d.lastSeenAt) })
      : d.status === "wiped" ? t("Wiped {date}", { date: fmtDate(d.wipedAt ?? d.lastSeenAt) }) : t("last synced {date}", { date: fmtDate(d.lastSeenAt) });

  return (
    <table className="table" style={{ maxWidth: 620 }}><tbody>
      {list.map((d) => (
        <tr key={d.deviceId}>
          <td><Smartphone size={14} style={{ marginRight: 6 }} />{d.model || d.deviceType || d.deviceId}<div className="muted" style={{ fontSize: 11.5 }}>{d.deviceType}{d.deviceType && " · "}{t("since {date}", { date: fmtDate(d.createdAt, "dateLong") })}</div></td>
          <td className={d.status === "allowed" ? "muted" : "error"} style={{ fontSize: 11.5 }}>{state(d)}
            {d.status !== "allowed" && d.signedInWith === "password" && <div>{t("Signed in with the account password: change it so the device can't sign in again.")}</div>}</td>
          <td style={{ width: 1, whiteSpace: "nowrap" }}>
            {d.status === "allowed" && <button className="icon-btn sm" title={t("Block")} aria-label={t("Block")} onClick={() => void act(d, "block")}><Ban size={15} /></button>}
            {(d.status === "allowed" || d.status === "blocked") && <button className="icon-btn sm" title={t("Wipe")} aria-label={t("Wipe")} onClick={() => void act(d, "wipe")}><TriangleAlert size={15} /></button>}
            <button className="icon-btn sm" title={t("Remove")} aria-label={t("Remove")} onClick={() => void act(d, "remove")}><Trash2 size={15} /></button>
          </td>
        </tr>
      ))}
    </tbody></table>
  );
}
