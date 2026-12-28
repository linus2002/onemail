"use client";
/**
 * Settings and apps the person's administrator manages (GET me → managed; server: mail/managed-settings.ts).
 * A locked settings area is shown read-only with a note; a hidden one isn't shown; an app that is off leaves the
 * app switcher. The server refuses changes either way, so this is about not offering what can't be done.
 */
import { Lock } from "lucide-react";
import { t } from "../i18n";

export type SettingMode = "open" | "locked" | "hidden";
export type ManagedArea = "forwarding" | "autoReply" | "filters" | "signatures" | "mailApps" | "appPasswords" | "delegation";
export type Managed = { settings: Partial<Record<ManagedArea, SettingMode>>; hiddenApps: string[] };

/** The mode of a settings area (open when nothing says otherwise). */
export const modeOf = (m: Managed | null | undefined, area: ManagedArea): SettingMode => m?.settings?.[area] ?? "open";

/** Whether an app of the switcher (MailApp's keys: "todo" is the server's "tasks") is turned off. */
export function appOff(m: Managed | null | undefined, app: string): boolean {
  const key = app === "todo" ? "tasks" : app;
  return Boolean(m?.hiddenApps?.includes(key));
}

/** "Managed by your administrator", above a locked settings area. */
export function ManagedNote({ hidden = false }: { hidden?: boolean }) {
  return (
    <div className="banner" role="note" style={{ marginBottom: 12, display: "flex", gap: 8, alignItems: "flex-start" }}>
      <Lock size={16} strokeWidth={1.7} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
      <div><strong>{t("Managed by your administrator")}</strong>
        <div className="muted" style={{ fontSize: 12 }}>{hidden ? t("Your administrator has turned this setting off for your account.") : t("You can see this setting, but only your administrator can change it.")}</div></div>
    </div>
  );
}

/** A locked area: its controls are shown but can't be used (a disabled fieldset disables everything inside). */
export function LockedArea({ locked, children }: { locked: boolean; children: React.ReactNode }) {
  if (!locked) return <>{children}</>;
  return (
    <>
      <ManagedNote />
      <fieldset disabled aria-disabled="true" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>{children}</fieldset>
    </>
  );
}
