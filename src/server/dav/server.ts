/**
 * CalDAV (RFC 4791) and CardDAV (RFC 6352) for phones and desktop apps (iOS / macOS Calendar and
 * Contacts, Thunderbird, DAVx⁵ on Android, Outlook with CalDAV add-ins). Served by services/dav.
 *
 *   /dav/                                      service root (current-user-principal)
 *   /dav/principals/<userId>/                  the signed-in person
 *   /dav/calendars/<userId>/                   their calendars: own, shared with them (view / edit), group calendars
 *   /dav/calendars/<userId>/<calendarId>/<name>.ics
 *   /dav/addressbooks/<userId>/personal/       their contacts (read-write; deleting moves to Trash)
 *   /dav/addressbooks/<userId>/directory/      the organization's people, groups and shared mailboxes (read-only)
 *
 * Sign-in is HTTP Basic with the same rules as mail apps (access/auth.ts): app passwords (required with
 * two-factor), allowed IPs, suspended accounts, throttling. Permissions are the web app's: calendar
 * sharing levels, only the owner invites guests. Events with guests created on a device are sent as
 * invitations by Bishnoi (calendar-auto-schedule).
 *
 * Sync: ETags come from a version the database bumps on every change; sync tokens (RFC 6578) and
 * CTags come from dav_changes, filled by triggers, so changes made anywhere reach devices.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import type { Attendee } from "../db/schema";
import { authenticateClient, ClientAuthError, clientCredentialStamp, type ClientUser } from "../access/auth";
import { appHidden } from "../mail/managed-settings";
import { calendarAccess, sharedWithMe, type CalendarLevel } from "../apps/calendar-sharing";
import { calendarCancellations, deleteEvent, primaryMailbox, respondFromEvent, scheduleReminder } from "../apps/calendar-service";
import { isOverrideOf, overrideUid, seriesOfOverride } from "../apps/recurrence";
import { ensureDefaultCalendar } from "../apps/routes";
import { enqueue } from "../platform/jobs";
import { regionFor } from "../settings/preferences";
import type { CardContact } from "../apps/formats";
import { readCalendarObject, writeCalendarObject, type DeviceEvent } from "./ical";
import { readCard, writeCard } from "./vcard";
import { answer, child, davError, descendants, elements, multistatus, nameOf, NS, parseXml, pn, propRequest, xmlEscape, type MultiResponse, type PropName, type PropRequest, type PropValue } from "./xml";
import { mailboxAddressSet } from "../mail/domain-alias";
import { bookResources as bookRooms } from "../apps/resources";
import { davAttachments } from "../apps/event-attachments";
import { AppError } from "../platform/errors";

export const BASE = "/dav";
const MAX_BODY = 4 * 1024 * 1024;
const MAX_RESOURCE = 1024 * 1024;

export type DavRequest = { method: string; path: string; headers: Record<string, string | undefined>; body: Buffer; ip: string | null };
export type DavResponse = { status: number; headers?: Record<string, string>; body?: string };

class DavError extends Error {
  constructor(readonly status: number, message: string, readonly xml?: string) { super(message); }
}
const XML = { "Content-Type": "application/xml; charset=utf-8" };
const DAV_HEADER = "1, 3, access-control, calendar-access, addressbook, calendar-auto-schedule";
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR";

// ---------------------------------------------------------------- authentication

const authCache = new Map<string, { user: ClientUser; until: number; stamp: string }>();
/**
 * Devices send credentials with every request: a successful sign-in is remembered for 5 minutes, but every request
 * still compares the account's credential stamp (access/auth.ts), so a revoked app password, a new password or a
 * suspension takes effect at once.
 */
async function authenticate(req: DavRequest): Promise<ClientUser> {
  const h = req.headers.authorization ?? "";
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(h);
  if (!m) throw new DavError(401, "Sign in with your email address and an app password");
  const key = createHash("sha256").update(`${req.ip ?? ""}\0${m[1]}`).digest("hex");
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 0) throw new DavError(401, "Sign in with your email address and an app password");
  const password = decoded.slice(i + 1);
  const hit = authCache.get(key);
  if (hit && hit.until > Date.now() && (await clientCredentialStamp(hit.user.userId, password)) === hit.stamp) return hit.user;
  authCache.delete(key);
  try {
    const user = await authenticateClient(decoded.slice(0, i), password, "dav", req.ip);
    const stamp = await clientCredentialStamp(user.userId, password);
    if (stamp) {
      if (authCache.size > 5000) authCache.clear();
      authCache.set(key, { user, until: Date.now() + 5 * 60_000, stamp });
    }
    return user;
  } catch (e) {
    if (e instanceof ClientAuthError) throw new DavError(401, e.message);
    throw e;
  }
}
/** Tests: forget remembered sign-ins. */
export const clearDavAuthCache = () => authCache.clear();

// ---------------------------------------------------------------- paths

type Target =
  | { kind: "root" }
  | { kind: "principal" }
  | { kind: "calendarHome" }
  | { kind: "calendar"; calendarId: string }
  | { kind: "event"; calendarId: string; name: string }
  | { kind: "bookHome" }
  | { kind: "book"; book: "personal" | "directory" }
  | { kind: "card"; book: "personal" | "directory"; name: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validName = (n: string) => n.length > 0 && n.length <= 200 && !/[/\\\u0000-\u001f]/.test(n) && n !== "." && n !== "..";

function route(path: string, userId: string): Target {
  let p = path.split("?")[0]!;
  if (!p.startsWith(BASE)) throw new DavError(404, "Not found");
  p = p.slice(BASE.length);
  const seg = p.split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { throw new DavError(400, "Bad path"); } });
  if (!seg.length) return { kind: "root" };
  const [top, owner, a, b, ...rest] = seg;
  if (rest.length) throw new DavError(404, "Not found");
  if (owner !== undefined && owner !== userId) throw new DavError(404, "Not found");
  if (top === "principals" && owner && !a) return { kind: "principal" };
  if (top === "calendars" && owner) {
    if (!a) return { kind: "calendarHome" };
    if (!validName(a)) throw new DavError(404, "Not found");
    if (!b) return { kind: "calendar", calendarId: UUID.test(a) ? a.toLowerCase() : a };
    if (!validName(b)) throw new DavError(404, "Not found");
    return { kind: "event", calendarId: UUID.test(a) ? a.toLowerCase() : a, name: b };
  }
  if (top === "addressbooks" && owner) {
    if (!a) return { kind: "bookHome" };
    if (a !== "personal" && a !== "directory") throw new DavError(404, "Not found");
    if (!b) return { kind: "book", book: a };
    if (!validName(b)) throw new DavError(404, "Not found");
    return { kind: "card", book: a, name: b };
  }
  throw new DavError(404, "Not found");
}

const enc = (s: string) => encodeURIComponent(s);
const href = {
  principal: (u: string) => `${BASE}/principals/${u}/`,
  calendarHome: (u: string) => `${BASE}/calendars/${u}/`,
  calendar: (u: string, c: string) => `${BASE}/calendars/${u}/${enc(c)}/`,
  event: (u: string, c: string, n: string) => `${BASE}/calendars/${u}/${enc(c)}/${enc(n)}`,
  bookHome: (u: string) => `${BASE}/addressbooks/${u}/`,
  book: (u: string, b: string) => `${BASE}/addressbooks/${u}/${enc(b)}/`,
  card: (u: string, b: string, n: string) => `${BASE}/addressbooks/${u}/${enc(b)}/${enc(n)}`,
};

