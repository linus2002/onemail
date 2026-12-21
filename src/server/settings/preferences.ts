/**
 * User preferences. One validated document per user; every field drives real
 * behaviour in the client (layout, read marking, compose) or server (threading, send delay).
 * Option sets mirror the reference product's documented settings (see FEATURE_PARITY_MATRIX.md).
 */
import { isLang } from "../../lib/languages";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { formatDate, isValidLocale, isValidTimeZone, type DateStyle, type Region } from "../../lib/time";

export const preferencesSchema = z.object({
  appearance: z.object({
    theme: z.enum(["system", "light", "white", "vintage", "dark"]).default("system"),
    accent: z.enum(["blue", "green", "yellow", "red", "grey"]).default("blue"),
    density: z.enum(["classic", "compact", "super_compact"]).default("classic"),
    readingPane: z.enum(["vertical", "horizontal", "off"]).default("vertical"),
    showSnippet: z.boolean().default(true),
    fontSize: z.enum(["small", "medium", "large"]).default("medium"),
  }).default({ theme: "system", accent: "blue", density: "classic", readingPane: "vertical", showSnippet: true, fontSize: "medium" }),
  reading: z.object({
    markRead: z.enum(["on_open", "after_delay", "on_change", "never"]).default("on_open"),
    markReadDelaySeconds: z.number().int().min(1).max(10).default(3),
    remoteImages: z.enum(["always", "ask"]).default("ask"),
    time24h: z.boolean().default(false),
  }).default({ markRead: "on_open", markReadDelaySeconds: 3, remoteImages: "ask", time24h: false }),
  conversation: z.object({
    enabled: z.boolean().default(true),
    latestOnTop: z.boolean().default(true),
    subjectGrouping: z.boolean().default(false),
  }).default({ enabled: true, latestOnTop: true, subjectGrouping: false }),
  compose: z.object({
    editor: z.enum(["rich", "plain"]).default("rich"),
    undoSendSeconds: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(20), z.literal(30)]).default(10),
    fontFamily: z.string().max(60).default("Arial"),
    fontSize: z.string().max(10).default("10pt"),
    showCcBcc: z.boolean().default(false),
    autoAddContacts: z.boolean().default(true),
    /** In replies and forwards: signature above the quoted message, or at the very end. */
    signaturePlacement: z.enum(["above_quote", "below_quote"]).default("above_quote"),
  }).default({ editor: "rich", undoSendSeconds: 10, fontFamily: "Arial", fontSize: "10pt", showCcBcc: false, autoAddContacts: true, signaturePlacement: "above_quote" }),
  general: z.object({
    timezone: z.string().max(64).default("UTC"),
    language: z.string().max(10).default("en"),
    keyboardShortcuts: z.boolean().default(true),
    desktopNotifications: z.boolean().default(false),
    startup: z.enum(["inbox", "last"]).default("inbox"),
  }).default({ timezone: "UTC", language: "en", keyboardShortcuts: true, desktopNotifications: false, startup: "inbox" }),
  /**
   * Language & region. "auto" follows the device. timeZone drives how every
   * date is shown and how typed dates and times are read (calendar, schedule
   * send, reminders, vacation reply), plus server-written text such as
   * reminder emails. (general.timezone / general.language above are older,
   * unused fields kept so stored documents still validate.)
   */
  region: z.object({
    timeZone: z.string().max(64).refine((v) => v === "auto" || isValidTimeZone(v), "Unknown time zone").catch("auto").default("auto"),
    locale: z.string().max(35).refine((v) => v === "auto" || isValidLocale(v), "Unknown locale").catch("auto").default("auto"),
    dateOrder: z.enum(["auto", "dmy", "mdy", "ymd"]).catch("auto").default("auto"),
    weekStart: z.enum(["auto", "0", "1", "6"]).catch("auto").default("auto"),
    /** Interface language (lib/languages.ts); "auto" follows the browser. */
    language: z.string().max(10).refine((v) => v === "auto" || isLang(v)).catch("auto").default("auto"),
    /** The device's zone at the last sign-in, so the server has a sensible zone when timeZone is "auto". */
    deviceTimeZone: z.string().max(64).refine((v) => isValidTimeZone(v)).catch("UTC").default("UTC"),
  }).default({ timeZone: "auto", locale: "auto", dateOrder: "auto", weekStart: "auto", language: "auto", deviceTimeZone: "UTC" }),
  /** Push notifications (platform/web-push.ts) on the devices where they're turned on. */
  notifications: z.object({
    newMail: z.boolean().default(true),
    /** Show the sender and subject; off: just "New message". */
    preview: z.boolean().default(true),
    /** Shared mailboxes whose new mail also notifies this person (off unless chosen: team inboxes are busy). */
    sharedMailboxes: z.array(z.string().uuid()).max(100).default([]),
  }).default({ newMail: true, preview: true, sharedMailboxes: [] }),
  /**
   * Per-folder settings (Settings → Folders), by folder id, for any mailbox the person uses. An Inbox notifies
   * unless it is in `quiet`; another folder only when it is in `notify` (folderNotifies below).
   */
  folders: z.object({
    notify: z.array(z.string().uuid()).max(1000).default([]),
    quiet: z.array(z.string().uuid()).max(1000).default([]),
    /** Folders listed message by message even when conversation view is on. */
    flat: z.array(z.string().uuid()).max(1000).default([]),
  }).default({ notify: [], quiet: [], flat: [] }),
  snoozePresets: z.array(z.object({ label: z.string().trim().min(1, "Give each snooze option a name").max(40), minutes: z.number().int().min(1).max(525600) })).max(7)
    .default([
      { label: "Later today (3 hours)", minutes: 180 },
      { label: "Tomorrow", minutes: 1440 },
      { label: "In 3 days", minutes: 4320 },
      { label: "Next week", minutes: 10080 },
    ]),
});

