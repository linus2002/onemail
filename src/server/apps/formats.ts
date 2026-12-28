/**
 * Interchange formats (pure): iCalendar (RFC 5545) VEVENT import/export,
 * vCard 3.0 (RFC 2426) and CSV for contacts.
 */
import { addWallDays, isValidTimeZone, pad2, wallOf } from "../../lib/time";
import { rulesFor, type TzRule } from "../access/eas/timezone";
import { acceptedRRule, formatIcsDate, parseIcsDateTime } from "./recurrence";
import { parseDelimited } from "../../lib/delimited";

// ---------------------------------------------------------------- shared line folding
function unfold(text: string): string[] {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/).filter(Boolean);
}
/** Folds at 75 octets (RFC 5545 §3.1) without splitting a character: emoji and accents survive. */
export function fold(line: string): string {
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
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
const unesc = (s: string) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

function parseLine(line: string): { name: string; params: Record<string, string>; value: string } {
  const idx = line.indexOf(":");
  const head = idx < 0 ? line : line.slice(0, idx);
  const value = idx < 0 ? "" : line.slice(idx + 1);
  const [name, ...params] = head.split(";");
  return { name: name!.toUpperCase().replace(/^ITEM\d+\./, ""), params: Object.fromEntries(params.map((p) => { const [k, v] = p.split("="); return [k!.toUpperCase(), v ?? ""]; })), value };
}

// ---------------------------------------------------------------- iCalendar
export interface IcsEvent {
  uid: string; title: string; description: string; location: string; startsAt: Date; endsAt: Date; allDay: boolean; rrule: string | null;
  /** iTIP for one occurrence of a repeating event (e.g. cancelling a single date). */
  recurrenceId?: Date | null;
  /** Cancelled dates of a repeating event (ISO times). */
  exdates?: string[];
  /** "free" events don't block time in other calendar apps (TRANSP:TRANSPARENT). */
  showAs?: string;
  /** IANA zone DTSTART was written in (TZID; "UTC" for Z times), so repeats keep their local time; null for all-day. */
  timeZone?: string | null;
  /** A stored event's zone (events.timezone), when exporting rows: the same as timeZone. */
  timezone?: string | null;
  /** Files on the event, as links (ATTACH;FMTTYPE=…:url; apps/event-attachments.ts). */
  attach?: { url: string; filename: string; contentType: string }[];
}

/** ATTACH lines (URL form) for an event's files. Parameter values can't hold quotes, ";" , ":" or line breaks. */
export function attachLines(files: IcsEvent["attach"]): string[] {
  const param = (v: string) => `"${v.replace(/["\r\n;:\\]/g, "").slice(0, 200)}"`;
  return (files ?? []).filter((f) => /^https?:\/\//.test(f.url)).map((f) => `ATTACH;FMTTYPE=${/^[\w.+-]+\/[\w.+-]+$/.test(f.contentType) ? f.contentType : "application/octet-stream"};FILENAME=${param(f.filename)}:${f.url}`);
}

/**
 * The zone a timed event's times are written in (DTSTART;TZID=…), so repeats keep their local time for whoever
 * reads the file; null (UTC "Z" times) for UTC events and all-day ones (dates).
 */
function icsZone(e: IcsEvent): string | null {
  const z = e.timeZone ?? e.timezone ?? null;
  return !e.allDay && z && z !== "UTC" && z !== "Etc/UTC" && isValidTimeZone(z) ? z : null;
}
/** A DTSTART / DTEND / RECURRENCE-ID / EXDATE line: a date, a local time in `zone`, or a UTC time. */
function dateLine(name: string, d: Date, allDay: boolean, zone: string | null): string {
  if (allDay) return `${name};VALUE=DATE:${formatIcsDate(d, true)}`;
  if (!zone) return `${name}:${formatIcsDate(d)}`;
  const w = wallOf(d, zone);
  return `${name};TZID=${zone}:${String(w.y).padStart(4, "0")}${pad2(w.mo)}${pad2(w.d)}T${pad2(w.h)}${pad2(w.mi)}${pad2(w.s)}`;
}

const ICS_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const icsOffset = (bias: number) => { const o = -bias, a = Math.abs(o); return `${o < 0 ? "-" : "+"}${pad2(Math.floor(a / 60))}${pad2(a % 60)}`; };
/** The first change by a yearly rule, in 1970 (VTIMEZONE DTSTART, local time before the change). */
function onset1970(r: TzRule): string {
  const days: number[] = [];
  for (let d = 1; d <= new Date(Date.UTC(1970, r.month, 0)).getUTCDate(); d++) if (new Date(Date.UTC(1970, r.month - 1, d)).getUTCDay() === r.dow) days.push(d);
  const day = r.week >= 5 ? days[days.length - 1]! : days[r.week - 1]!;
  return `1970${pad2(r.month)}${pad2(day)}T${pad2(r.hour)}${pad2(r.minute)}00`;
}
/** A VTIMEZONE for a zone, with this year's (or `year`'s) daylight-saving rules (from Intl, as for ActiveSync). */
function vtimezone(zone: string, year?: number): string[] {
  const r = rulesFor(zone, year);
  const lines = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  if (!r.std || !r.dst) {
    lines.push("BEGIN:STANDARD", "DTSTART:19700101T000000", `TZOFFSETFROM:${icsOffset(r.stdBias)}`, `TZOFFSETTO:${icsOffset(r.stdBias)}`, "END:STANDARD");
  } else {
    const part = (kind: string, t: TzRule, from: number, to: number) => [`BEGIN:${kind}`, `DTSTART:${onset1970(t)}`,
      `RRULE:FREQ=YEARLY;BYMONTH=${t.month};BYDAY=${t.week >= 5 ? -1 : t.week}${ICS_DAYS[t.dow]}`, `TZOFFSETFROM:${icsOffset(from)}`, `TZOFFSETTO:${icsOffset(to)}`, `END:${kind}`];
    lines.push(...part("DAYLIGHT", r.dst, r.stdBias, r.dstBias), ...part("STANDARD", r.std, r.dstBias, r.stdBias));
  }
  lines.push("END:VTIMEZONE");
  return lines;
}
const vtimezones = (zones: (string | null)[], year?: number) => [...new Set(zones.filter((z): z is string => Boolean(z)))].flatMap((z) => vtimezone(z, year));

export function toIcs(events: IcsEvent[], calName = "Bishnoi"): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bishnoi//Calendar//EN", "CALSCALE:GREGORIAN", `X-WR-CALNAME:${esc(calName)}`, ...vtimezones(events.map(icsZone))];
  for (const e of events) {
    const zone = icsZone(e);
    lines.push("BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${formatIcsDate(new Date())}`,
      dateLine("DTSTART", e.startsAt, e.allDay, zone), dateLine("DTEND", e.endsAt, e.allDay, zone),
      `SUMMARY:${esc(e.title)}`);
    if (e.description) lines.push(`DESCRIPTION:${esc(e.description)}`);
    if (e.location) lines.push(`LOCATION:${esc(e.location)}`);
    if (e.rrule) lines.push(`RRULE:${e.rrule}`);
    if (e.rrule) for (const x of e.exdates ?? []) { const d = new Date(x); if (!Number.isNaN(d.getTime())) lines.push(dateLine("EXDATE", d, e.allDay, zone)); }
    if (e.showAs === "free") lines.push("TRANSP:TRANSPARENT");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

/** Events of an iCalendar file. Times with a TZID are read in that zone; floating times in `floatingZone`. */
export function parseIcs(text: string, floatingZone = "UTC"): IcsEvent[] {
  return icsVevents(text, floatingZone).filter((v) => v.complete).map((v) => v.event);
}

/** How many VEVENTs a file has, readable or not (an import reports those it couldn't use as skipped). */
export function countIcsEvents(text: string): number {
  return icsVevents(text).length;
}

/**
 * Every VEVENT of a file, in order: `complete` when it has a start and a SUMMARY (what parseIcs keeps); others are
 * filled in (no title, a start of 1970) for iTIP, where a REPLY may carry just UID, ATTENDEE and SEQUENCE.
 */
function icsVevents(text: string, floatingZone = "UTC"): { event: IcsEvent; complete: boolean; hasUid: boolean }[] {
  const out: { event: IcsEvent; complete: boolean; hasUid: boolean }[] = [];
  let cur: Partial<IcsEvent> | null = null;
  let depth = 0; // nested components (VALARM, ...) inside the VEVENT: their SUMMARY / DESCRIPTION are not the event's
  let duration: IcsDuration | null = null;
  for (const raw of unfold(text)) {
    const { name, params, value } = parseLine(raw);
    if (name === "BEGIN" && value.toUpperCase() === "VEVENT") { cur = { description: "", location: "", rrule: null, allDay: false }; depth = 0; duration = null; continue; }
    if (name === "END" && value.toUpperCase() === "VEVENT") {
      depth = 0;
      if (cur) {
        const start = cur.startsAt ?? new Date(0);
        const fallback = () => new Date(start.getTime() + (cur!.allDay ? 86400_000 : 3600_000));
        // DTEND, else DTSTART + DURATION (RFC 5545 3.6.1), else an hour (a day when all-day). An end before the
        // start (a broken export) gets the default length rather than an event that ends before it begins.
        let end = cur.endsAt ?? (duration ? addDuration(start, duration, cur.allDay ? "UTC" : cur.timeZone ?? floatingZone) : null) ?? fallback();
        if (end < start || (cur.allDay && end.getTime() === start.getTime())) end = fallback();
        out.push({
          event: { uid: cur.uid ?? crypto.randomUUID(), title: cur.title || "(no title)", description: cur.description ?? "", location: cur.location ?? "", startsAt: start, endsAt: end, allDay: Boolean(cur.allDay), rrule: cur.rrule ?? null, recurrenceId: cur.recurrenceId ?? null, exdates: cur.exdates ?? [], timeZone: cur.timeZone ?? null },
          complete: Boolean(cur.startsAt && cur.title !== undefined), hasUid: Boolean(cur.uid),
        });
      }
      cur = null;
      duration = null;
      continue;
    }
    if (!cur) continue;
    if (name === "BEGIN") { depth++; continue; }
    if (name === "END") { if (depth > 0) depth--; continue; }
    if (depth > 0) continue;
    try {
      if (name === "UID") cur.uid = value.slice(0, 255);
      else if (name === "SUMMARY") cur.title = unesc(value).slice(0, 500);
      else if (name === "DESCRIPTION") cur.description = unesc(value).slice(0, 20000);
      else if (name === "LOCATION") cur.location = unesc(value).slice(0, 500);
      else if (name === "RRULE") cur.rrule = acceptedRRule(value); // one we can't read: the event happens once
      else if (name === "DTSTART") { const d = parseIcsDateTime(value, params, floatingZone); cur.startsAt = d.date; cur.allDay = d.allDay; cur.timeZone = d.zone; }
      else if (name === "DTEND") cur.endsAt = parseIcsDateTime(value, params, floatingZone).date;
      else if (name === "DURATION") duration = parseIcsDuration(value);
      else if (name === "RECURRENCE-ID") cur.recurrenceId = parseIcsDateTime(value, params, floatingZone).date;
      else if (name === "EXDATE") cur.exdates = [...(cur.exdates ?? []), ...value.split(",").filter(Boolean).map((v) => parseIcsDateTime(v, params, floatingZone).date.toISOString())].slice(0, 1000);
    } catch { /* skip malformed property */ }
  }
  return out;
}

/** An iCalendar DURATION (RFC 5545 3.3.6): whole days (calendar days: kept across daylight saving) and a time part. */
export type IcsDuration = { days: number; ms: number };
export function parseIcsDuration(v: string): IcsDuration | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(v.trim());
  if (!m || v.trim().length < 3) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const days = (+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * sign;
  const ms = ((+(m[4] ?? 0) * 60 + +(m[5] ?? 0)) * 60 + +(m[6] ?? 0)) * 1000 * sign;
  return days > 36600 || ms > 1e12 ? null : { days, ms };
}
function addDuration(start: Date, d: IcsDuration, zone: string): Date {
  const z = isValidTimeZone(zone) ? zone : "UTC";
  const base = d.days ? addWallDays(start, d.days, z) : start;
  return new Date(base.getTime() + d.ms);
}

// ---------------------------------------------------------------- vCard
export interface CardContact {
  firstName: string; lastName: string; displayName: string; emails: string[]; phones: string[]; company: string | null; jobTitle: string | null;
  address: string | null; birthday: string | null; notes: string | null; groups: string[];
}

export function toVcf(contacts: CardContact[]): string {
  return contacts.map((c) => {
    const lines = ["BEGIN:VCARD", "VERSION:3.0", `N:${esc(c.lastName)};${esc(c.firstName)};;;`, `FN:${esc(c.displayName)}`];
    c.emails.forEach((e, i) => lines.push(`EMAIL;TYPE=INTERNET${i === 0 ? ",PREF" : ""}:${e}`));
    c.phones.forEach((p) => lines.push(`TEL:${esc(p)}`));
    if (c.company) lines.push(`ORG:${esc(c.company)}`);
    if (c.jobTitle) lines.push(`TITLE:${esc(c.jobTitle)}`);
    if (c.address) lines.push(`ADR:;;${esc(c.address)};;;;`);
    if (c.birthday) lines.push(`BDAY:${c.birthday}`);
    if (c.notes) lines.push(`NOTE:${esc(c.notes)}`);
    if (c.groups.length) lines.push(`CATEGORIES:${c.groups.map(esc).join(",")}`);
    lines.push("END:VCARD");
    return lines.map(fold).join("\r\n");
  }).join("\r\n") + "\r\n";
}

/**
 * vCard 2.1 lines (Android, Outlook): a QUOTED-PRINTABLE value continues on the next line after a soft break ("=" at
 * the end), not with the usual leading space.
 */
function vcardLines(text: string): string[] {
  const out: string[] = [];
  for (const line of unfold(text)) {
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.endsWith("=") && /QUOTED-PRINTABLE/i.test(prev.slice(0, prev.indexOf(":")))) out[out.length - 1] = prev.slice(0, -1) + line;
    else out.push(line);
  }
  return out;
}

/** A vCard value as text: QUOTED-PRINTABLE or BASE64 bytes read in its CHARSET (UTF-8 when none or unknown). */
export function decodeVcardValue(value: string, params: Record<string, string>): string {
  const enc = (params.ENCODING ?? (("QUOTED-PRINTABLE" in params) ? "QUOTED-PRINTABLE" : ("BASE64" in params) ? "BASE64" : "")).toUpperCase();
  if (enc !== "QUOTED-PRINTABLE" && enc !== "BASE64" && enc !== "B") return value;
  let bytes: Uint8Array;
  if (enc === "QUOTED-PRINTABLE") {
    const v = value.replace(/=\r?\n/g, "");
    const out: number[] = [];
    for (let i = 0; i < v.length; i++) {
      const hex = v[i] === "=" ? /^[0-9A-Fa-f]{2}$/.exec(v.slice(i + 1, i + 3)) : null;
      if (hex) { out.push(parseInt(hex[0], 16)); i += 2; }
      else for (const b of Buffer.from(v[i]!, "utf8")) out.push(b);
    }
    bytes = Uint8Array.from(out);
  } else bytes = Uint8Array.from(Buffer.from(value, "base64"));
  const charset = (params.CHARSET ?? "utf-8").replace(/^"|"$/g, "").toLowerCase();
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}

export function parseVcf(text: string): CardContact[] {
  const out: CardContact[] = [];
  let c: CardContact | null = null;
  for (const raw of vcardLines(text)) {
    const line = parseLine(raw);
    const name = line.name;
    // PHOTO and other binary values aren't read; text in another encoding or charset is decoded first.
    const value = name === "PHOTO" || name === "LOGO" || name === "SOUND" || name === "KEY" ? line.value : decodeVcardValue(line.value, line.params);
    if (name === "BEGIN" && value.toUpperCase() === "VCARD") { c = { firstName: "", lastName: "", displayName: "", emails: [], phones: [], company: null, jobTitle: null, address: null, birthday: null, notes: null, groups: [] }; continue; }
    if (name === "END" && value.toUpperCase() === "VCARD") {
      if (c) {
        c.displayName ||= `${c.firstName} ${c.lastName}`.trim() || c.emails[0] || "Unnamed";
        out.push(c);
      }
      c = null;
      continue;
    }
    if (!c) continue;
    if (name === "FN") c.displayName = unesc(value);
    else if (name === "N") { const [last, first] = value.split(";"); c.lastName = unesc(last ?? ""); c.firstName = unesc(first ?? ""); }
    else if (name === "EMAIL" && value.includes("@")) c.emails.push(value.trim().toLowerCase());
    else if (name === "TEL") c.phones.push(unesc(value));
    else if (name === "ORG") c.company = unesc(value.split(";")[0] ?? "");
    else if (name === "TITLE") c.jobTitle = unesc(value);
    else if (name === "ADR") c.address = value.split(";").map(unesc).filter(Boolean).join(", ");
    else if (name === "BDAY") c.birthday = value;
    else if (name === "NOTE") c.notes = unesc(value);
    else if (name === "CATEGORIES") c.groups = value.split(",").map(unesc).filter(Boolean);
  }
  return out;
}

// ---------------------------------------------------------------- CSV
const CSV_COLS = ["First Name", "Last Name", "Display Name", "Email", "Other Emails", "Phone", "Company", "Job Title", "Address", "Birthday", "Groups", "Notes"];

function csvCell(v: string): string {
  // Neutralise spreadsheet formula injection and quote.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function toCsv(contacts: CardContact[]): string {
  const rows = contacts.map((c) => [c.firstName, c.lastName, c.displayName, c.emails[0] ?? "", c.emails.slice(1).join(" "), c.phones.join(" "), c.company ?? "", c.jobTitle ?? "", c.address ?? "", c.birthday ?? "", c.groups.join(";"), c.notes ?? ""].map(csvCell).join(","));
  return [CSV_COLS.map(csvCell).join(","), ...rows].join("\r\n") + "\r\n";
}

/** CSV rows (comma-separated; quoted cells, doubled quotes, blank rows dropped): the same reader as the attachment table view. */
export function parseCsvRows(text: string): string[][] {
  return parseDelimited(text, ",");
}

/**
 * Birthdays as YYYY-MM-DD. Accepts ISO dates, Google's "--MM-DD" (no year: kept as is),
 * and Outlook's M/D/YYYY; Outlook's empty "0/0/00" and anything unreadable become null.
 */
export function normalizeBirthday(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  const pad = (n: string) => n.padStart(2, "0");
  const ok = (mo: string, d: string) => +mo >= 1 && +mo <= 12 && +d >= 1 && +d <= 31;
  if (m) return ok(m[2]!, m[3]!) ? `${m[1]}-${pad(m[2]!)}-${pad(m[3]!)}` : null;
  if ((m = /^--(\d{2})-?(\d{2})$/.exec(s))) return ok(m[1]!, m[2]!) ? `--${m[1]}-${m[2]}` : null;
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s))) {
    if (!ok(m[1]!, m[2]!)) return null;
    const y = m[3]!.length === 2 ? (+m[3]! > 30 ? `19${m[3]}` : `20${m[3]}`) : m[3]!;
    return `${y}-${pad(m[1]!)}-${pad(m[2]!)}`;
  }
  return s.length <= 20 ? s : null;
}