// ---------------------------------------------------------------- sync tokens

const TOKEN_PREFIX = "urn:relaymail:sync:";
/**
 * The collection's sync token / CTag: its latest change number (an index lookup). Numbers are taken when a
 * transaction writes, not when it commits, so a change committing after a later-numbered one could in principle be
 * missed until the next full sync; writes to one collection are short, and a monotonic token that never stalls
 * behind unrelated long transactions matters more (an earlier "settled rows only" variant could go backwards).
 */
async function collectionSeq(collection: string): Promise<number> {
  const r = await getDb().execute<{ seq: string | null }>(sql`select max(seq) as seq from dav_changes where collection = ${collection}`);
  return Number(r.rows[0]?.seq ?? 0);
}
const syncToken = (seq: number) => `${TOKEN_PREFIX}${seq}`;
async function syncFloor(): Promise<number> {
  const r = await getDb().query.davSyncState.findFirst();
  return r?.floor ?? 0;
}
const MAX_SYNC_CHANGES = 10_000;
/** Changes to a collection after a sync token: the latest state of each resource name (one more than the limit means "too many"). */
async function changesSince(collection: string, seq: number) {
  const r = await getDb().execute<{ name: string; deleted: boolean }>(sql`
    select distinct on (name) name, deleted from dav_changes where collection = ${collection} and seq > ${seq} order by name, seq desc limit ${MAX_SYNC_CHANGES + 1}`);
  return r.rows;
}

/** Maintenance: forget changes older than 90 days (keeping each collection's latest); older tokens then ask for a full sync. */
export async function pruneDavChanges() {
  const db = getDb();
  const r = await db.execute<{ max: string | null }>(sql`
    with gone as (
      delete from dav_changes c where c.created_at < now() - interval '90 days'
        and exists (select 1 from dav_changes n where n.collection = c.collection and n.seq > c.seq)
      returning seq)
    select max(seq) as max from gone`);
  const max = Number(r.rows[0]?.max ?? 0);
  if (max) await db.insert(schema.davSyncState).values({ id: 1, floor: max }).onConflictDoUpdate({ target: schema.davSyncState.id, set: { floor: sql`greatest(${schema.davSyncState.floor}, ${max})` } });
}

// ---------------------------------------------------------------- calendars

type Cal = { calendar: typeof schema.calendars.$inferSelect; level: CalendarLevel; ownerName?: string };
const writable = (l: CalendarLevel) => l === "owner" || l === "edit";

async function calendarsOf(userId: string): Promise<Cal[]> {
  const own = await ensureDefaultCalendar(userId);
  const shared = (await sharedWithMe(userId)).filter((s) => s.permission !== "free_busy");
  return [...own.map((calendar) => ({ calendar, level: "owner" as const })), ...shared.map((s) => ({ calendar: s.calendar, level: s.permission as CalendarLevel, ownerName: s.ownerName }))];
}

/** A calendar's URL segment: the name a device gave it, else its id. */
const segOf = (c: { id: string; davSlug: string | null }) => c.davSlug ?? c.id;

/** The calendar at a URL segment (an id, or the name a device chose for a calendar it created). */
async function calendarOf(userId: string, seg: string): Promise<Cal> {
  try {
    // A name the device chose comes first: iPhone, Mac and DAVx5 pick UUIDs for calendars they create.
    const own = await getDb().query.calendars.findFirst({ where: and(eq(schema.calendars.userId, userId), eq(schema.calendars.davSlug, seg)) });
    if (!own && !UUID.test(seg)) throw new DavError(404, "Not found");
    const calendarId = own ? own.id : seg;
    const a = await calendarAccess(userId, calendarId);
    if (a.level === "free_busy") throw new DavError(404, "Not found");
    return a;
  } catch (e) {
    if (e instanceof DavError) throw e;
    throw new DavError(404, "Not found");
  }
}

type EventRow = typeof schema.events.$inferSelect;
const eventName = (e: Pick<EventRow, "id" | "davName">) => e.davName ?? `${e.id}.ics`;
const etagOf = (r: { id: string; davVersion: number }) => `"${r.davVersion}-${r.id}"`;

async function findEvent(calendarId: string, name: string) {
  const byId = /^([0-9a-f-]{36})\.ics$/i.exec(name)?.[1];
  return getDb().query.events.findFirst({ where: and(eq(schema.events.calendarId, calendarId),
    byId ? or(eq(schema.events.davName, name), and(isNull(schema.events.davName), eq(schema.events.id, byId.toLowerCase()))) : eq(schema.events.davName, name)) });
}

const ownerCache = new Map<string, { email: string; name: string } | null>();
async function calendarOwner(cal: typeof schema.calendars.$inferSelect) {
  if (!cal.userId) return null;
  if (!ownerCache.has(cal.userId)) {
    const mb = await primaryMailbox(cal.userId);
    ownerCache.set(cal.userId, mb ? { email: mb.address, name: mb.displayName } : null);
    if (ownerCache.size > 1000) ownerCache.clear();
  }
  return ownerCache.get(cal.userId)!;
}

async function eventText(e: EventRow, cal: typeof schema.calendars.$inferSelect): Promise<string> {
  if (e.davRaw && e.davRawVersion === e.davVersion) return e.davRaw;
  // Files on the event (apps/event-attachments.ts) go as ATTACH links; a device's own text is served as it sent it.
  return writeCalendarObject(e, await calendarOwner(cal), await davAttachments(e));
}

// ---------------------------------------------------------------- address books

type ContactRow = typeof schema.contacts.$inferSelect;
const cardName = (c: Pick<ContactRow, "id" | "davName">) => c.davName ?? `${c.id}.vcf`;
const bookCollection = (userId: string) => `ab:${userId}`;
const toCard = (c: ContactRow): CardContact => ({ firstName: c.firstName, lastName: c.lastName, displayName: c.displayName, emails: c.emails, phones: c.phones,
  company: c.company, jobTitle: c.jobTitle, address: c.address, birthday: c.birthday, notes: c.notes, groups: c.groups });
const contactText = (c: ContactRow) => (c.davRaw && c.davRawVersion === c.davVersion ? c.davRaw : writeCard(toCard(c), c.uid ?? c.id, c.updatedAt));

async function findContact(userId: string, name: string) {
  const byId = /^([0-9a-f-]{36})\.vcf$/i.exec(name)?.[1];
  return getDb().query.contacts.findFirst({ where: and(eq(schema.contacts.ownerUserId, userId), isNull(schema.contacts.deletedAt),
    byId ? or(eq(schema.contacts.davName, name), and(isNull(schema.contacts.davName), eq(schema.contacts.id, byId.toLowerCase()))) : eq(schema.contacts.davName, name)) });
}
const findResource = (collection: string, name: string) =>
  getDb().query.davResources.findFirst({ where: and(eq(schema.davResources.collection, collection), eq(schema.davResources.name, name)) });

type Card = { name: string; etag: string; text: string };
const hashTag = (s: string) => `"${createHash("sha256").update(s).digest("base64url").slice(0, 22)}"`;