export type Preferences = z.infer<typeof preferencesSchema>;

/** Folder kinds whose new mail can notify (Sent, Drafts, Spam, Trash … never do). */
export const NOTIFIABLE_FOLDER_KINDS = new Set(["inbox", "custom"]);

/** Whether new mail in this folder notifies the person (push, and the open tab's desktop notification). */
export function folderNotifies(prefs: Pick<Preferences, "folders">, folder: { id: string; kind: string }): boolean {
  if (!NOTIFIABLE_FOLDER_KINDS.has(folder.kind)) return false;
  return folder.kind === "inbox" ? !prefs.folders.quiet.includes(folder.id) : prefs.folders.notify.includes(folder.id);
}

export async function getPreferences(userId: string): Promise<Preferences> {
  const row = await getDb().query.userPreferences.findFirst({ where: eq(schema.userPreferences.userId, userId) });
  const parsed = preferencesSchema.safeParse(row?.prefs ?? {});
  return parsed.success ? parsed.data : preferencesSchema.parse({});
}

/** Deep-merges a partial update, validates the whole document, persists it. */
export async function updatePreferences(userId: string, patch: unknown): Promise<Preferences> {
  const current = await getPreferences(userId);
  const merged = deepMerge(current as unknown as Record<string, unknown>, (patch ?? {}) as Record<string, unknown>);
  const next = preferencesSchema.parse(merged);
  await getDb().insert(schema.userPreferences).values({ userId, prefs: next })
    .onConflictDoUpdate({ target: schema.userPreferences.userId, set: { prefs: next, updatedAt: new Date() } });
  return next;
}

function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const cur = out[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && !Array.isArray(cur)
      ? deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
}

/** The person's zone and formats for text the server writes (reminder emails, reply headers). */
export async function regionFor(userId: string | null | undefined): Promise<Region> {
  if (!userId) return { timeZone: "UTC", locale: "en-GB", hour12: false, dateOrder: "auto" };
  const p = await getPreferences(userId);
  const timeZone = p.region.timeZone === "auto" ? p.region.deviceTimeZone : p.region.timeZone;
  return { timeZone, locale: p.region.locale === "auto" ? undefined : p.region.locale, hour12: !p.reading.time24h, dateOrder: p.region.dateOrder };
}

/** Format an instant for a person, with the zone name so emails are unambiguous. */
export async function formatForUser(userId: string | null | undefined, date: Date, style: DateStyle = "full") {
  return formatDate(date, style, await regionFor(userId));
}
