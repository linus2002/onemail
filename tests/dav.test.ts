import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { createEvent, updateEvent, deleteEvent, respondFromEvent } from "@/server/apps/calendar-service";
import { createResource } from "@/server/apps/resources";
import { shareCalendar } from "@/server/apps/calendar-sharing";
import { createAppPassword } from "@/server/access/auth";
import { clearDavAuthCache, handleDav, pruneDavChanges, type DavResponse } from "@/server/dav/server";
import { readCalendarObject, vtimezone, writeCalendarObject } from "@/server/dav/ical";
import { getDb, schema } from "@/server/db";
import { listAccessibleMailboxes } from "@/server/auth/authz";

const PW = "a-very-strong-password";
let ann: string, ben: string, annCal: string, benCal: string;
let annAuth: string, benAuth: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Dav", domain: "dav.test", localPart: "ann", displayName: "Ann Example", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  annCal = (await ensureDefaultCalendar(ann))[0]!.id;
  benCal = (await ensureDefaultCalendar(ben))[0]!.id;
  const app = await createAppPassword(ann, "iPhone");
  annAuth = `Basic ${Buffer.from(`ann@dav.test:${app.password}`).toString("base64")}`;
  benAuth = `Basic ${Buffer.from(`ben@dav.test:${PW}`).toString("base64")}`;
});

const dav = (method: string, path: string, opts: { body?: string; headers?: Record<string, string>; auth?: string | null } = {}): Promise<DavResponse> =>
  handleDav({ method, path, ip: "127.0.0.1", body: Buffer.from(opts.body ?? ""),
    headers: { ...(opts.auth === null ? {} : { authorization: opts.auth ?? annAuth }), ...Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])) } });