/** The organization directory as vCards: people, groups, shared mailboxes, and organization-wide contacts. */
async function directoryCards(user: ClientUser): Promise<Card[]> {
  const db = getDb();
  const people = await db.select({ id: schema.users.id, name: schema.users.displayName, email: schema.mailboxes.address })
    .from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.users.id), eq(schema.mailboxAccess.permission, "owner")))
    .innerJoin(schema.mailboxes, and(eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
    .where(and(eq(schema.orgMembers.orgId, user.orgId), eq(schema.orgMembers.status, "active")));
  const groups = await db.select({ id: schema.mailGroups.id, name: schema.mailGroups.name, email: schema.mailGroups.address }).from(schema.mailGroups).where(eq(schema.mailGroups.orgId, user.orgId));
  const shared = await db.select({ id: schema.mailboxes.id, name: schema.mailboxes.displayName, email: schema.mailboxes.address }).from(schema.mailboxes)
    .where(and(eq(schema.mailboxes.orgId, user.orgId), eq(schema.mailboxes.kind, "shared"), isNull(schema.mailboxes.disabledAt)));
  const orgContacts = await db.select().from(schema.contacts).where(and(eq(schema.contacts.orgId, user.orgId), isNull(schema.contacts.ownerUserId), isNull(schema.contacts.deletedAt)));
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, user.orgId) });
  const simple = (kind: string, id: string, name: string, email: string): Card => {
    const [first = "", ...rest] = name.split(/\s+/);
    const c: CardContact = { firstName: kind === "person" ? first : "", lastName: kind === "person" ? rest.join(" ") : "", displayName: name || email, emails: [email],
      phones: [], company: org?.name ?? null, jobTitle: null, address: null, birthday: null, notes: null, groups: [] };
    const text = writeCard(c, `${kind}-${id}@relaymail`, new Date(0));
    return { name: `${kind}-${id}.vcf`, etag: hashTag(text), text };
  };
  return [
    ...people.map((p) => simple("person", p.id, p.name, p.email)),
    ...groups.map((g) => simple("group", g.id, g.name, g.email)),
    ...shared.map((s) => simple("shared", s.id, s.name, s.email)),
    ...orgContacts.map((c) => { const text = writeCard(toCard(c), c.uid ?? c.id, c.updatedAt); return { name: `contact-${c.id}.vcf`, etag: hashTag(text), text }; }),
  ];
}
const directoryToken = (cards: Card[]) => `urn:relaymail:dir:${createHash("sha256").update(cards.map((c) => `${c.name}${c.etag}`).sort().join("|")).digest("base64url").slice(0, 22)}`;

// ---------------------------------------------------------------- properties

const P = {
  resourcetype: pn(NS.d, "resourcetype"), displayname: pn(NS.d, "displayname"), getetag: pn(NS.d, "getetag"), getcontenttype: pn(NS.d, "getcontenttype"),
  getcontentlength: pn(NS.d, "getcontentlength"), currentUserPrincipal: pn(NS.d, "current-user-principal"), principalUrl: pn(NS.d, "principal-URL"),
  owner: pn(NS.d, "owner"), syncToken: pn(NS.d, "sync-token"), privileges: pn(NS.d, "current-user-privilege-set"), reports: pn(NS.d, "supported-report-set"),
  principalCollections: pn(NS.d, "principal-collection-set"),
  calendarHome: pn(NS.c, "calendar-home-set"), userAddresses: pn(NS.c, "calendar-user-address-set"), components: pn(NS.c, "supported-calendar-component-set"),
  calendarDescription: pn(NS.c, "calendar-description"), calendarData: pn(NS.c, "calendar-data"), scheduleTransp: pn(NS.c, "schedule-calendar-transp"),
  calendarUserType: pn(NS.c, "calendar-user-type"),
  bookHome: pn(NS.card, "addressbook-home-set"), addressData: pn(NS.card, "address-data"), bookDescription: pn(NS.card, "addressbook-description"),
  supportedAddressData: pn(NS.card, "supported-address-data"),
  ctag: pn(NS.cs, "getctag"), color: pn(NS.ical, "calendar-color"), order: pn(NS.ical, "calendar-order"),
};
const hrefXml = (h: string) => `<d:href>${xmlEscape(h)}</d:href>`;
const privs = (write: boolean) => `<d:privilege><d:read/></d:privilege>${write ? "<d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege><d:privilege><d:write-properties/></d:privilege>" : ""}<d:privilege><d:read-current-user-privilege-set/></d:privilege>`;
const reportSet = (names: [string, string][]) => names.map(([p, n]) => `<d:supported-report><d:report><${p}:${n}/></d:report></d:supported-report>`).join("");
const COLLECTION_DEFAULTS = [P.resourcetype, P.displayname, P.owner, P.currentUserPrincipal, P.syncToken, P.ctag, P.privileges];

function commonProps(user: ClientUser): Record<PropName, PropValue> {
  return { [P.currentUserPrincipal]: hrefXml(href.principal(user.userId)), [P.principalUrl]: hrefXml(href.principal(user.userId)), [P.owner]: hrefXml(href.principal(user.userId)),
    [P.principalCollections]: hrefXml(`${BASE}/principals/`) };
}

async function principalProps(user: ClientUser): Promise<Record<PropName, PropValue>> {
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, user.mailboxId) });
  const addresses = [...new Set([user.email, ...(mb ? await mailboxAddressSet(mb) : [])].map((a) => a.toLowerCase()))];
  return { ...commonProps(user), [P.resourcetype]: "<d:principal/>", [P.displayname]: xmlEscape(user.displayName || user.email),
    [P.calendarHome]: hrefXml(href.calendarHome(user.userId)), [P.bookHome]: hrefXml(href.bookHome(user.userId)),
    [P.userAddresses]: addresses.map((a) => hrefXml(`mailto:${a}`)).join(""), [P.calendarUserType]: "INDIVIDUAL",
    [P.privileges]: privs(false) };
}

async function calendarProps(user: ClientUser, c: Cal): Promise<Record<PropName, PropValue>> {
  const seq = await collectionSeq(`cal:${c.calendar.id}`);
  const name = c.ownerName && c.level !== "owner" ? `${c.calendar.name} (${c.ownerName})` : c.calendar.name;
  return { ...commonProps(user), [P.resourcetype]: "<d:collection/><c:calendar/>", [P.displayname]: xmlEscape(name),
    [P.components]: `<c:comp name="VEVENT"/>`, [P.color]: xmlEscape(`${c.calendar.color}FF`), [P.order]: c.calendar.isDefault ? "0" : "1",
    [P.calendarDescription]: "", [P.scheduleTransp]: "<c:opaque/>",
    [P.ctag]: xmlEscape(String(seq)), [P.syncToken]: xmlEscape(syncToken(seq)), [P.privileges]: privs(writable(c.level)),
    [P.reports]: reportSet([["c", "calendar-multiget"], ["c", "calendar-query"], ["d", "sync-collection"]]) };
}

