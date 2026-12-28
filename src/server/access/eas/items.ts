/**
 * ActiveSync collections and items: the folder list (mail folders, the person's own calendars, their
 * contacts), each collection's items with a version (to tell what changed), and items as ActiveSync
 * ApplicationData, both ways.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../../db";
import { formatRRule, occurrenceZone, parseRRule, sameClock, sameRecurrence, untilInstant, type RRule } from "../../apps/recurrence";
import { fromWall, isValidTimeZone, wallOf } from "../../../lib/time";
import { el, opt, child, kids, textOf, type WNode } from "./wbxml";
import { decodeTimeZone, encodeTimeZone, zoneFromDevice } from "./timezone";

const M = schema.messages, F = schema.folders;
/** appPasswordId: the app password that signed in (null: the account password), as authenticateClient gives it. */
export type EasUser = { userId: string; email: string; displayName: string; mailboxId: string; orgId: string; appPasswordId?: string | null };

// ================================================================ folders

export type EasFolder = { serverId: string; parentId: string; displayName: string; type: number; kind: "mail" | "calendar" | "contacts"; id: string | null };
export const CONTACTS_ID = "contacts";
const CAL_PREFIX = "c-";
const MAIL_TYPE: Record<string, number> = { inbox: 2, drafts: 3, trash: 4, sent: 5 };
const SYSTEM_NAME: Record<string, string> = { inbox: "Inbox", drafts: "Drafts", trash: "Deleted Items", sent: "Sent Items", spam: "Junk Email", archive: "Archive" };

export async function folderList(u: EasUser): Promise<EasFolder[]> {
  const rows = await getDb().select().from(F).where(and(eq(F.mailboxId, u.mailboxId), notInArray(F.kind, ["outbox", "snoozed", "templates"]))).orderBy(asc(F.position), asc(F.name));
  const ids = new Set(rows.map((r) => r.id));
  const mail: EasFolder[] = rows.map((f) => ({
    serverId: f.id, parentId: f.parentId && ids.has(f.parentId) ? f.parentId : "0", displayName: f.kind === "custom" ? f.name : SYSTEM_NAME[f.kind] ?? f.name,
    type: MAIL_TYPE[f.kind] ?? 12, kind: "mail", id: f.id,
  }));
  // Phones expect a calendar: the same default one the web app and CalDAV make.
  const { ensureDefaultCalendar } = await import("../../apps/routes");
  const cals = [...await ensureDefaultCalendar(u.userId)].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  const calendar: EasFolder[] = cals.map((c, i) => ({ serverId: `${CAL_PREFIX}${c.id}`, parentId: "0", displayName: i === 0 && c.isDefault ? "Calendar" : c.name, type: i === 0 && c.isDefault ? 8 : 13, kind: "calendar", id: c.id }));
  return [...mail, ...calendar, { serverId: CONTACTS_ID, parentId: "0", displayName: "Contacts", type: 9, kind: "contacts", id: null }];
}
export const folderVersion = (f: EasFolder) => createHash("sha1").update(`${f.displayName}\0${f.parentId}\0${f.type}`).digest("hex").slice(0, 16);

// ================================================================ items and versions

/** FilterType (0 all, 1 a day … 5 a month, 6 three months, 7 six months) as the oldest date to include. */
export function filterSince(filterType: number, now = Date.now()): Date | null {
  const days = [0, 1, 3, 7, 14, 31, 92, 183][filterType] ?? 0;
  return days ? new Date(now - days * 86_400_000) : null;
}

export const MAX_ITEMS = 20_000;

/**
 * The collection's items as SQL rows (item_id text, version text, ord bigint), newest first for mail (ord is the
 * order to send Adds in). Sync state is compared against this in the database (server.ts), so a round never
 * loads a whole collection into memory.
 */