const propfind = (path: string, props: string, depth = "0", auth?: string) => dav("PROPFIND", path, { headers: { Depth: depth, "Content-Type": "application/xml" }, auth,
  body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/"><d:prop>${props}</d:prop></d:propfind>` });
const syncReport = (path: string, token: string, auth?: string) => dav("REPORT", path, { auth, headers: { "Content-Type": "application/xml" },
  body: `<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>` });
const tokenOf = (body = "") => /<d:sync-token>([^<]+)<\/d:sync-token>/.exec(body)?.[1] ?? "";

const deviceEvent = (uid: string, summary: string, extra = "") => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iOS 18//EN",
  "BEGIN:VTIMEZONE", "TZID:Europe/Berlin", "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "DTSTART:19810329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "DTSTART:19961027T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE",
  "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20270101T000000Z", "DTSTART;TZID=Europe/Berlin:20270705T093000", "DTEND;TZID=Europe/Berlin:20270705T103000",
  `SUMMARY:${summary}`, "LOCATION:Room \\, 4", "RRULE:FREQ=WEEKLY;COUNT=10", "EXDATE;TZID=Europe/Berlin:20270712T093000", "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC", extra,
  "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT15M", "DESCRIPTION:Reminder", "END:VALARM", "END:VEVENT", "END:VCALENDAR", ""].filter((l, i, a) => l || i === a.length - 1).join("\r\n");

describe("CalDAV sign-in and discovery", () => {
  it("asks for credentials and refuses wrong ones", async () => {
    const r = await dav("PROPFIND", "/dav/", { auth: null });
    expect(r.status).toBe(401);
    expect(r.headers?.["WWW-Authenticate"]).toMatch(/^Basic/);
    expect((await dav("PROPFIND", "/dav/", { auth: `Basic ${Buffer.from("ann@dav.test:wrong").toString("base64")}` })).status).toBe(401);
    expect((await dav("GET", "/.well-known/caldav", { auth: null }))).toMatchObject({ status: 301, headers: { Location: "/dav/" } });
    expect((await dav("OPTIONS", "/dav/", { auth: null })).headers?.DAV).toMatch(/calendar-access.*addressbook/);
  });

  it("leads apps from the root to the calendars and contacts", async () => {
    const root = await propfind("/dav/", "<d:current-user-principal/>");
    expect(root.status).toBe(207);
    expect(root.body).toContain(`<d:current-user-principal><d:href>/dav/principals/${ann}/</d:href>`);
    const p = await propfind(`/dav/principals/${ann}/`, "<c:calendar-home-set/><card:addressbook-home-set/><c:calendar-user-address-set/><d:displayname/>");
    expect(p.body).toContain(`<c:calendar-home-set><d:href>/dav/calendars/${ann}/</d:href>`);
    expect(p.body).toContain(`<card:addressbook-home-set><d:href>/dav/addressbooks/${ann}/</d:href>`);
    expect(p.body).toContain("mailto:ann@dav.test");
    const home = await propfind(`/dav/calendars/${ann}/`, "<d:resourcetype/><d:displayname/><d:sync-token/><cs:getctag/>", "1");
    expect(home.body).toContain(`<d:href>/dav/calendars/${ann}/${annCal}/</d:href>`);
    expect(home.body).toContain("<c:calendar/>");
    // Someone else's paths look like nothing is there.
    expect((await propfind(`/dav/calendars/${ben}/`, "<d:displayname/>", "1")).status).toBe(404);
    expect((await propfind(`/dav/calendars/${ann}/${benCal}/`, "<d:displayname/>")).status).toBe(404);
  });
});

describe("events from devices", () => {
  const path = () => `/dav/calendars/${ann}/${annCal}/ABC-123.ics`;
  let etag = "";

  it("stores a device's event, keeps its text, and maps it for the web calendar", async () => {
    const text = deviceEvent("abc-123@device", "Standup");
    const put = await dav("PUT", path(), { body: text, headers: { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" } });
    expect(put.status).toBe(201);
    etag = put.headers!.ETag!;
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.uid, "abc-123@device") }))!;
    expect(row).toMatchObject({ title: "Standup", location: "Room , 4", timezone: "Europe/Berlin", rrule: "FREQ=WEEKLY;COUNT=10", reminderMinutes: 15, davName: "ABC-123.ics" });
    expect(row.startsAt.toISOString()).toBe("2027-07-05T07:30:00.000Z"); // 09:30 in Berlin, summer time
    expect(row.exdates).toEqual(["2027-07-12T07:30:00.000Z"]);
    const get = await dav("GET", path());
    expect(get.body).toBe(text); // the device's own text, unknown properties included
    expect(get.headers!.ETag).toBe(etag);
    // Creating it again, or changing it from an out-of-date copy, is refused.
    expect((await dav("PUT", path(), { body: text, headers: { "If-None-Match": "*" } })).status).toBe(412);
    expect((await dav("PUT", path(), { body: text, headers: { "If-Match": "\"0-stale\"" } })).status).toBe(412);
    // A second resource with the same UID is a conflict.
    expect((await dav("PUT", `/dav/calendars/${ann}/${annCal}/other.ics`, { body: text })).status).toBe(409);
  });

  it("sends changes made on the web to devices through sync and new ETags", async () => {
    const start = await syncReport(`/dav/calendars/${ann}/${annCal}/`, "");
    expect(start.body).toContain("ABC-123.ics");
    const token = tokenOf(start.body);
    expect(token).toMatch(/^urn:relaymail:sync:\d+$/);
    expect(tokenOf((await syncReport(`/dav/calendars/${ann}/${annCal}/`, token)).body)).toBe(token); // nothing new

    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.uid, "abc-123@device") }))!;
    await updateEvent(ann, row.id, { calendarId: annCal, title: "Standup (moved)", description: "", location: row.location, startsAt: row.startsAt, endsAt: row.endsAt, allDay: false,
      timezone: row.timezone, rrule: row.rrule, reminderMinutes: 15, attendees: [] });
    const changed = await syncReport(`/dav/calendars/${ann}/${annCal}/`, token);
    expect(changed.body).toContain("ABC-123.ics");
    expect(tokenOf(changed.body)).not.toBe(token);
    const get = await dav("GET", path());
    expect(get.headers!.ETag).not.toBe(etag);
    expect(get.body).toContain("SUMMARY:Standup (moved)");
    expect(get.body).toContain("DTSTART;TZID=Europe/Berlin:20270705T093000");
    expect(get.body).toContain("BEGIN:VTIMEZONE");
    expect(get.body).toContain("TRIGGER:-PT15M");
    expect(get.body).toContain("EXDATE;TZID=Europe/Berlin:20270712T093000");

    const t2 = tokenOf(changed.body);
    await deleteEvent(ann, row.id, null);
    const gone = await syncReport(`/dav/calendars/${ann}/${annCal}/`, t2);
    expect(gone.body).toMatch(/ABC-123\.ics<\/d:href><d:status>HTTP\/1\.1 404/);
    expect((await syncReport(`/dav/calendars/${ann}/${annCal}/`, "urn:relaymail:sync:999999999")).status).toBe(403);
  });

  it("answers multiget and time-range queries", async () => {
    await dav("PUT", `/dav/calendars/${ann}/${annCal}/one.ics`, { body: deviceEvent("one@device", "One").replace("RRULE:FREQ=WEEKLY;COUNT=10\r\n", "").replace(/EXDATE[^\r]*\r\n/, "") });
    const multi = await dav("REPORT", `/dav/calendars/${ann}/${annCal}/`, { body: `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>
      <d:href>/dav/calendars/${ann}/${annCal}/one.ics</d:href><d:href>/dav/calendars/${ann}/${annCal}/missing.ics</d:href></c:calendar-multiget>` });
    expect(multi.body).toContain("SUMMARY:One");
    expect(multi.body).toMatch(/missing\.ics<\/d:href><d:status>HTTP\/1\.1 404/);
    const query = (start: string, end: string) => dav("REPORT", `/dav/calendars/${ann}/${annCal}/`, { body: `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop>
      <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>` });
    expect((await query("20270701T000000Z", "20270710T000000Z")).body).toContain("one.ics");
    expect((await query("20280101T000000Z", "20280201T000000Z")).body).not.toContain("one.ics");
  });

  it("invites guests when the owner creates an event with attendees", async () => {
    const withGuests = deviceEvent("meet@device", "Planning", "ORGANIZER;CN=\"Example, Ann\":mailto:ann@dav.test\r\nATTENDEE;CN=Ben;PARTSTAT=NEEDS-ACTION:mailto:ben@dav.test\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:ann@dav.test");
    expect((await dav("PUT", `/dav/calendars/${ann}/${annCal}/meet.ics`, { body: withGuests })).status).toBe(201);
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.uid, "meet@device") }))!;
    expect(row.attendees).toEqual([{ email: "ben@dav.test", name: "Ben", status: "needs_action" }]);
    const jobs = await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "calendar.invite"));
    expect(jobs.some((j) => j.payload.eventId === row.id && j.payload.method === "REQUEST")).toBe(true);
  });

  it("follows calendar sharing: view-only can't write, free/busy isn't listed", async () => {
    await shareCalendar(ann, annCal, { email: "ben@dav.test", permission: "view" });
    const list = await propfind(`/dav/calendars/${ben}/`, "<d:displayname/><d:current-user-privilege-set/>", "1", benAuth);
    expect(list.body).toContain(`/dav/calendars/${ben}/${annCal}/`);
    expect(list.body).toContain("My Calendar (Ann Example)");
    expect((await dav("PUT", `/dav/calendars/${ben}/${annCal}/x.ics`, { body: deviceEvent("x@device", "X"), auth: benAuth })).status).toBe(403);
    expect((await dav("GET", `/dav/calendars/${ben}/${annCal}/one.ics`, { auth: benAuth })).status).toBe(200);
    await shareCalendar(ann, annCal, { email: "ben@dav.test", permission: "free_busy" });
    expect((await propfind(`/dav/calendars/${ben}/`, "<d:displayname/>", "1", benAuth)).body).not.toContain(annCal);
    expect((await dav("GET", `/dav/calendars/${ben}/${annCal}/one.ics`, { auth: benAuth })).status).toBe(404);
  });
});

