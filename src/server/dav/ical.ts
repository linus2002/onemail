/**
 * iCalendar (RFC 5545) for CalDAV: reading events devices send, and writing events for devices.
 *
 * Reading is lenient (devices differ): quoted parameters, TZID / UTC / floating times, DURATION,
 * EXDATE lists, alarms, attendees. The master VEVENT is mapped onto Bishnoi's event model, and
 * each changed single occurrence (RECURRENCE-ID) onto an event of its own (see putEvent); the
 * device's full text is kept beside it (dav_raw), so properties Bishnoi doesn't model survive a
 * round trip.
 *
 * Writing uses the event's time zone with a VTIMEZONE derived from the IANA zone, so repeating
 * events keep their local time across daylight-saving changes in every client.
 */
import { acceptedRRule, formatIcsDate, resolveTzid } from "../apps/recurrence";
import { attachLines } from "../apps/formats";
import { fromWall, isValidTimeZone, offsetMinutes, pad2, wallOf } from "../../lib/time";
import type { Attendee } from "../db/schema";

export type Prop = { name: string; params: Record<string, string>; value: string };
export type Component = { name: string; props: Prop[]; components: Component[] };

// ---------------------------------------------------------------- lines

export function unfoldLines(text: string): string[] {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/).filter((l) => l.trim());
}

/** NAME;P1=a;P2="b;c":value, with quoted parameter values. */
export function parseContentLine(line: string): Prop {
  let i = 0, inQuote = false;
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\"") inQuote = !inQuote;
    else if (ch === ":" && !inQuote) break;
  }
  const head = line.slice(0, i), value = line.slice(i + 1);
  const parts: string[] = [];
  let cur = "";
  inQuote = false;
  for (const ch of head) {
    if (ch === "\"") { inQuote = !inQuote; continue; }
    if (ch === ";" && !inQuote) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  const [name = "", ...rest] = parts;
  const params: Record<string, string> = {};
  for (const p of rest) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1);
  }
  return { name: name.toUpperCase().replace(/^ITEM\d+\./, ""), params, value };
}

/** Parses into nested components. Returns the first top-level component (VCALENDAR / VCARD), or null. */
export function parseComponents(text: string): Component | null {
  const stack: Component[] = [];
  let root: Component | null = null;
  for (const line of unfoldLines(text)) {
    const p = parseContentLine(line);
    if (p.name === "BEGIN") {
      const c: Component = { name: p.value.trim().toUpperCase(), props: [], components: [] };
      if (stack.length) stack[stack.length - 1]!.components.push(c);
      else if (!root) root = c;
      stack.push(c);
      if (stack.length > 10) return null;
    } else if (p.name === "END") {
      stack.pop();
    } else if (stack.length) {
      stack[stack.length - 1]!.props.push(p);
    }
  }
  return root;
}

