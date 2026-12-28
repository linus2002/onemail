/**
 * User preferences. One validated document per user; every field drives real
 * behaviour in the client (layout, read marking, compose) or server (threading, send delay).
 * Option sets mirror the reference product's documented settings (see FEATURE_PARITY_MATRIX.md).
 */
import { isLang } from "../../lib/languages";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { formatDate, isValidLocale, isValidTimeZone, type DateStyle, type Region } from "../../lib/time";

/** A per-folder list: folder ids, each once (a repeated id is dropped rather than counted against the limit). */
function folderIdList() {
  return z.preprocess((v) => (Array.isArray(v) ? [...new Set(v)] : v), z.array(z.string().uuid()).max(1000)).default([]);
}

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
    notify: folderIdList(),
    quiet: folderIdList(),
    /** Folders listed message by message even when conversation view is on. */
    flat: folderIdList(),
  }).default({ notify: [], quiet: [], flat: [] }),
  /** Smart views (mail/smart-views.ts) shown in the folder pane (Settings → Folders). */
  views: z.object({
    newsletters: z.boolean().default(true),
    notifications: z.boolean().default(true),
    /** Unread mail ranked without AI (mail/important.ts). */
    important: z.boolean().default(true),
  }).default({ newsletters: true, notifications: true, important: true }),
  /** Checks before a message goes (Settings → Compose): each warning can be turned off. */
  sendWarnings: z.object({
    /** The text mentions an attachment but none is attached. */
    attachment: z.boolean().default(true),
    /** A recipient is outside the organization. */
    external: z.boolean().default(true),
    emptySubject: z.boolean().default(true),
    /** Reply all to more than replyAllThreshold people. */
    replyAll: z.boolean().default(true),
    replyAllThreshold: z.number().int().min(2).max(500).default(10),
  }).default({ attachment: true, external: true, emptySubject: true, replyAll: true, replyAllThreshold: 10 }),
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

/** Preferences of several people in one query (pushes for a shared mailbox). People without a document get the defaults. */
export async function getPreferencesMany(userIds: string[]): Promise<Map<string, Preferences>> {
  const out = new Map<string, Preferences>();
  if (!userIds.length) return out;
  const rows = await getDb().select({ userId: schema.userPreferences.userId, prefs: schema.userPreferences.prefs })
    .from(schema.userPreferences).where(inArray(schema.userPreferences.userId, userIds));
  const byUser = new Map(rows.map((r) => [r.userId, r.prefs]));
  for (const id of userIds) {
    const parsed = preferencesSchema.safeParse(byUser.get(id) ?? {});
    out.set(id, parsed.success ? parsed.data : preferencesSchema.parse({}));
  }
  return out;
}

const FOLDER_LISTS = ["notify", "quiet", "flat"] as const;
type FolderList = (typeof FOLDER_LISTS)[number];
const opIds = z.array(z.string().uuid()).max(1000).optional();
const folderOpsSchema = z.object({ notify: opIds, quiet: opIds, flat: opIds } satisfies Record<FolderList, typeof opIds>);

/**
 * Per-folder changes can be sent as `folders: { add: { notify: [id] }, remove: { quiet: [id] } }`: applied to the
 * stored lists rather than replacing them, so two tabs (or a quick second click) don't undo each other's change.
 */
function applyFolderOps(current: Preferences["folders"], patch: Record<string, unknown>): Record<string, unknown> {
  const f = patch.folders;
  if (!f || typeof f !== "object" || Array.isArray(f) || (!("add" in f) && !("remove" in f))) return patch;
  const { add: rawAdd, remove: rawRemove, ...rest } = f as Record<string, unknown>;
  const add = folderOpsSchema.parse(rawAdd ?? {});
  const remove = folderOpsSchema.parse(rawRemove ?? {});
  const lists: Record<string, unknown> = { ...rest };
  for (const k of FOLDER_LISTS) {
    if (!add[k] && !remove[k]) continue;
    const base = (Array.isArray(rest[k]) ? (rest[k] as string[]) : current[k]);
    const drop = new Set(remove[k] ?? []);
    lists[k] = [...new Set([...base, ...(add[k] ?? [])])].filter((id) => !drop.has(id));
  }
  return { ...patch, folders: lists };
}

/**
 * Per-folder ids that are no longer folders of a mailbox the person uses (deleted folders, mailboxes they lost
 * access to) are dropped whenever the lists are saved, so they never fill up to the limit.
 */
async function pruneFolderLists(userId: string, folders: Preferences["folders"]): Promise<Preferences["folders"]> {
  const ids = [...new Set(FOLDER_LISTS.flatMap((k) => folders[k]))];
  if (!ids.length) return folders;
  const live = await getDb().select({ id: schema.folders.id }).from(schema.folders)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.folders.mailboxId), eq(schema.mailboxAccess.userId, userId)))
    .where(inArray(schema.folders.id, ids));
  const keep = new Set(live.map((r) => r.id));
  return { notify: folders.notify.filter((x) => keep.has(x)), quiet: folders.quiet.filter((x) => keep.has(x)), flat: folders.flat.filter((x) => keep.has(x)) };
}

/** Deep-merges a partial update, validates the whole document, persists it. */
export async function updatePreferences(userId: string, patch: unknown): Promise<Preferences> {
  const current = await getPreferences(userId);
  const body = applyFolderOps(current.folders, (patch ?? {}) as Record<string, unknown>);
  const merged = deepMerge(current as unknown as Record<string, unknown>, body);
  const next = preferencesSchema.parse(merged);
  if (body.folders !== undefined) next.folders = await pruneFolderLists(userId, next.folders);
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