describe("calendars and invitations from devices", () => {
  it("creates a calendar at the address the device chose, and stores events in it", async () => {
    const mk = await dav("MKCALENDAR", `/dav/calendars/${ann}/work-cal/`, { body: `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>
      <d:displayname>Work</d:displayname><a:calendar-color>#FF2968FF</a:calendar-color><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>` });
    expect(mk.status).toBe(201);
    expect(await getDb().query.calendars.findFirst({ where: and(eq(schema.calendars.userId, ann), eq(schema.calendars.davSlug, "work-cal")) })).toMatchObject({ name: "Work", color: "#ff2968" });
    expect((await dav("MKCALENDAR", `/dav/calendars/${ann}/work-cal/`)).status).toBe(405);
    expect((await propfind(`/dav/calendars/${ann}/`, "<d:displayname/>", "1")).body).toContain(`/dav/calendars/${ann}/work-cal/`);
    expect((await dav("PUT", `/dav/calendars/${ann}/work-cal/w1.ics`, { body: deviceEvent("w1@device", "Sprint review") })).status).toBe(201);
    expect((await dav("GET", `/dav/calendars/${ann}/work-cal/w1.ics`)).body).toContain("SUMMARY:Sprint review");
    expect((await syncReport(`/dav/calendars/${ann}/work-cal/`, "")).body).toContain("w1.ics");
    // Someone else's name isn't reachable.
    expect((await dav("GET", `/dav/calendars/${ben}/work-cal/w1.ics`, { auth: benAuth })).status).toBe(404);
  });

  it("answering an invitation on the device sends the reply to the organizer", async () => {
    const [ev] = await getDb().insert(schema.events).values({ calendarId: annCal, uid: "plan@dav.test", title: "Planning review", organizer: "ben@dav.test", sequence: 1,
      startsAt: new Date("2027-09-01T09:00:00Z"), endsAt: new Date("2027-09-01T10:00:00Z"),
      attendees: [{ email: "ann@dav.test", status: "needs_action" }, { email: "cat@elsewhere.test", status: "accepted" }] }).returning();
    const path = `/dav/calendars/${ann}/${annCal}/${ev!.id}.ics`;
    const text = (await dav("GET", path)).body!.replace(/\r\n /g, "").replace("PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:ann@dav.test", "PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:ann@dav.test");
    expect(text).toContain("PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:ann@dav.test");
    const put = await dav("PUT", path, { body: text });
    expect(put.status).toBe(204);
    expect(put.headers?.ETag).toBeUndefined();
    expect((await getDb().query.events.findFirst({ where: eq(schema.events.id, ev!.id) }))!.attendees.find((a) => a.email === "ann@dav.test")!.status).toBe("accepted");
    await drainJobs();
    const benMb = (await listAccessibleMailboxes(ben))[0]!.id;
    expect(await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Accepted: Planning review")) })).toBeTruthy();
  });
});

const vcard = (uid: string, fn: string, extra = "") => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, "N:Doe;Jane;;;", "EMAIL;TYPE=INTERNET:Jane@Example.com",
  "TEL;TYPE=CELL:+1 555 0100", "ORG:Example Corp;Sales", "X-SOCIALPROFILE;type=twitter:janedoe", extra, "END:VCARD", ""].filter((l, i, a) => l || i === a.length - 1).join("\r\n");