/**
 * Contacts from CSV: Bishnoi's own export, Google Contacts (old and new export: "E-mail 1 - Value",
 * "Phone 2 - Value", "Address 1 - Formatted", "Labels"/"Group Membership", several values in one cell
 * separated by " ::: ") and Outlook (Outlook.com and desktop: "E-mail 2 Address", Home/Business/Mobile
 * phones, Home/Business street, city, \u2026 columns, "Categories", M/D/YYYY birthdays).
 */
export function parseCsv(text: string): CardContact[] {
  const [head, ...rows] = parseCsvRows(text.replace(/^\uFEFF/, ""));
  if (!head) return [];
  const h = head.map((x) => x.trim().toLowerCase());
  const idx = (...names: string[]) => h.findIndex((x) => names.includes(x));
  const all = (test: (x: string) => boolean) => h.flatMap((x, i) => (test(x) ? [i] : []));
  const col = {
    first: idx("first name", "given name"), middle: idx("middle name", "additional name"), last: idx("last name", "family name"),
    display: idx("display name", "name", "full name"),
    company: idx("company", "organization 1 - name", "organization name"), title: idx("job title", "organization 1 - title", "organization title"),
    address: idx("address", "address 1 - formatted"), bday: idx("birthday"), notes: idx("notes"),
    groups: all((x) => ["groups", "categories", "labels", "group membership"].includes(x)),
  };
  // Every email or phone column, in the order the file has them; labels and types are skipped.
  const emailCols = all((x) => (/e-?mail/.test(x) || x === "other emails") && !/(label|type|display|- name)/.test(x));
  const phoneCols = all((x) => /(phone|mobile|pager)/.test(x) && !/(label|type)/.test(x) && !/fax/.test(x));
  const addressParts = (kind: string) => ["street", "street 2", "street 3", "city", "state", "postal code", "country/region"].map((p) => idx(`${kind} ${p}`));
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "") : "");
  const multi = (v: string) => v.split(/\s*:::\s*/).map((x) => x.trim()).filter(Boolean);
  return rows.map((r) => {
    const emails = [...new Set(emailCols.flatMap((i) => multi(get(r, i)).flatMap((v) => v.split(/[\s;,]+/))).map((e) => e.toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+$/.test(e)))];
    const phones = [...new Set(phoneCols.flatMap((i) => multi(get(r, i))))];
    let address = get(r, col.address) || null;
    if (!address) {
      for (const kind of ["home", "business", "other"]) {
        const parts = addressParts(kind).map((i) => get(r, i)).filter(Boolean);
        if (parts.length) { address = parts.join(", "); break; }
      }
    }
    const groups = [...new Set(col.groups.flatMap((i) => get(r, i).split(/\s*(?::::|;)\s*/)).map((g) => g.trim())
      .filter((g) => g && !g.startsWith("* ") && !/^system group:/i.test(g)))];
    const firstName = [get(r, col.first), get(r, col.middle)].filter(Boolean).join(" "), lastName = get(r, col.last);
    return {
      firstName, lastName, displayName: get(r, col.display) || `${firstName} ${lastName}`.trim() || get(r, col.company) || emails[0] || "Unnamed",
      emails, phones, company: get(r, col.company) || null, jobTitle: get(r, col.title) || null,
      address, birthday: normalizeBirthday(get(r, col.bday)), groups, notes: get(r, col.notes) || null,
    };
  }).filter((c) => c.displayName !== "Unnamed" || c.emails.length || c.phones.length);
}