async function bookProps(user: ClientUser, book: "personal" | "directory"): Promise<Record<PropName, PropValue>> {
  const token = book === "personal" ? syncToken(await collectionSeq(bookCollection(user.userId))) : directoryToken(await directoryCards(user));
  return { ...commonProps(user), [P.resourcetype]: "<d:collection/><card:addressbook/>",
    [P.displayname]: book === "personal" ? "Contacts" : "Organization directory",
    [P.bookDescription]: book === "personal" ? "Your Bishnoi contacts" : "People, groups and shared mailboxes in your organization",
    [P.supportedAddressData]: `<card:address-data-type content-type="text/vcard" version="3.0"/>`,
    [P.ctag]: xmlEscape(token), [P.syncToken]: xmlEscape(token), [P.privileges]: privs(book === "personal"),
    [P.reports]: reportSet([["card", "addressbook-multiget"], ["card", "addressbook-query"], ["d", "sync-collection"]]) };
}

const homeProps = (user: ClientUser, kind: "calendarHome" | "bookHome"): Record<PropName, PropValue> =>
  ({ ...commonProps(user), [P.resourcetype]: "<d:collection/>", [P.displayname]: kind === "calendarHome" ? "Calendars" : "Address books", [P.privileges]: privs(false) });

function resourceProps(etag: string, type: string, length: number, data?: { name: PropName; text: string }): Record<PropName, PropValue> {
  return { [P.resourcetype]: "", [P.getetag]: xmlEscape(etag), [P.getcontenttype]: type, [P.getcontentlength]: String(length),
    ...(data ? { [data.name]: xmlEscape(data.text) } : {}) };
}
const ICS_TYPE = "text/calendar; charset=utf-8; component=vevent";
const VCF_TYPE = "text/vcard; charset=utf-8";

// ---------------------------------------------------------------- listing resources

type Resource = { href: string; etag: string; type: string; text: () => Promise<string>; start?: Date; end?: Date; recurring?: boolean };

async function calendarResources(user: ClientUser, c: Cal, names?: string[]): Promise<Resource[]> {
  const E = schema.events;
  // Named resources (a multiget, one GET): only those rows, and the series of any changed occurrence among them.
  const byName = names && names.length <= 1000;
  let rows = await getDb().select().from(E).where(byName
    ? and(eq(E.calendarId, c.calendar.id), or(inArray(E.davName, names.length ? names : [""]), and(isNull(E.davName), inArray(sql`${E.id}::text || '.ics'`, names.length ? names : [""]))))
    : eq(E.calendarId, c.calendar.id));
  if (byName) {
    const seriesUids = [...new Set(rows.map((e) => seriesOfOverride(e.uid) ?? "").filter(Boolean))];
    if (seriesUids.length) rows = [...new Map([...rows, ...(await getDb().select().from(E).where(and(eq(E.calendarId, c.calendar.id), inArray(E.uid, seriesUids))))].map((e) => [e.id, e])).values()];
  }
  const wanted = names ? new Set(names) : null;
  // A changed occurrence the device sent inside its series' text (savedOverrides) is in that text when we serve it
  // back: listed on its own as well, the device would show it twice.
  const rawSeries = new Set(rows.filter((e) => e.rrule && e.davRaw && e.davRawVersion === e.davVersion).map((e) => e.uid));
  const coveredBySeries = (e: EventRow) => { const s = seriesOfOverride(e.uid); return Boolean(s) && !e.rrule && rawSeries.has(s!); };
  return rows.filter((e) => !coveredBySeries(e) && (!wanted || wanted.has(eventName(e)))).map((e) => ({
    href: href.event(user.userId, segOf(c.calendar), eventName(e)), etag: etagOf(e), type: ICS_TYPE, text: () => eventText(e, c.calendar),
    start: e.startsAt, end: e.endsAt, recurring: Boolean(e.rrule),
  }));
}

async function bookResources(user: ClientUser, book: "personal" | "directory", names?: string[]): Promise<Resource[]> {
  const wanted = names ? new Set(names) : null;
  if (book === "directory") {
    return (await directoryCards(user)).filter((c) => !wanted || wanted.has(c.name))
      .map((c) => ({ href: href.card(user.userId, "directory", c.name), etag: c.etag, type: VCF_TYPE, text: async () => c.text }));
  }
  const contacts = await getDb().select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, user.userId), isNull(schema.contacts.deletedAt)));
  const others = await getDb().select().from(schema.davResources).where(eq(schema.davResources.collection, bookCollection(user.userId)));
  return [
    ...contacts.filter((c) => !wanted || wanted.has(cardName(c))).map((c) => ({ href: href.card(user.userId, "personal", cardName(c)), etag: etagOf(c), type: VCF_TYPE, text: async () => contactText(c) })),
    ...others.filter((r) => !wanted || wanted.has(r.name)).map((r) => ({ href: href.card(user.userId, "personal", r.name), etag: etagOf(r), type: VCF_TYPE, text: async () => r.raw })),
  ];
}

async function resourceResponse(r: Resource, req: PropRequest, dataProp: PropName): Promise<MultiResponse> {
  const wantsData = !req.all && req.names.includes(dataProp);
  // The text is made (or read) only when asked for: its data, or its length. A PROPFIND for ETags alone, the
  // usual device poll, then costs no serializing of every event.
  const text = wantsData || (!req.all && req.names.includes(P.getcontentlength)) ? await r.text() : "";
  return answer(r.href, req, resourceProps(r.etag, r.type, Buffer.byteLength(text), wantsData ? { name: dataProp, text } : undefined), [P.getetag, P.getcontenttype, P.resourcetype]);
}

// ---------------------------------------------------------------- PROPFIND

async function propfind(user: ClientUser, t: Target, req: DavRequest): Promise<DavResponse> {
  const depth = (req.headers.depth ?? "1").toLowerCase();
  if (depth === "infinity") throw new DavError(403, "Depth: infinity isn't supported", davError(NS.d, "propfind-finite-depth"));
  const deep = depth === "1";
  const pr = propRequest(parseBody(req));
  const out: MultiResponse[] = [];
  const add = (h: string, values: Record<PropName, PropValue>, defaults = COLLECTION_DEFAULTS) => out.push(answer(h, pr, values, defaults));
  switch (t.kind) {
    case "root":
      add(`${BASE}/`, { ...commonProps(user), [P.resourcetype]: "<d:collection/>" });
      if (deep) add(href.principal(user.userId), await principalProps(user), [P.resourcetype, P.displayname, P.calendarHome, P.bookHome]);
      break;
    case "principal":
      add(href.principal(user.userId), await principalProps(user), [P.resourcetype, P.displayname, P.calendarHome, P.bookHome, P.userAddresses]);
      break;
    case "calendarHome": {
      add(href.calendarHome(user.userId), homeProps(user, "calendarHome"));
      if (deep) for (const c of await calendarsOf(user.userId)) add(href.calendar(user.userId, segOf(c.calendar)), await calendarProps(user, c));
      break;
    }
    case "calendar": {
      const c = await calendarOf(user.userId, t.calendarId);
      add(href.calendar(user.userId, segOf(c.calendar)), await calendarProps(user, c));
      if (deep) for (const r of await calendarResources(user, c)) out.push(await resourceResponse(r, pr, P.calendarData));
      break;
    }
    case "event": {
      const c = await calendarOf(user.userId, t.calendarId);
      const [r] = await calendarResources(user, c, [t.name]);
      if (!r) throw new DavError(404, "Not found");
      out.push(await resourceResponse(r, pr, P.calendarData));
      break;
    }
    case "bookHome":
      add(href.bookHome(user.userId), homeProps(user, "bookHome"));
      if (deep) for (const b of ["personal", "directory"] as const) add(href.book(user.userId, b), await bookProps(user, b));
      break;
    case "book":
      add(href.book(user.userId, t.book), await bookProps(user, t.book));
      if (deep) for (const r of await bookResources(user, t.book)) out.push(await resourceResponse(r, pr, P.addressData));
      break;
    case "card": {
      const [r] = await bookResources(user, t.book, [t.name]);
      if (!r) throw new DavError(404, "Not found");
      out.push(await resourceResponse(r, pr, P.addressData));
      break;
    }
  }
  return { status: 207, headers: XML, body: multistatus(out) };
}