describe("contacts from devices", () => {
  const book = () => `/dav/addressbooks/${ann}/personal/`;

  it("stores a device's contact and serves it back as sent", async () => {
    const text = vcard("jane-1", "Jane Doe");
    const put = await dav("PUT", `${book()}jane.vcf`, { body: text, headers: { "Content-Type": "text/vcard" } });
    expect(put.status).toBe(201);
    const row = (await getDb().query.contacts.findFirst({ where: eq(schema.contacts.davName, "jane.vcf") }))!;
    expect(row).toMatchObject({ displayName: "Jane Doe", firstName: "Jane", lastName: "Doe", emails: ["jane@example.com"], phones: ["+1 555 0100"], company: "Example Corp", uid: "jane-1", ownerUserId: ann });
    expect((await dav("GET", `${book()}jane.vcf`)).body).toBe(text);
  });

  it("keeps Apple contact groups as sent, and lists everything in the book", async () => {
    const group = ["BEGIN:VCARD", "VERSION:3.0", "UID:grp-1", "FN:Friends", "X-ADDRESSBOOKSERVER-KIND:group", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:jane-1", "END:VCARD", ""].join("\r\n");
    expect((await dav("PUT", `${book()}friends.vcf`, { body: group })).status).toBe(201);
    expect(await getDb().query.contacts.findFirst({ where: eq(schema.contacts.displayName, "Friends") })).toBeUndefined();
    const listing = await propfind(book(), "<d:getetag/>", "1");
    expect(listing.body).toContain("jane.vcf");
    expect(listing.body).toContain("friends.vcf");
    expect((await dav("GET", `${book()}friends.vcf`)).body).toBe(group);
  });

  it("deleting on a device moves the contact to Trash, and sync reports it", async () => {
    const token = tokenOf((await syncReport(book(), "")).body);
    expect((await dav("DELETE", `${book()}jane.vcf`)).status).toBe(204);
    const row = (await getDb().query.contacts.findFirst({ where: eq(schema.contacts.davName, "jane.vcf") }))!;
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect((await syncReport(book(), token)).body).toMatch(/jane\.vcf<\/d:href><d:status>HTTP\/1\.1 404/);
  });

  it("a contact edited on the web is served in Relaymail's version", async () => {
    const [c] = await getDb().insert(schema.contacts).values({ orgId: (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, ann) }))!.orgId, ownerUserId: ann,
      firstName: "Web", lastName: "Person", displayName: "Web Person", emails: ["web@example.com"] }).returning();
    const get = await dav("GET", `${book()}${c!.id}.vcf`);
    expect(get.body).toContain("FN:Web Person");
    expect(get.body).toContain(`UID:${c!.id}`);
  });

  it("offers the organization directory read-only", async () => {
    const dir = await dav("REPORT", `/dav/addressbooks/${ann}/directory/`, { body: `<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:address-data/></d:prop></card:addressbook-query>` });
    expect(dir.body).toContain("EMAIL;TYPE=INTERNET,PREF:ben@dav.test");
    expect((await dav("PUT", `/dav/addressbooks/${ann}/directory/x.vcf`, { body: vcard("x", "X") })).status).toBe(403);
  });
});