// ---------------------------------------------------------------- iTIP (RFC 5546) scheduling messages
export type ItipMethod = "REQUEST" | "REPLY" | "CANCEL" | "COUNTER" | "DECLINECOUNTER";
export type PartStat = "NEEDS-ACTION" | "ACCEPTED" | "DECLINED" | "TENTATIVE";

export interface ItipEvent extends IcsEvent {
  sequence: number;
  organizer: { email: string; name?: string } | null;
  attendees: { email: string; name?: string; partstat: PartStat }[];
  /** COUNTER / DECLINECOUNTER: a short note from the guest or the organizer. */
  comment?: string;
}

export interface ItipMessage { method: ItipMethod | null; events: ItipEvent[] }

const mailto = (v: string) => v.replace(/^mailto:/i, "").trim().toLowerCase();
// Quotes, backslashes, line breaks and the separators can't appear in the quoted name (the letter r can).
const cn = (name?: string) => (name ? `;CN="${name.replace(/["\\\r\n;:]/g, "")}"` : "");

/**
 * An iTIP message for `e`. `overrides`: changed dates of the series (each with recurrenceId), sent along as VEVENTs
 * of their own (RFC 5545 3.8.4.4), so guests see those dates where they are now. A changed date is a modification,
 * not a removal: it's no EXDATE of the series, even when the series' exdates list it (that's how it's stored here).
 */