export function currentItemsSql(u: EasUser, f: EasFolder, filterType: number): SQL {
  const since = filterSince(filterType)?.toISOString() ?? null;
  if (f.kind === "mail") {
    return sql`select id::text as item_id, imap_modseq::text as version, row_number() over (order by received_at desc, id) as ord
      from messages where folder_id = ${f.id} and mailbox_id = ${u.mailboxId} ${since ? sql`and received_at >= ${since}::timestamptz` : sql``}
      order by received_at desc, id limit ${MAX_ITEMS}`;
  }
  if (f.kind === "contacts") {
    return sql`select id::text as item_id, (extract(epoch from updated_at) * 1000000)::bigint::text as version, row_number() over (order by display_name, id) as ord
      from contacts where owner_user_id = ${u.userId} and deleted_at is null order by display_name, id limit ${MAX_ITEMS}`;
  }
  return sql`select id::text as item_id, (extract(epoch from updated_at) * 1000000)::bigint::text || '.' || sequence as version, row_number() over (order by starts_at desc, id) as ord
    from events where calendar_id = ${f.id} ${since ? sql`and (ends_at >= ${since}::timestamptz or rrule is not null)` : sql``}
    order by starts_at desc, id limit ${MAX_ITEMS}`;
}

// ================================================================ formats

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
/** 2024-01-02T10:00:00.000Z (Email:DateReceived). */
export const isoMs = (d: Date) => d.toISOString();
/** 20240102T100000Z (Calendar times). */
export const compact = (d: Date) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
export function parseEasDate(s: string | undefined): Date | null {
  if (!s) return null;
  const m = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})(?:\.\d+)?Z$/.exec(s.trim());
  const d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
const fmtAddr = (a: { address: string; name?: string | null }) => (a.name ? `"${a.name.replace(/"/g, "")}" <${a.address}>` : a.address);

export type BodyPref = { type: number; truncation: number | null };
export type ItemOptions = { bodyPrefs: BodyPref[]; mimeSupport: number };

function bodyNode(text: string, type: number, truncation: number | null, nativeType?: number) {
  const bytes = Buffer.from(text, "utf8");
  const cut = truncation != null && truncation >= 0 && bytes.length > truncation;
  const data = cut ? bytes.subarray(0, truncation!).toString("utf8").replace(/�$/, "") : text;
  return [
    el("AirSyncBase:Body", [el("AirSyncBase:Type", type), el("AirSyncBase:EstimatedDataSize", bytes.length), cut && el("AirSyncBase:Truncated", 1), !cut || data ? el("AirSyncBase:Data", data) : null]),
    nativeType ? el("AirSyncBase:NativeBodyType", nativeType) : null,
  ];
}

// ---------------------------------------------------------------- mail

type MessageRow = typeof M.$inferSelect;
export async function mailData(u: EasUser, m: MessageRow, o: ItemOptions): Promise<WNode[]> {
  const atts = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, m.id));
  const prefs = o.bodyPrefs.length ? o.bodyPrefs : [{ type: 1, truncation: null }];
  const wantsMime = o.mimeSupport === 2 && prefs.some((p) => p.type === 4);
  const html = prefs.find((p) => p.type === 2);
  const native = m.htmlBody ? 2 : 1;
  let body: (WNode | null)[];
  if (wantsMime) {
    const { rawOf } = await import("../imap-store");
    body = bodyNode((await rawOf(m)).toString("utf8"), 4, prefs.find((p) => p.type === 4)!.truncation, native);
  } else if (html && m.htmlBody) body = bodyNode(m.htmlBody, 2, html.truncation, native);
  else {
    const p = prefs.find((x) => x.type === 1) ?? prefs[0]!;
    body = bodyNode(m.textBody ?? "", 1, p.truncation, native);
  }
  const files = atts.filter((a) => !a.isInline || !a.contentId);
  const inline = atts.filter((a) => a.isInline && a.contentId);
  return [
    opt("Email:To", m.toList.map(fmtAddr).join(", ")),
    opt("Email:Cc", m.ccList.map(fmtAddr).join(", ")),
    opt("Email:From", m.fromAddress ? fmtAddr({ address: m.fromAddress, name: m.fromName }) : null),
    el("Email:Subject", m.subject),
    opt("Email:ReplyTo", m.replyTo.map(fmtAddr).join(", ")),
    el("Email:DateReceived", isoMs(m.receivedAt)),
    opt("Email:DisplayTo", m.toList.map((a) => a.name || a.address).join("; ")),
    el("Email:ThreadTopic", m.subject.replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/i, "")),
    el("Email:Importance", m.priority === "high" ? 2 : m.priority === "low" ? 0 : 1),
    el("Email:Read", m.isRead ? 1 : 0),
    files.length || inline.length ? el("AirSyncBase:Attachments", [...files, ...inline].map((a) => el("AirSyncBase:Attachment", [
      el("AirSyncBase:DisplayName", a.filename), el("AirSyncBase:FileReference", a.id), el("AirSyncBase:Method", 1), el("AirSyncBase:EstimatedDataSize", a.sizeBytes),
      opt("AirSyncBase:ContentId", a.contentId), a.isInline ? el("AirSyncBase:IsInline", 1) : null,
    ]))) : null,
    ...body.slice(0, 1),
    el("Email:MessageClass", "IPM.Note"),
    el("Email:InternetCPID", 65001),
    el("Email:Flag", m.flag !== "none" ? [el("Email:FlagStatus", 2), el("Email:FlagType", "Flag for follow up")] : []),
    el("Email:ContentClass", "urn:content-classes:message"),
    ...body.slice(1),
  ].filter((n): n is WNode => Boolean(n));
}

