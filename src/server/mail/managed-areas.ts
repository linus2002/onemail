/**
 * What a mail policy (policy.ts) can manage for the people it covers, kept free of other imports so the policy
 * schema can use it: the personal settings areas an administrator can lock or hide, and the apps they can turn off.
 * Enforcement: managed-settings.ts.
 */
import { z } from "zod";

/**
 * open: people change it themselves; locked: shown read-only ("Managed by your administrator"); hidden: not shown.
 * Locked and hidden both refuse changes on the server.
 */
export const SETTING_MODES = ["open", "locked", "hidden"] as const;
export type SettingMode = (typeof SETTING_MODES)[number];
export const settingModeSchema = z.enum(SETTING_MODES).default("open");

/**
 * forwarding: Settings → Forwarding; autoReply: the vacation reply; filters: Settings → Filters (and ManageSieve);
 * signatures: personal signatures; mailApps: turning IMAP / POP / ActiveSync access on or off; appPasswords: creating
 * app passwords; delegation: giving other people access to one's mailbox (checked by the delegation feature).
 */
export const SETTING_AREAS = ["forwarding", "autoReply", "filters", "signatures", "mailApps", "appPasswords", "delegation"] as const;
export type SettingArea = (typeof SETTING_AREAS)[number];

/** Apps an administrator can turn off. Mail itself always stays. */
export const MANAGED_APPS = ["chat", "streams", "calendar", "contacts", "tasks", "notes", "bookmarks"] as const;
export type ManagedApp = (typeof MANAGED_APPS)[number];

export type Managed = { settings: Record<SettingArea, SettingMode>; hiddenApps: ManagedApp[] };
export const OPEN_MANAGED: Managed = { settings: Object.fromEntries(SETTING_AREAS.map((a) => [a, "open"])) as Record<SettingArea, SettingMode>, hiddenApps: [] };