export function buildItip(method: ItipMethod, e: ItipEvent, overrides: ItipEvent[] = []): string {
  const zone = icsZone(e);
  const ovs = e.recurrenceId || !e.rrule ? [] : overrides.filter((o) => o.recurrenceId);
  const zones = [...new Set([zone, ...ovs.map((o) => icsZone(o))])];
  const changed = new Set(ovs.map((o) => o.recurrenceId!.getTime()));
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Bishnoi//Calendar//EN", "CALSCALE:GREGORIAN", `METHOD:${method}`, ...vtimezones(zones, Math.max(new Date().getUTCFullYear(), e.startsAt.getUTCFullYear())),
    ...itipVevent(method, e, zone, changed)];
  // A changed date names the series' date (RECURRENCE-ID) the way the series writes its dates.
  for (const o of ovs) lines.push(...itipVevent(method, { ...o, uid: e.uid, rrule: null }, icsZone(o), changed, { at: o.recurrenceId!, allDay: e.allDay, zone }));
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

function itipVevent(method: ItipMethod, e: ItipEvent, zone: string | null, changed: Set<number>, rid?: { at: Date; allDay: boolean; zone: string | null }): string[] {
  const lines = ["BEGIN:VEVENT",
    `UID:${e.uid}`, `SEQUENCE:${e.sequence}`, `DTSTAMP:${formatIcsDate(new Date())}`,
    dateLine("DTSTART", e.startsAt, e.allDay, zone), dateLine("DTEND", e.endsAt, e.allDay, zone),
    `SUMMARY:${esc(e.title)}`];
  if (e.description) lines.push(`DESCRIPTION:${esc(e.description)}`);
  if (e.location) lines.push(`LOCATION:${esc(e.location)}`);
  if (rid) lines.push(dateLine("RECURRENCE-ID", rid.at, rid.allDay, rid.zone));
  else if (e.recurrenceId) lines.push(dateLine("RECURRENCE-ID", e.recurrenceId, e.allDay, zone));
  else if (e.rrule) {
    lines.push(`RRULE:${e.rrule}`);
    // Dates taken out of the series (cancelled), written like DTSTART. Changed dates go as their own VEVENT instead.
    for (const x of e.exdates ?? []) { const d = new Date(x); if (!Number.isNaN(d.getTime()) && !changed.has(d.getTime())) lines.push(dateLine("EXDATE", d, e.allDay, zone)); }
  }
  if (method === "CANCEL") lines.push("STATUS:CANCELLED");
  if (e.comment) lines.push(`COMMENT:${esc(e.comment)}`);
  if (method !== "CANCEL") lines.push(...attachLines(e.attach));
  if (e.organizer) lines.push(`ORGANIZER${cn(e.organizer.name)}:mailto:${e.organizer.email}`);
  for (const a of e.attendees) lines.push(`ATTENDEE${cn(a.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=${a.partstat}${method === "REQUEST" ? ";RSVP=TRUE" : ""}:mailto:${a.email}`);
  lines.push("END:VEVENT");
  return lines;
}

