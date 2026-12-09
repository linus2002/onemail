import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { createEvent } from "@/server/apps/calendar-service";
import { bookingToken, confirmBooking, deletePage, freeSlots, previewBooking, publicPage, requestBooking, savePage } from "@/server/apps/booking-pages";
import { getDb, schema } from "@/server/db";

let ann: string, cal: string;
// The first Monday at least a week ahead, as a Manila date (UTC+8, no daylight saving): 09:00 there is 01:00Z.
const NOW = new Date();
const monday = (() => {
  for (let d = new Date(Date.now() + 8 * 86400_000); ; d = new Date(d.getTime() + 86400_000)) {
    const local = new Date(d.getTime() + 8 * 3600_000);
    if (local.getUTCDay() === 1) return local.toISOString().slice(0, 10);
  }
})();
const z = (hhmm: string) => `${monday}T${hhmm}:00.000Z`;
const nextDay = new Date(Date.parse(`${monday}T00:00:00Z`) + 86400_000).toISOString();

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Book", domain: "book.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  cal = (await getDb().insert(schema.calendars).values({ userId: ann, name: "Calendar", color: "#2563eb", isDefault: true }).returning())[0]!.id;
});

describe("booking pages", () => {
  it("offers the page's hours in its time zone, minus busy times, with notice and gaps", async () => {
    const page = await savePage(ann, { title: "Intro call", slug: "ann-intro", durationMinutes: 30, bufferMinutes: 15, timezone: "Asia/Manila",
      hours: { "1": [{ start: "09:00", end: "11:00" }] }, minNoticeHours: 0, maxDaysAhead: 30 });
    // Busy 09:30–10:00 Manila on that Monday (01:30–02:00 UTC); a "free" event doesn't count.
    await createEvent(ann, { calendarId: cal, title: "Standup", description: "", location: "", startsAt: new Date(z("01:30")), endsAt: new Date(z("02:00")), allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [] });
    await createEvent(ann, { calendarId: cal, title: "Focus", description: "", location: "", startsAt: new Date(z("02:30")), endsAt: new Date(z("03:00")), allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], showAs: "free" });
    const slots = await freeSlots(page, new Date(z("00:00")), new Date(nextDay), NOW);
    // 09:00 would end 09:30 + 15 min gap → clashes; 10:00 starts right after (gap) → clashes; 10:30 is fine.
    expect(slots.map((d) => d.toISOString())).toEqual([z("02:30")]);
  });

  it("asks the visitor to confirm by email first: nothing is booked or sent from the owner until then", async () => {
    const info = await publicPage("ANN-intro", new Date(z("00:00")), 1);
    expect(info).toMatchObject({ title: "Intro call", owner: "Ann", durationMinutes: 30 });
    const r = await requestBooking("ann-intro", { startsAt: z("02:30"), name: "Vic Visitor", email: "Vic@Far.example", note: "About the proposal" });
    expect(r).toMatchObject({ pending: true, endsAt: z("03:00") });
    // Not booked yet, and the visitor isn't invited yet: only a confirmation email (account-email queue) went out.
    expect(await getDb().query.events.findFirst({ where: eq(schema.events.title, "Intro call: Vic Visitor") })).toBeUndefined();
    const jobs = await getDb().select().from(schema.jobs);
    expect(jobs.some((j) => j.queue === "calendar.invite")).toBe(false);
    const mail = jobs.filter((j) => (j.payload as { to?: string }).to === "vic@far.example");
    expect(mail).toHaveLength(1);
    // Its text doesn't carry the visitor's note.
    expect(JSON.stringify(mail[0]!.payload)).not.toContain("About the proposal");
  });

  it("books on confirm with the visitor as guest; confirming again is harmless; a taken time is refused", async () => {
    const page = (await getDb().query.bookingPages.findFirst({ where: eq(schema.bookingPages.slug, "ann-intro") }))!;
    const token = bookingToken(page, { startsAt: new Date(z("02:30")), name: "Vic Visitor", email: "vic@far.example", note: "About the proposal" });
    expect(await previewBooking("ann-intro", token)).toMatchObject({ title: "Intro call", owner: "Ann", email: "vic@far.example", startsAt: z("02:30"), endsAt: z("03:00") });
    const r = await confirmBooking("ann-intro", token);
    expect(r.endsAt).toBe(z("03:00"));
    const ev = (await getDb().query.events.findFirst({ where: and(eq(schema.events.calendarId, cal), eq(schema.events.title, "Intro call: Vic Visitor")) }))!;
    expect(ev.attendees).toEqual([expect.objectContaining({ email: "vic@far.example", name: "Vic Visitor" })]);
    expect(ev.description).toContain("About the proposal");
    expect(await getDb().query.notifications.findFirst({ where: and(eq(schema.notifications.userId, ann), eq(schema.notifications.kind, "calendar.booking")) })).toBeTruthy();
    expect(await confirmBooking("ann-intro", token)).toMatchObject({ already: true });
    expect(await getDb().select().from(schema.events).where(eq(schema.events.title, "Intro call: Vic Visitor"))).toHaveLength(1);
    // Someone else's link for the same time: free time is checked again on confirm.
    const late = bookingToken(page, { startsAt: new Date(z("02:30")), name: "Someone", email: "s@far.example", note: "" });
    await expect(confirmBooking("ann-intro", late)).rejects.toThrow(/just taken/);
    await expect(requestBooking("ann-intro", { startsAt: z("02:30"), name: "Someone", email: "s@far.example" })).rejects.toThrow(/just taken/);
    await expect(requestBooking("ann-intro", { startsAt: z("05:00"), name: "Someone", email: "s@far.example" })).rejects.toThrow(/isn't available/);
  });

  it("refuses links that were changed, expired, or belong to another page", async () => {
    const page = (await getDb().query.bookingPages.findFirst({ where: eq(schema.bookingPages.slug, "ann-intro") }))!;
    const v = { startsAt: new Date(z("01:00")), name: "Eve", email: "eve@far.example", note: "" };
    const token = bookingToken(page, v);
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), e: "victim@far.example" })).toString("base64url");
    await expect(confirmBooking("ann-intro", `${forged}.${sig}`)).rejects.toThrow(/isn't valid/);
    await expect(confirmBooking("ann-intro", "nonsense")).rejects.toThrow(/isn't valid/);
    await expect(confirmBooking("ann-intro", bookingToken(page, v, Date.now() - 2 * 86400_000))).rejects.toThrow(/expired/);
    const other = await savePage(ann, { title: "Other", slug: "ann-other", hours: {}, minNoticeHours: 0 });
    await expect(confirmBooking("ann-other", token)).rejects.toThrow(/isn't valid/);
    await deletePage(ann, other.id);
  });

  it("many confirmations at once finish (the lock holder needs no second connection)", async () => {
    const page = await savePage(ann, { title: "Office hours", slug: "ann-busy", durationMinutes: 15, timezone: "UTC",
      hours: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: "00:00", end: "23:45" }]])), minNoticeHours: 0, maxDaysAhead: 60 });
    const base = Date.parse(`${monday}T12:00:00.000Z`) + 7 * 86400_000;
    const tokens = Array.from({ length: 16 }, (_, i) => bookingToken(page, { startsAt: new Date(base + i * 30 * 60_000), name: `V${i}`, email: `v${i}@far.example`, note: "" }));
    const results = await Promise.allSettled(tokens.map((t) => confirmBooking("ann-busy", t)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(16);
  }, 60_000);

  it("hides pages that are turned off, and keeps links unique", async () => {
    const [p] = await getDb().select().from(schema.bookingPages).where(eq(schema.bookingPages.slug, "ann-intro"));
    await savePage(ann, { ...p!, calendarId: p!.calendarId, active: false }, p!.id);
    await expect(publicPage("ann-intro", NOW)).rejects.toThrow(/not found/i);
    await expect(savePage(ann, { title: "Other", slug: "ann-intro" })).rejects.toThrow(/taken/);
    await expect(savePage(ann, { title: "Bad", slug: "No Spaces!" })).rejects.toThrow();
  });
});