export const unescapeText = (s: string) => s.replace(/\\[nN]/g, "\n").replace(/\\([,;\\])/g, "$1");
// A lone CR (or CRLF) is a line break too: left in, it would end the content line and start a new property.
export const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
/** A parameter value (CN…): quoted when needed; quotes and line breaks can't appear in one (RFC 5545 §3.1), so they go. */
const paramValue = (s: string) => { const v = s.replace(/["\r\n]/g, ""); return /[;:,]/.test(v) ? `"${v}"` : v; };

/** Folds a content line at 75 octets without splitting a UTF-8 character. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let cur = "", bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ""; bytes = 0; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const prop = (c: Component, name: string) => c.props.find((p) => p.name === name);
const props = (c: Component, name: string) => c.props.filter((p) => p.name === name);

// ---------------------------------------------------------------- dates

/** A date-time property as an instant. DATE values are UTC midnight (Bishnoi's all-day convention). */
export function propDate(p: Prop, fallbackZone: string): { date: Date; allDay: boolean; zone: string | null } | null {
  const v = p.value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  if (p.params.VALUE === "DATE" || !m[4]) return { date: new Date(Date.UTC(y, mo - 1, d)), allDay: true, zone: null };
  if (m[7]) return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false, zone: "UTC" };
  // IANA names, vendor paths (/mozilla.org/…/Europe/Berlin) and Windows names, as everywhere else (recurrence.ts).
  const zone = resolveTzid(p.params.TZID) ?? fallbackZone;
  return { date: fromWall(zone, y, mo, d, h, mi, s), allDay: false, zone };
}

/** RFC 5545 DURATION (e.g. -PT15M, P1DT2H, P2W) in milliseconds, or null. */
export function parseDuration(v: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m || v.trim() === "P" || v.trim().endsWith("T")) return null;
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return m[1] === "-" ? -ms : ms;
}

// ---------------------------------------------------------------- reading events

export type DeviceEvent = {
  uid: string; title: string; description: string; location: string; startsAt: Date; endsAt: Date; allDay: boolean; timezone: string;
  rrule: string | null; exdates: string[]; reminderMinutes: number | null; showAs: "busy" | "free" | "out_of_office";
  organizer: string | null; attendees: Attendee[];
  /** Single occurrences the device changed (moved, renamed…): RECURRENCE-ID and the occurrence as it is now. Their dates are in exdates. */
  overrides: DeviceOverride[];
};
export type DeviceOverride = {
  recurrenceId: Date; title: string; description: string; location: string; startsAt: Date; endsAt: Date; allDay: boolean; timezone: string;
  showAs: "busy" | "free" | "out_of_office";
};

const PARTSTAT: Record<string, Attendee["status"]> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative", "NEEDS-ACTION": "needs_action" };
const mailto = (v: string) => v.trim().replace(/^mailto:/i, "").toLowerCase();

/**
 * The event in a calendar object resource. Throws (with a message for the device) when it isn't one
 * Bishnoi can store: no VEVENT, or no start.
 */
export function readCalendarObject(text: string, fallbackZone: string): DeviceEvent {
  const cal = parseComponents(text);
  if (!cal || cal.name !== "VCALENDAR") throw new Error("Not an iCalendar object");
  const events = cal.components.filter((c) => c.name === "VEVENT");
  if (!events.length) throw new Error("Only events (VEVENT) can be stored in this calendar");
  const uids = new Set(events.map((e) => prop(e, "UID")?.value.trim()).filter(Boolean));
  if (uids.size > 1) throw new Error("A calendar object may hold only one event (one UID)");
  const master = events.find((e) => !prop(e, "RECURRENCE-ID")) ?? events[0]!;
  const startProp = prop(master, "DTSTART");
  const start = startProp && propDate(startProp, fallbackZone);
  if (!start) throw new Error("The event has no valid start (DTSTART)");
  const endProp = prop(master, "DTEND"), durProp = prop(master, "DURATION");
  const end = endProp ? propDate(endProp, fallbackZone)?.date : null;
  const dur = durProp ? parseDuration(durProp.value) : null;
  let endsAt = end ?? (dur !== null ? new Date(start.date.getTime() + dur) : new Date(start.date.getTime() + (start.allDay ? 86400_000 : 0)));
  if (endsAt < start.date) endsAt = start.date;

  const rrule = acceptedRRule(prop(master, "RRULE")?.value.trim());
  const exdates: string[] = [];
  for (const p of props(master, "EXDATE")) {
    for (const v of p.value.split(",")) {
      const d = propDate({ ...p, value: v }, start.zone ?? fallbackZone);
      if (d) exdates.push(d.date.toISOString());
    }
  }
  // Single dates cancelled through an override (STATUS:CANCELLED) are cancellations too.
  for (const o of events.filter((e) => e !== master && prop(e, "STATUS")?.value.toUpperCase() === "CANCELLED")) {
    const r = prop(o, "RECURRENCE-ID");
    const d = r && propDate(r, start.zone ?? fallbackZone);
    if (d) exdates.push(d.date.toISOString());
  }
  // Single dates changed through an override: the series skips them, and each is an event of its own.
  const overrides: DeviceOverride[] = [];
  if (rrule) {
    for (const o of events.filter((e) => e !== master && prop(e, "STATUS")?.value.toUpperCase() !== "CANCELLED").slice(0, 200)) {
      const r = prop(o, "RECURRENCE-ID");
      const rid = r && propDate(r, start.zone ?? fallbackZone);
      const os = prop(o, "DTSTART");
      const ostart = os ? propDate(os, start.zone ?? fallbackZone) : rid;
      if (!rid || !ostart) continue;
      const oe = prop(o, "DTEND"), od = prop(o, "DURATION");
      const oend = oe ? propDate(oe, start.zone ?? fallbackZone)?.date : null;
      const odur = od ? parseDuration(od.value) : null;
      let oEndsAt = oend ?? new Date(ostart.date.getTime() + (odur ?? (endsAt.getTime() - start.date.getTime())));
      if (oEndsAt < ostart.date) oEndsAt = ostart.date;
      const otext = (name: string, max: number, fallback: string) => { const p = prop(o, name); return p ? unescapeText(p.value).slice(0, max) : fallback; };
      const otransp = prop(o, "TRANSP")?.value.trim().toUpperCase();
      exdates.push(rid.date.toISOString());
      overrides.push({
        recurrenceId: rid.date, startsAt: ostart.date, endsAt: oEndsAt, allDay: ostart.allDay,
        timezone: ostart.allDay ? fallbackZone : ostart.zone === "UTC" || !ostart.zone ? fallbackZone : ostart.zone,
        title: otext("SUMMARY", 500, unescapeText(prop(master, "SUMMARY")?.value ?? "")) || "(no title)",
        description: otext("DESCRIPTION", 20000, unescapeText(prop(master, "DESCRIPTION")?.value ?? "")),
        location: otext("LOCATION", 500, unescapeText(prop(master, "LOCATION")?.value ?? "")),
        showAs: otransp === "TRANSPARENT" ? "free" : otransp === "OPAQUE" ? "busy" : (prop(master, "TRANSP")?.value.trim().toUpperCase() === "TRANSPARENT" ? "free" : "busy"),
      });
    }
  }

  let reminderMinutes: number | null = null;
  for (const alarm of master.components.filter((c) => c.name === "VALARM")) {
    const trigger = prop(alarm, "TRIGGER");
    if (!trigger || trigger.params.VALUE === "DATE-TIME" || (trigger.params.RELATED ?? "START").toUpperCase() !== "START") continue;
    const ms = parseDuration(trigger.value);
    if (ms !== null && ms <= 0) { reminderMinutes = Math.min(40320, Math.round(-ms / 60_000)); break; }
  }
  const transp = prop(master, "TRANSP")?.value.trim().toUpperCase();
  const busy = prop(master, "X-MICROSOFT-CDO-BUSYSTATUS")?.value.trim().toUpperCase();
  const organizer = prop(master, "ORGANIZER");
  const attendees: Attendee[] = props(master, "ATTENDEE").slice(0, 200).flatMap((a) => {
    const email = mailto(a.value);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return [];
    const name = a.params.CN?.slice(0, 200);
    return [{ email, ...(name ? { name } : {}), status: PARTSTAT[(a.params.PARTSTAT ?? "").toUpperCase()] ?? "needs_action" }];
  });
  const uid = [...uids][0] ?? `${crypto.randomUUID()}@relaymail`;
  const text_ = (name: string, max: number) => unescapeText(prop(master, name)?.value ?? "").slice(0, max);
  return {
    uid: uid.slice(0, 255), title: text_("SUMMARY", 500) || "(no title)", description: text_("DESCRIPTION", 20000), location: text_("LOCATION", 500),
    startsAt: start.date, endsAt, allDay: start.allDay, timezone: start.allDay ? fallbackZone : start.zone === "UTC" ? fallbackZone : start.zone ?? fallbackZone,
    rrule, exdates: [...new Set(exdates)], reminderMinutes,
    showAs: busy === "OOF" ? "out_of_office" : transp === "TRANSPARENT" ? "free" : "busy",
    organizer: organizer ? mailto(organizer.value) : null, attendees, overrides,
  };
}

// ---------------------------------------------------------------- writing events

/** Local wall time as an iCalendar DATE-TIME without a zone. */
function localStamp(d: Date, zone: string) {
  const w = wallOf(d, zone);
  return `${w.y}${pad2(w.mo)}${pad2(w.d)}T${pad2(w.h)}${pad2(w.mi)}${pad2(w.s)}`;
}
const offsetText = (min: number) => `${min < 0 ? "-" : "+"}${pad2(Math.floor(Math.abs(min) / 60))}${pad2(Math.abs(min) % 60)}`;
const DOW = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const tzCache = new Map<string, string[]>();
/**
 * A VTIMEZONE for an IANA zone: its current yearly rules (found by scanning this year's offsets),
 * or a fixed offset. Enough for clients to place events correctly across daylight-saving changes.
 */
export function vtimezone(zone: string, year = new Date().getUTCFullYear()): string[] {
  const key = `${zone}:${year}`;
  if (tzCache.has(key)) return tzCache.get(key)!;
  const transitions: { at: Date; from: number; to: number }[] = [];
  const start = Date.UTC(year, 0, 1), end = Date.UTC(year + 1, 0, 1);
  let prev = offsetMinutes(new Date(start), zone);
  for (let t = start + 86400_000; t <= end; t += 86400_000) {
    const off = offsetMinutes(new Date(t), zone);
    if (off === prev) continue;
    let lo = t - 86400_000, hi = t; // offset changes in (lo, hi]
    while (hi - lo > 60_000) { const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000; if (offsetMinutes(new Date(mid), zone) === prev) lo = mid; else hi = mid; }
    transitions.push({ at: new Date(hi), from: prev, to: off });
    prev = off;
  }
  const lines = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  if (!transitions.length) {
    const off = offsetText(prev);
    lines.push("BEGIN:STANDARD", "DTSTART:19700101T000000", `TZOFFSETFROM:${off}`, `TZOFFSETTO:${off}`, "END:STANDARD");
  }
  for (const t of transitions.slice(0, 2)) {
    // The onset as local time before the change, and the yearly rule "nth (or last) weekday of the month".
    const local = new Date(t.at.getTime() + t.from * 60_000);
    const mo = local.getUTCMonth() + 1, day = local.getUTCDate(), dow = local.getUTCDay();
    const daysInMonth = new Date(Date.UTC(year, mo, 0)).getUTCDate();
    const nth = day + 7 > daysInMonth ? -1 : Math.ceil(day / 7);
    // The same rule's date in 1970, so DTSTART matches the RRULE.
    let d70 = 1;
    if (nth > 0) { const first = new Date(Date.UTC(1970, mo - 1, 1)).getUTCDay(); d70 = 1 + ((dow - first + 7) % 7) + (nth - 1) * 7; }
    else { const last = new Date(Date.UTC(1970, mo, 0)); d70 = last.getUTCDate() - ((last.getUTCDay() - dow + 7) % 7); }
    const kind = t.to > t.from ? "DAYLIGHT" : "STANDARD";
    lines.push(`BEGIN:${kind}`, `DTSTART:1970${pad2(mo)}${pad2(d70)}T${pad2(local.getUTCHours())}${pad2(local.getUTCMinutes())}00`,
      `RRULE:FREQ=YEARLY;BYMONTH=${mo};BYDAY=${nth}${DOW[dow]}`, `TZOFFSETFROM:${offsetText(t.from)}`, `TZOFFSETTO:${offsetText(t.to)}`, `END:${kind}`);
  }
  lines.push("END:VTIMEZONE");
  tzCache.set(key, lines);
  return lines;
}

export type EventForDevice = {
  uid: string; title: string; description: string; location: string; startsAt: Date; endsAt: Date; allDay: boolean; timezone: string;
  rrule: string | null; exdates: string[]; reminderMinutes: number | null; showAs: string; sequence: number; updatedAt: Date; createdAt: Date;
  attendees: Attendee[]; organizer: string | null;
};
const STATUS_PARTSTAT: Record<Attendee["status"], string> = { accepted: "ACCEPTED", declined: "DECLINED", tentative: "TENTATIVE", needs_action: "NEEDS-ACTION" };

/** One event as a calendar object resource. `owner`: the calendar owner, the organizer of events they invite people to. */
/** `attach`: the event's files as links (apps/event-attachments.ts davAttachments). */
export function writeCalendarObject(e: EventForDevice, owner: { email: string; name: string } | null, attach: { url: string; filename: string; contentType: string }[] = []): string {
  const zone = !e.allDay && e.timezone !== "UTC" && isValidTimeZone(e.timezone) ? e.timezone : null;
  const when = (name: string, d: Date) => e.allDay ? `${name};VALUE=DATE:${formatIcsDate(d, true)}` : zone ? `${name};TZID=${zone}:${localStamp(d, zone)}` : `${name}:${formatIcsDate(d)}`;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bishnoi//CalDAV//EN", "CALSCALE:GREGORIAN"];
  if (zone) lines.push(...vtimezone(zone, e.startsAt.getUTCFullYear()));
  lines.push("BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${formatIcsDate(e.updatedAt)}`, `CREATED:${formatIcsDate(e.createdAt)}`, `LAST-MODIFIED:${formatIcsDate(e.updatedAt)}`,
    `SEQUENCE:${e.sequence}`, when("DTSTART", e.startsAt), when("DTEND", e.endsAt), `SUMMARY:${escapeText(e.title)}`);
  if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  if (e.rrule) {
    lines.push(`RRULE:${e.rrule.replace(/^RRULE:/i, "")}`);
    for (const x of e.exdates) { const d = new Date(x); if (!Number.isNaN(d.getTime())) lines.push(when("EXDATE", d)); }
  }
  if (e.showAs === "free") lines.push("TRANSP:TRANSPARENT");
  if (e.showAs === "out_of_office") lines.push("X-MICROSOFT-CDO-BUSYSTATUS:OOF");
  lines.push(...attachLines(attach));
  const organizer = e.organizer ? { email: e.organizer, name: "" } : e.attendees.length ? owner : null;
  if (organizer) lines.push(`ORGANIZER${organizer.name ? `;CN=${paramValue(organizer.name)}` : ""}:mailto:${organizer.email}`);
  for (const a of e.attendees) lines.push(`ATTENDEE;${a.name ? `CN=${paramValue(a.name)};` : ""}ROLE=REQ-PARTICIPANT;PARTSTAT=${STATUS_PARTSTAT[a.status]};RSVP=TRUE:mailto:${a.email}`);
  if (e.reminderMinutes !== null) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Reminder", `TRIGGER:-PT${e.reminderMinutes}M`, "END:VALARM");
  lines.push("END:VEVENT", "END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