export function parseItip(text: string): ItipMessage {
  let method: ItipMethod | null = null;
  // Each VEVENT read once, so its ORGANIZER / ATTENDEE / SEQUENCE lines land on that same event.
  const base = icsVevents(text);
  const all: (ItipEvent & { complete: boolean; hasUid: boolean })[] = [];
  let ev: (typeof all)[number] | undefined;
  let i = -1;
  let depth = 0; // inside a nested component (an EMAIL VALARM has ATTENDEE lines that are not guests)
  for (const raw of unfold(text)) {
    const { name, params, value } = parseLine(raw);
    if (name === "METHOD") { const m = value.trim().toUpperCase(); if (m === "REQUEST" || m === "REPLY" || m === "CANCEL" || m === "COUNTER" || m === "DECLINECOUNTER") method = m; continue; }
    if (name === "BEGIN" && value.toUpperCase() === "VEVENT") {
      const b = base[++i];
      ev = b ? { ...b.event, complete: b.complete, hasUid: b.hasUid, sequence: 0, organizer: null, attendees: [] } : undefined;
      if (ev) all.push(ev);
      depth = 0;
      continue;
    }
    if (name === "END" && value.toUpperCase() === "VEVENT") { ev = undefined; depth = 0; continue; }
    if (!ev) continue;
    if (name === "BEGIN") { depth++; continue; }
    if (name === "END") { if (depth > 0) depth--; continue; }
    if (depth > 0) continue;
    const cnName = params.CN?.replace(/^"|"$/g, "") || undefined;
    if (name === "SEQUENCE") ev.sequence = Number(value) || 0;
    else if (name === "COMMENT") ev.comment = unesc(value).slice(0, 1000);
    else if (name === "ORGANIZER") ev.organizer = { email: mailto(value), name: cnName };
    else if (name === "ATTENDEE") {
      const ps = (params.PARTSTAT ?? "NEEDS-ACTION").toUpperCase();
      ev.attendees.push({ email: mailto(value), name: cnName, partstat: (["ACCEPTED", "DECLINED", "TENTATIVE"].includes(ps) ? ps : "NEEDS-ACTION") as PartStat });
    }
  }
  // A REPLY needs only its UID and the answering ATTENDEE (RFC 5546 3.2.3): no SUMMARY or DTSTART required.
  const events = all.filter((e) => e.complete || (method === "REPLY" && e.hasUid)).map(({ complete: _c, hasUid: _h, ...e }) => e);
  return { method, events };
}