describe("iCalendar details", () => {
  it("writes a time zone devices can expand, and reads its own output back", () => {
    const tz = vtimezone("Europe/Berlin", 2027).join("\n");
    expect(tz).toContain("RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU");
    expect(tz).toContain("RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU");
    expect(tz).toContain("DTSTART:19700329T020000");
    expect(vtimezone("Asia/Tokyo", 2027).join("\n")).toContain("TZOFFSETTO:+0900");
    const e = { uid: "u1", title: "Long title, with; specials\nand a newline 🎉 ".repeat(3), description: "", location: "", startsAt: new Date("2027-01-04T08:00:00Z"), endsAt: new Date("2027-01-04T09:00:00Z"),
      allDay: false, timezone: "America/New_York", rrule: "FREQ=DAILY;COUNT=3", exdates: ["2027-01-05T08:00:00.000Z"], reminderMinutes: 10, showAs: "free", sequence: 2,
      updatedAt: new Date(), createdAt: new Date(), attendees: [], organizer: null };
    const text = writeCalendarObject(e, null);
    expect(text.split("\r\n").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    const back = readCalendarObject(text, "UTC");
    expect(back).toMatchObject({ uid: "u1", title: e.title.slice(0, 500), timezone: "America/New_York", rrule: "FREQ=DAILY;COUNT=3", reminderMinutes: 10, showAs: "free", exdates: e.exdates });
    expect(back.startsAt.toISOString()).toBe("2027-01-04T08:00:00.000Z");
    expect(() => readCalendarObject("BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nEND:VTODO\r\nEND:VCALENDAR", "UTC")).toThrow(/Only events/);
  });

  it("keeps sync tokens honest after old changes are pruned", async () => {
    await getDb().execute(`update dav_changes set created_at = now() - interval '120 days'` as never);
    await pruneDavChanges();
    const floor = (await getDb().query.davSyncState.findFirst())!.floor;
    expect(floor).toBeGreaterThan(0);
    clearDavAuthCache();
    expect((await syncReport(`/dav/addressbooks/${ann}/personal/`, "urn:relaymail:sync:1")).status).toBe(403);
    const fresh = await syncReport(`/dav/addressbooks/${ann}/personal/`, "");
    expect((await syncReport(`/dav/addressbooks/${ann}/personal/`, tokenOf(fresh.body))).status).toBe(207);
    expect(await getDb().select().from(schema.davChanges).where(and(eq(schema.davChanges.collection, `ab:${ann}`)))).not.toHaveLength(0);
  });
});

describe("rooms and other people's events", () => {
  const utcEvent = (uid: string, start: string, end: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`,
    "DTSTAMP:20270101T000000Z", `DTSTART:${start}`, `DTEND:${end}`, "SUMMARY:Room test", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

  it("a device moving an event onto a time its room is taken gets 409, and nothing changes", async () => {
    const ctx = await adminContext(ann);
    const room = (await createResource(ctx, { name: "Lab", kind: "room" })).id;
    // Ben has the Lab 10:00-11:00; Ann's event (made on the device) has it 12:00-13:00.
    await createEvent(ben, { calendarId: benCal, title: "Ben's", description: "", location: "", startsAt: new Date("2031-03-03T10:00:00Z"), endsAt: new Date("2031-03-03T11:00:00Z"),
      allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], resourceIds: [room] });
    const p = `/dav/calendars/${ann}/${annCal}/room-test.ics`;
    expect((await dav("PUT", p, { body: utcEvent("room-test@device", "20310303T120000Z", "20310303T130000Z") })).status).toBe(201);
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.uid, "room-test@device") }))!;
    await updateEvent(ann, row.id, { calendarId: annCal, title: "Room test", description: "", location: "", startsAt: row.startsAt, endsAt: row.endsAt, allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], resourceIds: [room] });
    const moved = await dav("PUT", p, { body: utcEvent("room-test@device", "20310303T103000Z", "20310303T113000Z") });
    expect(moved.status).toBe(409);
    expect((await getDb().query.events.findFirst({ where: eq(schema.events.id, row.id) }))!.startsAt.toISOString()).toBe("2031-03-03T12:00:00.000Z");
    // A free time is fine, and the room moves with it.
    expect((await dav("PUT", p, { body: utcEvent("room-test@device", "20310303T140000Z", "20310303T150000Z") })).status).toBe(204);
    expect(await getDb().select().from(schema.resourceBookings).where(eq(schema.resourceBookings.eventId, row.id))).toHaveLength(1);
  });

  it("answering an invitation by id only works for the person's own copy", async () => {
    const copy = (await getDb().insert(schema.events).values({ calendarId: annCal, uid: "invite@elsewhere", title: "Invited", startsAt: new Date("2031-04-01T09:00:00Z"), endsAt: new Date("2031-04-01T10:00:00Z"),
      organizer: "boss@elsewhere.example", attendees: [{ email: "ann@dav.test", status: "needs_action" }] }).returning())[0]!;
    // Ben (e.g. an ActiveSync MeetingResponse with Ann's event id) can't decline, i.e. delete, it.
    await expect(respondFromEvent(ben, copy.id, "declined")).rejects.toThrow(/not found/i);
    expect(await getDb().query.events.findFirst({ where: eq(schema.events.id, copy.id) })).toBeTruthy();
  });
});