function parseBody(req: DavRequest): Element | null {
  try { return parseXml(req.body.toString("utf8")); } catch (e) { throw new DavError(400, (e as Error).message); }
}

// ---------------------------------------------------------------- REPORT

/** Hrefs in a multiget, as resource names inside the collection at `collectionHref`. */
function hrefNames(root: Element, collectionHref: string): string[] {
  return descendants(root, NS.d, "href").map((h) => (h.textContent ?? "").trim()).map((h) => {
    const path = h.replace(/^https?:\/\/[^/]+/i, "");
    if (!path.startsWith(collectionHref)) return "";
    try { return decodeURIComponent(path.slice(collectionHref.length)); } catch { return ""; }
  }).filter(validName);
}

/** calendar-query: the VEVENT time-range filter, if any. */
function timeRange(root: Element): { start: Date | null; end: Date | null } | null {
  const tr = descendants(root, NS.c, "time-range")[0];
  if (!tr) return null;
  const d = (v: string | null) => {
    const m = v && /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(v);
    return m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) : null;
  };
  return { start: d(tr.getAttribute("start")), end: d(tr.getAttribute("end")) };
}

async function report(user: ClientUser, t: Target, req: DavRequest): Promise<DavResponse> {
  const root = parseBody(req);
  if (!root) throw new DavError(400, "Empty REPORT");
  const kind = nameOf(root);
  const pr = propRequest(root);
  const isCal = t.kind === "calendar";
  if (t.kind !== "calendar" && t.kind !== "book") throw new DavError(403, "Unsupported report on this resource", davError(NS.d, "supported-report"));
  const dataProp = isCal ? P.calendarData : P.addressData;
  const cal = isCal ? await calendarOf(user.userId, t.calendarId) : null;
  const collectionHref = cal ? href.calendar(user.userId, segOf(cal.calendar)) : href.book(user.userId, (t as { book: string }).book);
  const resources = (names?: string[]) => (cal ? calendarResources(user, cal, names) : bookResources(user, (t as { book: "personal" | "directory" }).book, names));

  if (kind === pn(NS.c, "calendar-multiget") || kind === pn(NS.card, "addressbook-multiget")) {
    const names = hrefNames(root, collectionHref);
    const found = await resources(names);
    const out: MultiResponse[] = [];
    for (const r of found) out.push(await resourceResponse(r, pr, dataProp));
    const have = new Set(found.map((r) => r.href));
    for (const n of names) { const h = cal ? href.event(user.userId, segOf(cal.calendar), n) : href.card(user.userId, (t as { book: string }).book, n); if (!have.has(h)) out.push({ href: h, status: 404 }); }
    return { status: 207, headers: XML, body: multistatus(out) };
  }
  if (kind === pn(NS.c, "calendar-query") || kind === pn(NS.card, "addressbook-query")) {
    let list = await resources();
    const range = isCal ? timeRange(root) : null;
    if (range) list = list.filter((r) => r.recurring || ((!range.end || r.start! < range.end) && (!range.start || r.end! > range.start || r.start!.getTime() === r.end!.getTime() && r.start! >= range.start)));
    const out: MultiResponse[] = [];
    for (const r of list) out.push(await resourceResponse(r, pr, dataProp));
    return { status: 207, headers: XML, body: multistatus(out) };
  }
  if (kind === pn(NS.d, "sync-collection")) return syncCollection(user, t, root, pr, resources, dataProp);
  throw new DavError(403, "Unsupported report", davError(NS.d, "supported-report"));
}

async function syncCollection(user: ClientUser, t: Target, root: Element, pr: PropRequest, resources: (names?: string[]) => Promise<Resource[]>, dataProp: PropName): Promise<DavResponse> {
  const given = (child(root, NS.d, "sync-token")?.textContent ?? "").trim();
  const invalid = () => new DavError(403, "The sync token is no longer valid; sync again from the start", davError(NS.d, "valid-sync-token"));
  const out: MultiResponse[] = [];
  if (t.kind === "book" && t.book === "directory") {
    // No change log for the directory: a matching token means no changes, anything else a full listing.
    const list = await resources();
    const token = directoryToken(await directoryCards(user));
    if (given && given !== token) throw invalid();
    if (!given) for (const r of list) out.push(await resourceResponse(r, pr, dataProp));
    return { status: 207, headers: XML, body: multistatus(out, `<d:sync-token>${xmlEscape(token)}</d:sync-token>`) };
  }
  const collection = t.kind === "calendar" ? `cal:${(await calendarOf(user.userId, t.calendarId)).calendar.id}` : bookCollection(user.userId);
  const current = await collectionSeq(collection);
  if (!given) {
    for (const r of await resources()) out.push(await resourceResponse(r, pr, dataProp));
  } else {
    if (!given.startsWith(TOKEN_PREFIX)) throw invalid();
    const seq = Number(given.slice(TOKEN_PREFIX.length));
    if (!Number.isInteger(seq) || seq < 0 || seq > current || (seq < (await syncFloor()) && seq !== current)) throw invalid();
    const changes = await changesSince(collection, seq);
    // Too far behind to list every change: the device starts over with a full sync (RFC 6578 §3.2).
    if (changes.length > MAX_SYNC_CHANGES) throw invalid();
    const live = changes.filter((c) => !c.deleted).map((c) => c.name);
    const found = live.length ? await resources(live) : [];
    const foundNames = new Set(found.map((r) => decodeURIComponent(r.href.slice(r.href.lastIndexOf("/") + 1))));
    for (const r of found) out.push(await resourceResponse(r, pr, dataProp));
    const base = t.kind === "calendar" ? href.calendar(user.userId, t.calendarId) : href.book(user.userId, "personal");
    for (const c of changes) if (c.deleted || !foundNames.has(c.name)) out.push({ href: `${base}${enc(c.name)}`, status: 404 });
  }
  return { status: 207, headers: XML, body: multistatus(out, `<d:sync-token>${xmlEscape(syncToken(current))}</d:sync-token>`) };
}

// ---------------------------------------------------------------- GET / PUT / DELETE

function checkPreconditions(req: DavRequest, etag: string | null) {
  const ifMatch = req.headers["if-match"]?.trim(), ifNone = req.headers["if-none-match"]?.trim();
  if (ifNone === "*" && etag) throw new DavError(412, "The resource already exists");
  if (ifMatch && (!etag || (ifMatch !== "*" && !ifMatch.split(",").map((s) => s.trim()).includes(etag)))) throw new DavError(412, "The resource changed on the server");
}