/** Read and flag changes a device sends for a message. */
export function mailChange(data: WNode | undefined) {
  const read = textOf(data, "Email:Read");
  const flag = child(data, "Email:Flag");
  const status = flag ? textOf(flag, "Email:FlagStatus") : undefined;
  return { read: read === undefined ? undefined : read === "1", flagged: flag === undefined ? undefined : status === "1" || status === "2" };
}

// ---------------------------------------------------------------- contacts

type ContactRow = typeof schema.contacts.$inferSelect;
const PHONE_TAGS = ["Contacts:MobilePhoneNumber", "Contacts:BusinessPhoneNumber", "Contacts:HomePhoneNumber", "Contacts:Business2PhoneNumber", "Contacts:Home2PhoneNumber", "Contacts:CarPhoneNumber"];

export function contactData(c: ContactRow, o: ItemOptions): WNode[] {
  const pref = o.bodyPrefs[0];
  return [
    c.notes ? bodyNode(c.notes, 1, pref?.truncation ?? null)[0] : null,
    c.birthday && /^\d{4}-\d{2}-\d{2}$/.test(c.birthday) ? el("Contacts:Birthday", `${c.birthday}T00:00:00.000Z`) : null,
    opt("Contacts:BusinessAddressStreet", c.address),
    c.groups.length ? el("Contacts:Categories", c.groups.map((g) => el("Contacts:Category", g))) : null,
    opt("Contacts:CompanyName", c.company),
    ...c.emails.slice(0, 3).map((e, i) => el(`Contacts:Email${i + 1}Address`, e)),
    el("Contacts:FileAs", c.displayName),
    opt("Contacts:FirstName", c.firstName),
    opt("Contacts:JobTitle", c.jobTitle),
    opt("Contacts:LastName", c.lastName),
    ...c.phones.slice(0, PHONE_TAGS.length).map((p, i) => el(PHONE_TAGS[i]!, p)),
  ].filter((n): n is WNode => Boolean(n));
}