/**
 * LDIF address books (Thunderbird, many directories): records separated by blank lines,
 * "attr: value" or "attr:: base64", continuation lines start with a space.
 */
export function parseLdif(text: string): CardContact[] {
  const out: CardContact[] = [];
  const records = text.replace(/\r\n?/g, "\n").replace(/\n /g, "").split(/\n\s*\n/);
  for (const rec of records) {
    const attrs = new Map<string, string[]>();
    for (const line of rec.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const m = /^([A-Za-z][\w;-]*)(::?)\s?(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1]!.split(";")[0]!.toLowerCase();
      let value = m[3]!;
      if (m[2] === "::") { try { value = Buffer.from(value, "base64").toString("utf8"); } catch { continue; } }
      attrs.set(key, [...(attrs.get(key) ?? []), value.trim()]);
    }
    const one = (...keys: string[]) => keys.map((k) => attrs.get(k)?.[0]).find((v) => v) ?? "";
    const emails = [...(attrs.get("mail") ?? []), ...(attrs.get("mozillasecondemail") ?? [])].map((e) => e.toLowerCase()).filter(Boolean);
    const phones = ["telephonenumber", "mobile", "homephone", "pager"].flatMap((k) => attrs.get(k) ?? []).filter(Boolean);
    const firstName = one("givenname"), lastName = one("sn", "surname");
    const displayName = one("cn", "displayname") || `${firstName} ${lastName}`.trim() || emails[0] || "";
    if (!displayName && !emails.length) continue;
    out.push({
      firstName, lastName, displayName, emails: [...new Set(emails)].slice(0, 20), phones: phones.slice(0, 20),
      company: one("o", "company") || null, jobTitle: one("title") || null,
      address: [one("street", "postaladdress", "mozillaworkstreet2"), one("l", "locality"), one("st"), one("postalcode"), one("c")].filter(Boolean).join(", ") || null,
      birthday: null, notes: one("description") || null, groups: [],
    });
  }
  return out;
}