async function get(user: ClientUser, t: Target, head: boolean): Promise<DavResponse> {
  let r: Resource | undefined;
  if (t.kind === "event") r = (await calendarResources(user, await calendarOf(user.userId, t.calendarId), [t.name]))[0];
  else if (t.kind === "card") r = (await bookResources(user, t.book, [t.name]))[0];
  else return { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: head ? undefined : "Bishnoi CalDAV / CardDAV. Add this address as a CalDAV or CardDAV account in your calendar or contacts app.\n" };
  if (!r) throw new DavError(404, "Not found");
  const text = await r.text();
  return { status: 200, headers: { "Content-Type": r.type, ETag: r.etag, "Content-Length": String(Buffer.byteLength(text)) }, body: head ? undefined : text };
}

function bodyText(req: DavRequest, kind: "calendar" | "card"): string {
  const ct = (req.headers["content-type"] ?? "").toLowerCase();
  const [ns, type, supported] = kind === "calendar" ? [NS.c, /^text\/calendar/, "supported-calendar-data"] : [NS.card, /^text\/(x-)?vcard/, "supported-address-data"];
  if (ct && !type.test(ct)) throw new DavError(415, kind === "calendar" ? "Expected iCalendar" : "Expected a vCard", davError(ns, supported));
  if (req.body.length > MAX_RESOURCE) throw new DavError(413, "This item is too large", davError(ns, "max-resource-size"));
  return req.body.toString("utf8");
}

const STATUS_CHANGES = ["title", "description", "location", "startsAt", "endsAt", "allDay", "rrule"] as const;

async function putEvent(user: ClientUser, t: Extract<Target, { kind: "event" }>, req: DavRequest): Promise<DavResponse> {
  const cal = await calendarOf(user.userId, t.calendarId);
  if (!writable(cal.level)) throw new DavError(403, "You can only view this calendar", davError(NS.d, "need-privileges"));
  const text = bodyText(req, "calendar");
  let ev: DeviceEvent;
  try { ev = readCalendarObject(text, (await regionFor(user.userId)).timeZone); } catch (e) { throw new DavError(400, (e as Error).message, davError(NS.c, "valid-calendar-data")); }
  const db = getDb();
  const existing = await findEvent(cal.calendar.id, t.name);
  checkPreconditions(req, existing ? etagOf(existing) : null);
  const sameUid = await db.query.events.findFirst({ where: and(eq(schema.events.calendarId, cal.calendar.id), eq(schema.events.uid, ev.uid)) });
  if (sameUid && sameUid.id !== existing?.id) throw new DavError(409, "Another item in this calendar has the same UID", davError(NS.c, "no-uid-conflict"));

  // Guests: only the calendar's owner invites, and only as the organizer. Otherwise they're dropped (and the
  // device gets Bishnoi's version back, without them).
  const mine = new Set((await mailboxAddressSet((await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, user.mailboxId) }))!)).map((a) => a.toLowerCase()));
  mine.add(user.email.toLowerCase());
  const canInvite = cal.level === "owner" && cal.calendar.userId === user.userId && (!ev.organizer || mine.has(ev.organizer));
  const attendees: Attendee[] = canInvite ? [...new Map(ev.attendees.filter((a) => !mine.has(a.email)).map((a) => [a.email, a])).values()] : [];
  const keepRaw = canInvite || !ev.attendees.length;
  const base = { title: ev.title, description: ev.description, location: ev.location, startsAt: ev.startsAt, endsAt: ev.endsAt, allDay: ev.allDay, timezone: ev.timezone,
    rrule: ev.rrule, exdates: ev.exdates, reminderMinutes: ev.reminderMinutes, showAs: ev.showAs };
  const dav = { davName: t.name, davRaw: keepRaw ? text : null, davRawVersion: keepRaw ? -1 : null };

  let row: EventRow;
  if (!existing) {
    const list = attendees.map((a) => ({ ...a, status: "needs_action" as const }));
    try {
      [row] = await db.insert(schema.events).values({ calendarId: cal.calendar.id, uid: ev.uid, ...base, attendees: list, ...dav }).returning() as [EventRow];
    } catch (e) {
      // Two PUTs of the same UID (or name) at once: the one that lost the race is told, rather than a server error.
      if (isUniqueViolation(e)) throw new DavError(409, "Another item in this calendar has the same UID", davError(NS.c, "no-uid-conflict"));
      throw e;
    }
    if (list.length) await enqueue("calendar.invite", { eventId: row.id, method: "REQUEST", to: list.map((a) => a.email) });
  } else if (existing.organizer) {
    // An invitation from someone else: the organizer owns the details; the device may change the reminder and how it shows.
    [row] = await db.update(schema.events).set({ reminderMinutes: ev.reminderMinutes, showAs: ev.showAs, davName: t.name, davRaw: null, davRawVersion: null, updatedAt: new Date() })
      .where(eq(schema.events.id, existing.id)).returning() as [EventRow];
    // The person answered on the device (their PARTSTAT changed): reply to the organizer, as the web would.
    const was = existing.attendees.find((a) => mine.has(a.email.toLowerCase()))?.status ?? "needs_action";
    const now = ev.attendees.find((a) => mine.has(a.email.toLowerCase()))?.status;
    if (cal.level === "owner" && now && now !== was && now !== "needs_action") {
      await respondFromEvent(user.userId, existing.id, now).catch((e: unknown) => console.warn("[dav] couldn't send the invitation reply", e));
      return { status: 204 }; // our version (with the response) differs from the device's text: no ETag, so it fetches it
    }
  } else {
    if (!canInvite && existing.attendees.length) throw new DavError(403, "Only the calendar's owner can change events with guests", davError(NS.d, "need-privileges"));
    const prev = new Map(existing.attendees.map((a) => [a.email.toLowerCase(), a]));
    const list = attendees.map((a) => ({ ...a, status: prev.get(a.email)?.status ?? ("needs_action" as const) }));
    const removed = existing.attendees.filter((a) => !list.some((x) => x.email === a.email.toLowerCase())).map((a) => a.email);
    const changed = STATUS_CHANGES.some((k) => String(existing[k] instanceof Date ? (existing[k] as Date).getTime() : existing[k]) !== String(base[k] instanceof Date ? (base[k] as Date).getTime() : base[k]))
      || list.some((a) => !prev.has(a.email));
    // Rooms and equipment move with the event, as on the web: a new time that clashes refuses the change (409).
    const booked = await db.select({ id: schema.resourceBookings.resourceId, orgId: schema.calendarResources.orgId }).from(schema.resourceBookings)
      .innerJoin(schema.calendarResources, eq(schema.calendarResources.id, schema.resourceBookings.resourceId))
      .where(eq(schema.resourceBookings.eventId, existing.id));
    try {
      row = await db.transaction(async (tx) => {
        const [r] = await tx.update(schema.events).set({ ...base, uid: ev.uid, attendees: list, sequence: changed ? existing.sequence + 1 : existing.sequence, ...dav, updatedAt: new Date() })
          .where(eq(schema.events.id, existing.id)).returning() as [EventRow];
        if (booked.length) await bookRooms(tx, booked[0]!.orgId, r, booked.map((b) => b.id));
        return r;
      });
    } catch (e) {
      if (e instanceof AppError && (e.code === "conflict" || e.code === "invalid_input")) throw new DavError(409, e.message);
      if (isUniqueViolation(e)) throw new DavError(409, "Another item in this calendar has the same UID", davError(NS.c, "no-uid-conflict"));
      throw e;
    }
    if (list.length && changed) await enqueue("calendar.invite", { eventId: row.id, method: "REQUEST", to: list.map((a) => a.email) });
    if (removed.length) {
      const snapshot = { ...row, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
      await enqueue("calendar.invite", { method: "CANCEL", to: removed, snapshot, ownerId: user.userId });
    }
  }
  if (!row.organizer) await saveDeviceOverrides(row, ev, existing?.davRaw ? deviceOverrideUids(existing.uid, existing.davRaw, (await regionFor(user.userId)).timeZone) : new Set());
  await scheduleReminder(row);
  // An ETag only when the device's text is what we serve back (RFC 4791 §5.3.4); otherwise it fetches our version.
  const stored = Boolean(row.davRaw) && row.davRawVersion === row.davVersion;
  return { status: existing ? 204 : 201, headers: stored ? { ETag: etagOf(row) } : {} };
}