const bareEmail = (s: string) => (/<([^<>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase();

/** A contact from a device. Fields it didn't send are left as they are on change (undefined here). */
export function contactFromData(d: WNode | undefined) {
  const first = textOf(d, "Contacts:FirstName") ?? "", last = textOf(d, "Contacts:LastName") ?? "";
  const company = textOf(d, "Contacts:CompanyName");
  const emails = ["Contacts:Email1Address", "Contacts:Email2Address", "Contacts:Email3Address"].map((t) => textOf(d, t)).filter((x): x is string => Boolean(x)).map(bareEmail);
  const display = textOf(d, "Contacts:FileAs") || [first, last].filter(Boolean).join(" ") || company || emails[0] || "Contact";
  const bday = parseEasDate(textOf(d, "Contacts:Birthday"));
  // Devices send a birthday as local midnight in UTC: the nearest date is the right one.
  const birthday = bday ? new Date(bday.getTime() + 12 * 3600_000).toISOString().slice(0, 10) : null;
  const body = child(d, "AirSyncBase:Body");
  return {
    firstName: first.slice(0, 200), lastName: last.slice(0, 200), displayName: display.slice(0, 200), emails: emails.slice(0, 20),
    phones: PHONE_TAGS.map((t) => textOf(d, t)).filter((x): x is string => Boolean(x)).map((p) => p.slice(0, 50)),
    company: company?.slice(0, 200) ?? null, jobTitle: textOf(d, "Contacts:JobTitle")?.slice(0, 200) ?? null,
    address: (textOf(d, "Contacts:BusinessAddressStreet") ?? textOf(d, "Contacts:HomeAddressStreet") ?? null)?.slice(0, 500) ?? null,
    birthday, notes: body ? (textOf(body, "AirSyncBase:Data") ?? "").slice(0, 20_000) || null : null,
    groups: kids(child(d, "Contacts:Categories"), "Contacts:Category").map((c) => (c.text ?? "").slice(0, 50)).filter(Boolean).slice(0, 20),
  };
}

const EMAIL_TAGS = ["Contacts:Email1Address", "Contacts:Email2Address", "Contacts:Email3Address"];
const nl = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * A device's Change to an existing contact, merged into it. A phone holds only part of a contact (three email
 * addresses, six phone numbers, the notes cut to the truncation size it asked for), so:
 *  - only fields the device sent are changed (one it left out keeps its value);
 *  - extra addresses and numbers it can't hold are kept after the ones it sent;
 *  - notes it sends back that are just the start of the saved notes (the truncated copy it got) keep the full notes.
 */
export function contactChangeFromData(d: WNode | undefined, existing: ContactRow) {
  const v = contactFromData(d);
  const has = (tag: string) => child(d, tag) !== undefined;
  const out: Partial<ReturnType<typeof contactFromData>> = {};
  if (has("Contacts:FirstName")) out.firstName = v.firstName;
  if (has("Contacts:LastName")) out.lastName = v.lastName;
  if (has("Contacts:FileAs") || has("Contacts:FirstName") || has("Contacts:LastName") || has("Contacts:CompanyName")) {
    out.displayName = textOf(d, "Contacts:FileAs") || [out.firstName ?? existing.firstName, out.lastName ?? existing.lastName].filter(Boolean).join(" ") || (has("Contacts:CompanyName") ? v.company : existing.company) || existing.displayName;
    out.displayName = out.displayName.slice(0, 200);
  }
  if (has("Contacts:CompanyName")) out.company = v.company;
  if (has("Contacts:JobTitle")) out.jobTitle = v.jobTitle;
  if (has("Contacts:BusinessAddressStreet") || has("Contacts:HomeAddressStreet")) out.address = v.address;
  if (has("Contacts:Birthday")) out.birthday = v.birthday;
  if (has("Contacts:Categories")) out.groups = v.groups;
  if (EMAIL_TAGS.some(has)) out.emails = [...v.emails, ...existing.emails.slice(EMAIL_TAGS.length).filter((e) => !v.emails.includes(e))].slice(0, 20);
  if (PHONE_TAGS.some(has)) out.phones = [...v.phones, ...existing.phones.slice(PHONE_TAGS.length)];
  const body = child(d, "AirSyncBase:Body");
  const sent = body ? textOf(body, "AirSyncBase:Data") : undefined;
  if (sent !== undefined) {
    const full = nl(existing.notes ?? ""), mine = nl(sent);
    const truncatedCopy = full.length > mine.length && full.startsWith(mine);
    if (!truncatedCopy) out.notes = v.notes;
  }
  return out;
}

// ---------------------------------------------------------------- calendar

type EventRow = typeof schema.events.$inferSelect;
const BUSY: Record<string, number> = { free: 0, busy: 2, out_of_office: 3 };
const ATT_STATUS: Record<string, number> = { needs_action: 5, accepted: 3, declined: 4, tentative: 2 };
const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const zoneOf = (tz: string | null | undefined) => (tz && isValidTimeZone(tz) ? tz : "UTC");
/** An all-day date (kept as UTC midnight) as a device wants it: midnight in the zone sent with the event. */
const localMidnight = (d: Date, zone: string) => fromWall(zone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
/** A device's all-day time (midnight in its zone) as the date it means: UTC midnight of the nearest date there. */
function dateOf(d: Date, zone: string) {
  const w = wallOf(d, zone);
  return new Date(Date.UTC(w.y, w.mo - 1, w.d + (w.h >= 12 ? 1 : 0)));
}
const dayMask = (days: number[]) => days.reduce((s, d) => s | (1 << d), 0);

/**
 * The "nth day" part of a monthly or yearly RRULE, which RRule doesn't keep: BYDAY=2TU / -1FR,
 * BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1, BYMONTHDAY=-1 (the last day), and BYMONTH. week: 1-4, 5 for the last.
 * false: an nth day ActiveSync can't say (the 5th, or the 2nd-to-last and earlier from the end: its week 5 is
 * always "the last").
 */
export function nthRule(rrule: string | null): { week: number; mask: number; month: number | null } | null | false {
  if (!rrule) return null;
  const p: Record<string, string> = {};
  for (const part of rrule.replace(/^RRULE:/i, "").split(";")) {
    const [k, v] = part.split("=");
    if (k) p[k.trim().toUpperCase()] = (v ?? "").trim().toUpperCase();
  }
  const month = p.BYMONTH ? Number(p.BYMONTH.split(",")[0]) || null : null;
  const week = (n: number) => (n === -1 ? 5 : n >= 1 && n <= 4 ? n : null);
  if (p.BYMONTHDAY === "-1") return { week: 5, mask: 127, month };
  if (!p.BYDAY) return null;
  const days = p.BYDAY.split(",").map((t) => /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(t)).filter((m): m is RegExpExecArray => Boolean(m));
  const ordinal = days.find((m) => m[1]);
  if (ordinal) {
    const n = Number(ordinal[1]);
    if (!n) return null;
    const w = week(n);
    return w ? { week: w, mask: dayMask(days.filter((m) => Number(m[1]) === n).map((m) => DAY_CODES.indexOf(m[2]!))), month } : false;
  }
  const pos = Number(p.BYSETPOS ?? 0);
  if (!pos || !days.length) return null;
  const w = week(pos);
  return w ? { week: w, mask: dayMask(days.map((m) => DAY_CODES.indexOf(m[2]!))), month } : false;
}

type RepeatingEvent = Pick<EventRow, "startsAt" | "allDay" | "timezone">;
/** A start to check a rule against when no event is given. */
const SAMPLE_START = new Date(Date.UTC(2026, 0, 5, 9));

/**
 * Whether a device can be given this rule (Calendar:Recurrence) for event `e`: only when what the device sends
 * back (rule → ActiveSync fields → recurrenceFromData) gives the same dates. Rules it can't hold ("the 5th
 * Friday", "the 2nd-to-last day", "the 1st and 15th", "every other day, weekdays only") are sent without one:
 * the phone shows the first date only, rather than repeating on wrong dates, and a change from the phone keeps
 * the rule (see the Change in server.ts).
 */
export function easCanRepeat(rrule: string | null, e?: RepeatingEvent): boolean {
  if (!rrule) return true;
  let rule: RRule;
  try { rule = parseRRule(rrule); } catch { return false; }
  if ((rule.freq === "MONTHLY" || rule.freq === "YEARLY") && nthRule(rrule) === false) return false;
  const ev = { startsAt: e?.startsAt ?? SAMPLE_START, allDay: e?.allDay ?? false, timezone: e?.timezone ?? "UTC", rrule };
  const zone = zoneOf(ev.timezone);
  try {
    const back = recurrenceFromData(el("Calendar:Recurrence", recurrenceData(ev, rule, zone)), ev.allDay ? zone : undefined);
    return sameRecurrence(rrule, back, ev.startsAt, occurrenceZone(ev));
  } catch { return false; }
}

/** Calendar:Recurrence (MS-ASCMD 2.2.3.141) for a rule, read on the event's own calendar (its zone, or the date of an all-day event). */
function recurrenceData(e: Pick<EventRow, "startsAt" | "allDay" | "rrule">, rule: RRule, zone: string): (WNode | null)[] {
  const w = e.allDay ? { mo: e.startsAt.getUTCMonth() + 1, d: e.startsAt.getUTCDate(), dow: e.startsAt.getUTCDay() } : wallOf(e.startsAt, zone);
  const nth = rule.freq === "MONTHLY" || rule.freq === "YEARLY" ? nthRule(e.rrule) || null : null;
  // 0 daily, 1 weekly, 2 monthly on a date, 3 monthly on the nth day, 5 yearly on a date, 6 yearly on the nth day.
  const type = rule.freq === "DAILY" ? 0 : rule.freq === "WEEKLY" ? 1 : rule.freq === "MONTHLY" ? (nth ? 3 : 2) : nth ? 6 : 5;
  return [
    el("Calendar:Type", type),
    rule.count ? el("Calendar:Occurrences", rule.count) : null,
    el("Calendar:Interval", rule.interval),
    nth ? el("Calendar:WeekOfMonth", nth.week) : null,
    // Weekly needs its days (the start's weekday when the rule names none); daily ones may name days ("every weekday").
    type === 1 ? el("Calendar:DayOfWeek", rule.byDay?.length ? dayMask(rule.byDay) : 1 << w.dow)
      : type === 0 && rule.byDay?.length ? el("Calendar:DayOfWeek", dayMask(rule.byDay)) : nth ? el("Calendar:DayOfWeek", nth.mask) : null,
    type === 5 || type === 6 ? el("Calendar:MonthOfYear", nth?.month ?? w.mo) : null,
    // An all-day series' last date as the device has its dates: midnight in the zone sent with it (as StartTime).
    rule.until ? el("Calendar:Until", compact(e.allDay ? localMidnight(rule.until, zone) : untilInstant(rule, zone)!)) : null,
    type === 2 || type === 5 ? el("Calendar:DayOfMonth", w.d) : null,
  ];
}

/**
 * An event for a device. Times are UTC instants; Calendar:TimeZone is the event's own zone, so a device repeats
 * it on that zone's clock (across daylight saving changes). All-day events are sent as midnight in that zone.
 */
export function eventData(e: EventRow, ownerEmail: string, o: ItemOptions): WNode[] {
  let rule: RRule | null = null;
  try { rule = e.rrule && easCanRepeat(e.rrule, e) ? parseRRule(e.rrule) : null; } catch { rule = null; }
  const pref = o.bodyPrefs[0];
  const organizer = e.organizer ?? ownerEmail;
  const zone = zoneOf(e.timezone);
  const at = (d: Date) => compact(e.allDay ? localMidnight(d, zone) : d);
  return [
    el("Calendar:TimeZone", encodeTimeZone(zone)),
    el("Calendar:AllDayEvent", e.allDay ? 1 : 0),
    e.description ? bodyNode(e.description, 1, pref?.truncation ?? null)[0] : null,
    el("Calendar:BusyStatus", BUSY[e.showAs] ?? 2),
    el("Calendar:OrganizerEmail", organizer),
    el("Calendar:DtStamp", compact(e.updatedAt)),
    el("Calendar:EndTime", at(e.endsAt)),
    opt("Calendar:Location", e.location),
    e.reminderMinutes != null ? el("Calendar:Reminder", e.reminderMinutes) : null,
    el("Calendar:Sensitivity", 0),
    el("Calendar:Subject", e.title),
    el("Calendar:StartTime", at(e.startsAt)),
    el("Calendar:UID", e.uid),
    el("Calendar:MeetingStatus", e.attendees.length ? (e.organizer ? 3 : 1) : 0),
    e.attendees.length ? el("Calendar:Attendees", e.attendees.map((a) => el("Calendar:Attendee", [
      el("Calendar:Email", a.email), el("Calendar:Name", a.name || a.email), el("Calendar:AttendeeStatus", ATT_STATUS[a.status] ?? 0), el("Calendar:AttendeeType", 1),
    ]))) : null,
    rule ? el("Calendar:Recurrence", recurrenceData(e, rule, zone)) : null,
    rule && e.exdates.length ? el("Calendar:Exceptions", e.exdates.map((x) => el("Calendar:Exception", [el("Calendar:Deleted", 1), el("Calendar:ExceptionStartTime", at(new Date(x)))]))) : null,
  ].filter((n): n is WNode => Boolean(n));
}

/**
 * A device's Calendar:Recurrence as an RRULE. `allDayZone`: an all-day series' zone, in which the device gives
 * Until as midnight (like its start times); kept as that date (UTC midnight, as the series' dates are).
 */
export function recurrenceFromData(rec: WNode, allDayZone?: string): string {
  const type = Number(textOf(rec, "Calendar:Type") ?? 0);
  const mask = Number(textOf(rec, "Calendar:DayOfWeek") ?? 0) & 127;
  const days = [0, 1, 2, 3, 4, 5, 6].filter((i) => mask & (1 << i));
  const sentUntil = parseEasDate(textOf(rec, "Calendar:Until"));
  const until = sentUntil && allDayZone ? dateOf(sentUntil, allDayZone) : sentUntil;
  const count = Number(textOf(rec, "Calendar:Occurrences") ?? 0);
  // Daily with days ("every weekday") is weekly on those days.
  const freq: RRule["freq"] = type === 0 ? (days.length ? "WEEKLY" : "DAILY") : type === 1 ? "WEEKLY" : type === 2 || type === 3 ? "MONTHLY" : "YEARLY";
  let s = formatRRule({
    freq, interval: Math.max(1, Number(textOf(rec, "Calendar:Interval") ?? 1) || 1),
    ...(until ? { until } : {}), ...(count > 0 ? { count } : {}),
    ...(freq === "WEEKLY" && days.length ? { byDay: days } : {}),
    // ActiveSync weeks start on Sunday unless the device says otherwise (FirstDayOfWeek, not read here); it only
    // matters for "every n weeks" on given days, where our rules' default (RFC 5545) is Monday.
    ...(freq === "WEEKLY" && days.length && Number(textOf(rec, "Calendar:Interval") ?? 1) > 1 ? { wkst: 0 } : {}),
  });
  if (type === 3 || type === 6) {
    const week = Number(textOf(rec, "Calendar:WeekOfMonth") ?? 1) || 1;
    const n = week >= 5 ? -1 : Math.max(1, week);
    const month = Number(textOf(rec, "Calendar:MonthOfYear") ?? 0);
    if (type === 6 && month >= 1 && month <= 12) s += `;BYMONTH=${month}`;
    // 127: any day ("the last day of the month").
    if (mask === 127) s += `;BYMONTHDAY=${n}`;
    else if (days.length === 1) s += `;BYDAY=${n}${DAY_CODES[days[0]!]}`;
    else if (days.length) s += `;BYDAY=${days.map((i) => DAY_CODES[i]).join(",")};BYSETPOS=${n}`;
  }
  return s;
}

/** The fields of a device's event or exception that are present (an exception repeats only what differs). */
function eventFields(d: WNode | undefined, allDay: boolean, zone: string) {
  const time = (tag: string) => { const t = parseEasDate(textOf(d, tag)); return t && allDay ? dateOf(t, zone) : t; };
  const body = child(d, "AirSyncBase:Body");
  const busy = textOf(d, "Calendar:BusyStatus");
  const reminder = textOf(d, "Calendar:Reminder");
  const subject = textOf(d, "Calendar:Subject"), location = textOf(d, "Calendar:Location");
  return {
    title: subject !== undefined ? subject.slice(0, 500) || "(no title)" : undefined,
    location: location !== undefined ? location.slice(0, 500) : undefined,
    description: body ? (textOf(body, "AirSyncBase:Data") ?? "").slice(0, 20_000) : undefined,
    startsAt: time("Calendar:StartTime"), endsAt: time("Calendar:EndTime"),
    reminderMinutes: reminder === undefined ? undefined : reminder !== "" ? Math.max(0, Math.min(40_320, Number(reminder) || 0)) : null,
    showAs: busy === undefined ? undefined : (Number(busy) === 0 ? "free" : Number(busy) === 3 ? "out_of_office" : "busy") as "free" | "busy" | "out_of_office",
  };
}

export type EventException = { occurrence: Date; deleted: boolean; changes: Partial<Omit<ReturnType<typeof eventFields>, "startsAt" | "endsAt">> & { startsAt?: Date; endsAt?: Date; allDay?: boolean } };

/**
 * An event from a device. Times are UTC instants. Calendar:TimeZone says which zone it was made in: that becomes
 * the event's zone (repeats keep their local time across daylight saving), and tells the date an all-day event
 * means (sent as midnight there, kept as that date). `current`: the event's zone now, preferred when the device's
 * has the same rules, and kept when the device sends none.
 *
 * A device may still hold an older TimeZone for an event (the all-zero one, as events were once sent as UTC) and
 * send it back with any change, so a zoned event keeps its zone when the device sends that, or a zone showing the
 * same clock over the coming year: only a zone whose clock really differs replaces it (a real UTC zone included,
 * e.g. Iceland's).
 */
export function eventFromData(d: WNode | undefined, current?: string | null) {
  const rawZone = textOf(d, "Calendar:TimeZone");
  const sent = zoneFromDevice(rawZone, [current]);
  // The zone the device's times are in (all-day midnights), and the zone to keep.
  const zone = sent ?? zoneOf(current);
  const allDay = textOf(d, "Calendar:AllDayEvent") === "1";
  const f = eventFields(d, allDay, zone);
  const cur = zoneOf(current);
  const from = new Date(Math.max(Date.now(), f.startsAt?.getTime() ?? 0));
  const keep = cur !== "UTC" && cur !== "Etc/UTC" && sent !== cur
    && (!sent || legacyUtcZone(rawZone) || sameClock(sent, cur, from));
  const rec = child(d, "Calendar:Recurrence");
  const exceptions: EventException[] = [];
  for (const x of kids(child(d, "Calendar:Exceptions"), "Calendar:Exception")) {
    const occ = parseEasDate(textOf(x, "Calendar:ExceptionStartTime"));
    if (!occ) continue;
    const exAllDay = child(x, "Calendar:AllDayEvent") ? textOf(x, "Calendar:AllDayEvent") === "1" : allDay;
    const c = eventFields(x, exAllDay, zone);
    const changes = Object.fromEntries(Object.entries({ ...c, allDay: child(x, "Calendar:AllDayEvent") ? exAllDay : undefined })
      .filter(([k, v]) => v !== undefined && (v !== null || k === "reminderMinutes"))) as EventException["changes"];
    exceptions.push({ occurrence: allDay ? dateOf(occ, zone) : occ, deleted: textOf(x, "Calendar:Deleted") === "1", changes });
  }
  return {
    title: f.title ?? "(no title)", location: f.location ?? "", description: f.description,
    startsAt: f.startsAt, endsAt: f.endsAt, allDay, rrule: rec ? recurrenceFromData(rec, allDay ? zone : undefined) : null,
    reminderMinutes: f.reminderMinutes ?? null, showAs: f.showAs ?? "busy",
    /** The zone to keep; whether the device said (else the event's current one). */
    timezone: keep ? cur : zone, timezoneSent: sent !== null,
    exceptions,
    attendees: kids(child(d, "Calendar:Attendees"), "Calendar:Attendee").map((a) => ({ email: bareEmail(textOf(a, "Calendar:Email") ?? ""), name: textOf(a, "Calendar:Name") || undefined, status: "needs_action" as const })).filter((a) => a.email.includes("@")),
  };
}

/** The all-zero Calendar:TimeZone events were once sent with (UTC, no names), as a device sends it back. */
function legacyUtcZone(b64: string | undefined) {
  const r = decodeTimeZone(b64);
  return Boolean(r && r.stdBias === 0 && r.dstBias === 0 && !r.std && !r.dst && !r.stdName && !r.dstName);
}

/** Rows for a batch of ids of one collection (in the order asked). */
export async function loadItems(u: EasUser, f: EasFolder, ids: string[]) {
  const valid = ids.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (!valid.length) return new Map<string, MessageRow | ContactRow | EventRow>();
  if (f.kind === "mail") return new Map((await getDb().select().from(M).where(and(eq(M.mailboxId, u.mailboxId), eq(M.folderId, f.id!), inArray(M.id, valid)))).map((r) => [r.id, r]));
  if (f.kind === "contacts") return new Map((await getDb().select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, u.userId), inArray(schema.contacts.id, valid)))).map((r) => [r.id, r]));
  return new Map((await getDb().select().from(schema.events).where(and(eq(schema.events.calendarId, f.id!), inArray(schema.events.id, valid)))).map((r) => [r.id, r]));
}

export async function itemData(u: EasUser, f: EasFolder, row: unknown, o: ItemOptions): Promise<WNode[]> {
  if (f.kind === "mail") return mailData(u, row as MessageRow, o);
  if (f.kind === "contacts") return contactData(row as ContactRow, o);
  return eventData(row as EventRow, u.email, o);
}