/** A Postgres unique-index violation (possibly wrapped by the driver). */
function isUniqueViolation(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 5; x = (x as { cause?: unknown }).cause, i++) if ((x as { code?: string }).code === "23505") return true;
  return false;
}

/** The override uids (overrideUid) of the changed dates in a device's earlier text of a series: the ones that device made. */
function deviceOverrideUids(seriesUid: string, raw: string, zone: string): Set<string> {
  try { return new Set(readCalendarObject(raw, zone).overrides.map((o) => overrideUid(seriesUid, o.recurrenceId))); } catch { return new Set(); }
}

/**
 * The single dates a device changed in a series (RECURRENCE-ID overrides) as events of their own, uid
 * overrideUid(series uid, date), the way the web and invitations keep them (the series skips those dates through
 * exdates): the web, free/busy, booking pages, phones and reminders then show the occurrence where it is now.
 * Only overrides this device made (they were in its earlier text, `before`) and no longer sends are removed: a date
 * changed on the web or a phone is its own resource the device never sent back, and stays. Guests aren't invited
 * to them (the series' invitation covers it), but they are listed, as on the series.
 */
async function saveDeviceOverrides(series: EventRow, ev: DeviceEvent, before: Set<string>) {
  const db = getDb();
  const wanted = new Map((series.rrule ? ev.overrides : []).map((o) => [overrideUid(series.uid, o.recurrenceId), o]));
  const uids = [...new Set([...wanted.keys(), ...before])];
  if (!uids.length) return;
  const current = await db.select().from(schema.events).where(and(eq(schema.events.calendarId, series.calendarId), inArray(schema.events.uid, uids)));
  const gone = current.filter((e) => before.has(e.uid) && !wanted.has(e.uid) && !e.organizer);
  if (gone.length) await db.delete(schema.events).where(inArray(schema.events.id, gone.map((e) => e.id)));
  for (const [uid, o] of wanted) {
    const fields = { title: o.title, description: o.description, location: o.location, startsAt: o.startsAt, endsAt: o.endsAt, allDay: o.allDay, timezone: o.timezone,
      showAs: o.showAs, rrule: null, exdates: [], reminderMinutes: series.reminderMinutes, attendees: series.attendees, updatedAt: new Date() };
    const existing = current.find((e) => e.uid === uid);
    if (existing?.organizer) continue; // an organizer's change to that date: theirs
    const [row] = existing
      ? await db.update(schema.events).set(fields).where(eq(schema.events.id, existing.id)).returning()
      : await db.insert(schema.events).values({ ...fields, uid, calendarId: series.calendarId }).onConflictDoNothing().returning();
    if (row) await scheduleReminder(row as EventRow);
  }
}

async function putCard(user: ClientUser, t: Extract<Target, { kind: "card" }>, req: DavRequest): Promise<DavResponse> {
  if (t.book !== "personal") throw new DavError(403, "The organization directory is read-only", davError(NS.d, "need-privileges"));
  const text = bodyText(req, "card");
  let card;
  try { card = readCard(text); } catch (e) { throw new DavError(400, (e as Error).message, davError(NS.card, "valid-address-data")); }
  const db = getDb();
  const collection = bookCollection(user.userId);
  const existing = await findContact(user.userId, t.name);
  const other = existing ? null : await findResource(collection, t.name);
  checkPreconditions(req, existing ? etagOf(existing) : other ? etagOf(other) : null);
  if (card.kind === "other") {
    if (existing) throw new DavError(409, "This item is a contact; it can't become a group");
    const [r] = other
      ? await db.update(schema.davResources).set({ raw: text, uid: card.uid, updatedAt: new Date() }).where(eq(schema.davResources.id, other.id)).returning()
      : await db.insert(schema.davResources).values({ collection, name: t.name, uid: card.uid, raw: text }).returning();
    return { status: other ? 204 : 201, headers: { ETag: etagOf(r!) } };
  }
  if (other) throw new DavError(409, "This item is a group; it can't become a contact");
  const values = { ...card.contact, uid: card.uid, davName: t.name, davRaw: text, davRawVersion: -1 };
  const member = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId) });
  const [row] = existing
    ? await db.update(schema.contacts).set({ ...values, updatedAt: new Date() }).where(eq(schema.contacts.id, existing.id)).returning()
    : await db.insert(schema.contacts).values({ ...values, orgId: member?.orgId ?? user.orgId, ownerUserId: user.userId }).returning();
  return { status: existing ? 204 : 201, headers: { ETag: etagOf(row!) } };
}

async function remove(user: ClientUser, t: Target, req: DavRequest): Promise<DavResponse> {
  if (t.kind === "event") {
    const cal = await calendarOf(user.userId, t.calendarId);
    const e = await findEvent(cal.calendar.id, t.name);
    if (!e) throw new DavError(404, "Not found");
    checkPreconditions(req, etagOf(e));
    try { await deleteEvent(user.userId, e.id, null); } catch (err) { throw new DavError(403, (err as Error).message, davError(NS.d, "need-privileges")); }
    // Its changed dates (saveDeviceOverrides) go with the series; ones from an organizer's invitation stay theirs.
    if (e.rrule) await getDb().delete(schema.events).where(and(eq(schema.events.calendarId, cal.calendar.id), isOverrideOf(e.uid), isNull(schema.events.organizer)));
    return { status: 204 };
  }
  if (t.kind === "card") {
    if (t.book !== "personal") throw new DavError(403, "The organization directory is read-only", davError(NS.d, "need-privileges"));
    const c = await findContact(user.userId, t.name);
    if (c) {
      checkPreconditions(req, etagOf(c));
      // To Trash, like deleting on the web: recoverable for 30 days.
      await getDb().update(schema.contacts).set({ deletedAt: new Date() }).where(eq(schema.contacts.id, c.id));
      return { status: 204 };
    }
    const r = await findResource(bookCollection(user.userId), t.name);
    if (!r) throw new DavError(404, "Not found");
    checkPreconditions(req, etagOf(r));
    await getDb().delete(schema.davResources).where(eq(schema.davResources.id, r.id));
    return { status: 204 };
  }
  if (t.kind === "calendar") {
    const cal = await calendarOf(user.userId, t.calendarId);
    if (cal.level !== "owner" || cal.calendar.userId !== user.userId) throw new DavError(403, "Only the owner can delete a calendar", davError(NS.d, "need-privileges"));
    if (cal.calendar.isDefault) throw new DavError(403, "The default calendar can't be deleted", davError(NS.d, "need-privileges"));
    // Guests of the events organized in it hear they're cancelled, as when it's deleted on the web (after the delete).
    const sendCancellations = await calendarCancellations(user.userId, cal.calendar.id);
    await getDb().delete(schema.calendars).where(eq(schema.calendars.id, cal.calendar.id));
    await sendCancellations();
    return { status: 204 };
  }
  throw new DavError(403, "This can't be deleted", davError(NS.d, "need-privileges"));
}

/** PROPPATCH: a calendar's name and colour (owner only). Everything else is refused per property. */
async function proppatch(user: ClientUser, t: Target, req: DavRequest): Promise<DavResponse> {
  const root = parseBody(req);
  const props = root ? [...descendants(root, NS.d, "set"), ...descendants(root, NS.d, "remove")].flatMap((s) => elements(child(s, NS.d, "prop"))) : [];
  const names = props.map(nameOf);
  const selfHref = t.kind === "calendar" ? href.calendar(user.userId, t.calendarId) : t.kind === "book" ? href.book(user.userId, t.book) : `${BASE}/`;
  if (t.kind === "calendar") {
    const cal = await calendarOf(user.userId, t.calendarId);
    if (cal.level === "owner" && cal.calendar.userId === user.userId) {
      const set: { name?: string; color?: string } = {};
      for (const p of props) {
        const v = (p.textContent ?? "").trim();
        if (nameOf(p) === P.displayname && v) set.name = v.slice(0, 100);
        if (nameOf(p) === P.color && /^#[0-9a-f]{6}/i.test(v)) set.color = v.slice(0, 7).toLowerCase();
      }
      if (Object.keys(set).length) await getDb().update(schema.calendars).set(set).where(eq(schema.calendars.id, cal.calendar.id));
      const ok = names.filter((n) => n === P.displayname || n === P.color);
      return { status: 207, headers: XML, body: multistatus([{ href: selfHref, found: ok.map((n) => ({ name: n, value: "" })), missing: [], forbidden: names.filter((n) => !ok.includes(n)) }]) };
    }
  }
  return { status: 207, headers: XML, body: multistatus([{ href: selfHref, found: [], missing: [], forbidden: names }]) };
}

/** MKCALENDAR (RFC 4791 §5.3.1): a device creates a calendar at a URL of its choosing. */
async function mkcalendar(user: ClientUser, t: Target, req: DavRequest): Promise<DavResponse> {
  if (t.kind !== "calendar") throw new DavError(403, "Calendars can only be created in your calendar home", davError(NS.d, "need-privileges"));
  const taken = await getDb().query.calendars.findFirst({ where: and(eq(schema.calendars.userId, user.userId), eq(schema.calendars.davSlug, t.calendarId)) })
    || (UUID.test(t.calendarId) && await getDb().query.calendars.findFirst({ where: eq(schema.calendars.id, t.calendarId) }));
  if (taken) {
    throw new DavError(405, "Something already exists at this address", davError(NS.d, "resource-must-be-null"));
  }
  const root = parseBody(req);
  const props = root ? descendants(root, NS.d, "prop").flatMap((p) => elements(p)) : [];
  const find = (name: PropName) => (props.find((p) => nameOf(p) === name)?.textContent ?? "").trim();
  const color = find(P.color);
  const comps = props.find((p) => nameOf(p) === P.components);
  if (comps && !descendants(comps, NS.c, "comp").some((c) => c.getAttribute("name")?.toUpperCase() === "VEVENT")) {
    throw new DavError(403, "Bishnoi calendars hold events only", davError(NS.c, "supported-calendar-component"));
  }
  await getDb().insert(schema.calendars).values({ userId: user.userId, name: (find(P.displayname) || "New calendar").slice(0, 100),
    color: /^#[0-9a-f]{6}/i.test(color) ? color.slice(0, 7).toLowerCase() : "#2563eb", davSlug: t.calendarId });
  return { status: 201, headers: { "Cache-Control": "no-store" } };
}

// ---------------------------------------------------------------- dispatch

export async function handleDav(req: DavRequest): Promise<DavResponse> {
  const method = req.method.toUpperCase();
  const path = req.path.split("?")[0]!;
  const base = { DAV: DAV_HEADER, Allow: ALLOW };
  try {
    if (/^\/\.well-known\/(caldav|carddav)\/?$/i.test(path)) return { status: 301, headers: { Location: `${BASE}/` } };
    if (method === "OPTIONS") return { status: 200, headers: { ...base, "Content-Length": "0" } };
    if (path === "/" && method === "PROPFIND") return { status: 301, headers: { Location: `${BASE}/` } };
    if (req.body.length > MAX_BODY) throw new DavError(413, "Request too large");
    const user = await authenticate(req);
    const t = route(path, user.userId);
    // Calendar or Contacts turned off for the person by their mail policy (mail/managed-settings.ts).
    const app = ["calendarHome", "calendar", "event"].includes(t.kind) ? "calendar" as const : ["bookHome", "book", "card"].includes(t.kind) ? "contacts" as const : null;
    if (app && await appHidden(user.userId, app)) throw new DavError(403, "This app is turned off for your account by your administrator", davError(NS.d, "need-privileges"));
    let res: DavResponse;
    switch (method) {
      case "PROPFIND": res = await propfind(user, t, req); break;
      case "REPORT": res = await report(user, t, req); break;
      case "GET": res = await get(user, t, false); break;
      case "HEAD": res = await get(user, t, true); break;
      case "PUT":
        if (t.kind === "event") res = await putEvent(user, t, req);
        else if (t.kind === "card") res = await putCard(user, t, req);
        else throw new DavError(405, "Can't PUT here");
        break;
      case "DELETE": res = await remove(user, t, req); break;
      case "PROPPATCH": res = await proppatch(user, t, req); break;
      case "MKCALENDAR": res = await mkcalendar(user, t, req); break;
      case "MKCOL": throw new DavError(403, "Create address books in Bishnoi on the web", davError(NS.d, "need-privileges"));
      default: throw new DavError(405, "Method not allowed");
    }
    return { ...res, headers: { ...base, ...res.headers } };
  } catch (e) {
    if (e instanceof DavError) {
      const headers: Record<string, string> = { ...base, ...(e.xml ? XML : { "Content-Type": "text/plain; charset=utf-8" }) };
      if (e.status === 401) headers["WWW-Authenticate"] = `Basic realm="Relaymail", charset="UTF-8"`; // kept after the rename: clients keep saved passwords per realm
      return { status: e.status, headers, body: e.xml ?? `${e.message}\n` };
    }
    console.error("[dav] unhandled", e);
    return { status: 500, headers: { ...base, "Content-Type": "text/plain; charset=utf-8" }, body: "Something went wrong\n" };
  }
}

/** For Settings → Mail apps: the address devices use. */
export function davUrl(): string {
  return (process.env.DAV_PUBLIC_URL || `http://localhost:${process.env.DAV_PORT || 5232}${BASE}/`).replace(/\/?$/, "/");
}
