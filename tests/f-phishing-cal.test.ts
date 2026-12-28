import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { getDb, schema } from "@/server/db";
import { blobStore } from "@/server/platform/storage";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { getMessage } from "@/server/mail/mailbox-service";
import { looksLike } from "@/server/mail/lookalike";
import { analyzeLink, markSuspiciousLinks } from "@/server/mail/link-warnings";
import { clearSenderCheckCache, normalizeName } from "@/server/mail/sender-check";
import { deleteReported, listReports, releaseReport, reportPhishing } from "@/server/mail/phishing-reports";
import { pruneUnattachedUploads } from "@/server/mail/pending-uploads";
import { createEvent, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { createResource, resourceAvailability, updateResource } from "@/server/apps/resources";
import { bookingStates, decideBooking, listApprovals } from "@/server/apps/resource-approvals";
import { davAttachments, downloadEventFile, eventFiles } from "@/server/apps/event-attachments";
import { writeCalendarObject } from "@/server/dav/ical";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const remote: { to: string[]; raw: string }[] = [];
const fake: Transport = { async send(raw, env) { remote.push({ to: env.to, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } };

let orgId: string, ann: string, ben: string, carl: string;
let annBox: string, benBox: string, carlBox: string;
let annCal: string, benCal: string;

const at = (h: number, day = 10) => new Date(Date.UTC(2031, 0, day, h));
const ev = (calendarId: string, startsAt: Date, endsAt: Date, extra: Partial<EventInput> = {}): EventInput =>
  ({ calendarId, title: "Meeting", description: "", location: "", startsAt, endsAt, allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...extra });

let n = 0;
async function deliver(opts: { from: string; to: string[]; subject?: string; html?: string; messageId?: string; dmarc?: string }) {
  const id = opts.messageId ?? `<p${n++}@outside.example>`;
  const body = opts.html
    ? `Content-Type: text/html; charset=utf-8\r\n\r\n${opts.html}\r\n`
    : `Content-Type: text/plain\r\n\r\nHello there.\r\n`;
  const envelopeFrom = /<([^>]+)>/.exec(opts.from)?.[1] ?? opts.from;
  await ingestRaw(Buffer.from(`From: ${opts.from}\r\nTo: ${opts.to.join(", ")}\r\nSubject: ${opts.subject ?? "Hello"}\r\nMessage-ID: ${id}\r\nDate: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\n${body}`),
    { mailFrom: envelopeFrom, rcptTo: opts.to, remoteIp: "198.51.100.7" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: opts.dmarc ?? "none" }) });
  return id;
}
async function copyIn(mailboxId: string, header: string) {
  return getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.messageIdHeader, header)) });
}
async function folderKind(folderId: string) {
  return (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, folderId) }))!.kind;
}
async function upload(mailboxId: string, filename: string, text: string) {
  const buf = Buffer.from(text);
  const { key } = await blobStore().put(buf);
  return (await getDb().insert(schema.attachments).values({ mailboxId, filename, contentType: "text/plain", sizeBytes: buf.length, blobKey: key, scanStatus: "clean" }).returning())[0]!.id;
}

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const r = await register({ orgName: "Acme", domain: "acme.test", localPart: "ann", displayName: "Ann Boss", password: "a-very-strong-password" }, client);
  ann = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const invite = async (displayName: string, localPart: string) =>
    (await acceptInvitation((await createInvitation(ctx, { displayName, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" })).user.id;
  ben = await invite("Ben Booker", "ben");
  carl = await invite("Carl Clerk", "carl");
  await verifyDomains();
  annBox = (await listAccessibleMailboxes(ann))[0]!.id;
  benBox = (await listAccessibleMailboxes(ben))[0]!.id;
  carlBox = (await listAccessibleMailboxes(carl))[0]!.id;
  const cal = async (userId: string) => {
    const existing = await getDb().query.calendars.findFirst({ where: eq(schema.calendars.userId, userId) });
    return existing?.id ?? (await getDb().insert(schema.calendars).values({ userId, name: "Calendar", color: "#2563eb", isDefault: true }).returning())[0]!.id;
  };
  annCal = await cal(ann); benCal = await cal(ben);
  clearSenderCheckCache();
});

describe("lookalike domains and suspicious links", () => {
  it("spots lookalikes of a domain", () => {
    expect(looksLike("acrne.test", "acme.test")).toBe(true); // rn for m
    expect(looksLike("paypa1.com", "paypal.com")).toBe(true); // digit for letter
    expect(looksLike("acme-test.test", "acme.test")).toBe(false);
    expect(looksLike("example.com", "acme.test")).toBe(false);
  });

  it("explains what's misleading about a link", () => {
    const opts = { orgDomains: new Set(["acme.test"]), trusted: false };
    expect(analyzeLink("https://evil.example/login", "www.mybank.com", opts)).toMatchObject({ kind: "mismatch", host: "evil.example", shown: "www.mybank.com" });
    expect(analyzeLink("http://203.0.113.9/x", "Sign in", opts)).toMatchObject({ kind: "ip" });
    expect(analyzeLink("https://acrne.test/pay", "Pay invoice", opts)).toMatchObject({ kind: "lookalike" });
    expect(analyzeLink("https://xn--pypal-4ve.com/", "Open", opts)).toMatchObject({ kind: "punycode" });
    expect(analyzeLink("https://bit.ly/abc", "Read more", opts)).toMatchObject({ kind: "shortener" });
    // Same site (a subdomain shown), the organization's own links and plain links are fine.
    expect(analyzeLink("https://login.mybank.com/x", "www.mybank.com", opts)).toBeNull();
    expect(analyzeLink("https://intranet.acme.test/", "evil.example", opts)).toBeNull();
    expect(analyzeLink("https://news.example/a", "Read the article", opts)).toBeNull();
    // Verified senders skip the low-risk ones, not the misleading ones.
    expect(analyzeLink("https://bit.ly/abc", "Read more", { ...opts, trusted: true })).toBeNull();
    expect(analyzeLink("https://evil.example/", "www.mybank.com", { ...opts, trusted: true })).toMatchObject({ kind: "mismatch" });
  });

  it("marks links in the HTML and ignores markers the sender wrote", () => {
    const html = `<p><a href="https://evil.example/x">www.mybank.com</a> <a href="https://news.example/" data-link-warn="ip" data-link-host="google.com">News</a></p>`;
    const out = markSuspiciousLinks(html, { orgDomains: new Set(), trusted: false });
    expect(out).toContain(`data-link-warn="mismatch" data-link-host="evil.example" data-link-shown="www.mybank.com"`);
    expect(out).toContain(`<a href="https://news.example/">News</a>`);
    expect(out).not.toContain("google.com");
  });
});

describe("sender checks in the reader", () => {
  it("flags a display name copying someone in the organization, and tags external mail", async () => {
    expect(normalizeName("Boss, Ann")).toBe("ann boss");
    const id = await deliver({ from: `"Ann Boss" <ann.boss@freemail.example>`, to: ["carl@acme.test"], html: `<a href="https://bit.ly/x">Read more</a>` });
    const m = await getMessage(carlBox, (await copyIn(carlBox, id))!.id);
    expect(m.senderCheck).toEqual({ external: true, showExternalTag: true, impersonation: { kind: "directory", name: "Ann Boss" } });
    expect(m.htmlBody).toContain(`data-link-warn="shortener"`);
  });

  it("flags lookalikes of the organization's domain and of favourite contacts", async () => {
    const id = await deliver({ from: `"Billing" <billing@acrne.test>`, to: ["carl@acme.test"] });
    expect((await getMessage(carlBox, (await copyIn(carlBox, id))!.id)).senderCheck?.impersonation).toEqual({ kind: "domain", domain: "acme.test" });
    await getDb().insert(schema.contacts).values({ orgId, ownerUserId: carl, displayName: "Victoria Vendor", emails: ["victoria@vendor.example"], favorite: true });
    const fake = await deliver({ from: `"Victoria Vendor" <vv@other.example>`, to: ["carl@acme.test"] });
    expect((await getMessage(carlBox, (await copyIn(carlBox, fake))!.id)).senderCheck?.impersonation).toEqual({ kind: "contact", name: "Victoria Vendor" });
    const real = await deliver({ from: `"Victoria Vendor" <victoria@vendor.example>`, to: ["carl@acme.test"] });
    expect((await getMessage(carlBox, (await copyIn(carlBox, real))!.id)).senderCheck?.impersonation).toBeNull();
  });

  it("doesn't tag mail from inside, and the admin can turn the tag off", async () => {
    const id = await deliver({ from: `"Ben" <ben@acme.test>`, to: ["carl@acme.test"], dmarc: "pass", html: `<a href="https://bit.ly/x">Read more</a>` });
    const inside = await getMessage(carlBox, (await copyIn(carlBox, id))!.id);
    expect(inside.senderCheck).toMatchObject({ external: false, showExternalTag: false, impersonation: null });
    expect(inside.htmlBody).not.toContain("data-link-warn"); // own organization: low-risk links aren't questioned
    const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
    await getDb().update(schema.organizations).set({ policies: { ...(org!.policies as object), spam: { externalTag: false } } }).where(eq(schema.organizations.id, orgId));
    const out = await deliver({ from: `"Someone" <someone@far.example>`, to: ["carl@acme.test"] });
    expect((await getMessage(carlBox, (await copyIn(carlBox, out))!.id)).senderCheck).toMatchObject({ external: true, showExternalTag: false });
  });
});

describe("reporting phishing", () => {
  it("moves the message to Spam, records it once and tells the administrators", async () => {
    const id = await deliver({ from: `"IT Desk" <it@phish.example>`, to: ["ben@acme.test", "carl@acme.test"], subject: "Reset your password", messageId: "<phish1@phish.example>" });
    const copy = (await copyIn(carlBox, id))!;
    expect(await reportPhishing({ userId: carl }, { mailboxId: carlBox, orgId }, copy.id)).toEqual({ reported: true, alreadyReported: false });
    expect(await folderKind((await copyIn(carlBox, id))!.folderId)).toBe("spam");
    expect((await reportPhishing({ userId: carl }, { mailboxId: carlBox, orgId }, copy.id)).alreadyReported).toBe(true);
    const notes = await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, ann), eq(schema.notifications.kind, "admin.phishing_report")));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toBe("Carl Clerk reported a message as phishing: Reset your password");
    // Ben reporting his copy too doesn't notify again; the report counts both copies.
    await reportPhishing({ userId: ben }, { mailboxId: benBox, orgId }, (await copyIn(benBox, id))!.id);
    expect(await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, ann), eq(schema.notifications.kind, "admin.phishing_report")))).toHaveLength(1);
    const list = await listReports(await adminContext(ann));
    const g = list.find((x) => x.messageIdHeader === "<phish1@phish.example>")!;
    expect(g).toMatchObject({ status: "open", copies: 2, subject: "Reset your password" });
    expect(g.reporters.map((r) => r.name).sort()).toEqual(["Ben Booker", "Carl Clerk"]);
  });

  it("refuses mail that wasn't received", async () => {
    const id = await deliver({ from: `"Carl" <carl@elsewhere.example>`, to: ["carl@acme.test"] });
    const m = (await copyIn(carlBox, id))!;
    await getDb().update(schema.messages).set({ direction: "outbound" }).where(eq(schema.messages.id, m.id)); // as if Carl had sent it
    await expect(reportPhishing({ userId: carl }, { mailboxId: carlBox, orgId }, m.id)).rejects.toThrow(/Only mail you received/);
  });

  it("an admin deletes every copy in the organization", async () => {
    const ctx = await adminContext(ann);
    // A third copy that nobody reported, still in Ann's inbox.
    const id = await deliver({ from: `"IT Desk" <it@phish.example>`, to: ["ann@acme.test"], subject: "Reset your password", messageId: "<phish1@phish.example>" });
    expect(await copyIn(annBox, id)).toBeTruthy();
    const g = (await listReports(ctx)).find((x) => x.messageIdHeader === "<phish1@phish.example>")!;
    expect(g.copies).toBe(3);
    expect(await deleteReported(ctx, g.id)).toEqual({ deleted: 3, kept: 0 });
    for (const box of [annBox, benBox, carlBox]) expect(await copyIn(box, id)).toBeUndefined();
    await expect(deleteReported(ctx, g.id)).rejects.toThrow(/already handled/);
    expect((await listReports(ctx)).find((x) => x.id === g.id)?.status).toBe("deleted");
    const log = await getDb().select().from(schema.auditLogs).where(and(eq(schema.auditLogs.orgId, orgId), eq(schema.auditLogs.action, "admin.phishing.delete")));
    expect(log).toHaveLength(1);
  });

  it("an admin releases a false alarm back to the Inbox", async () => {
    const ctx = await adminContext(ann);
    const id = await deliver({ from: `"Newsletter" <news@legit.example>`, to: ["carl@acme.test"], subject: "Monthly news" });
    await reportPhishing({ userId: carl }, { mailboxId: carlBox, orgId }, (await copyIn(carlBox, id))!.id);
    const g = (await listReports(ctx)).find((x) => x.messageIdHeader === id)!;
    expect(await releaseReport(ctx, g.id)).toEqual({ released: 1 });
    expect(await folderKind((await copyIn(carlBox, id))!.folderId)).toBe("inbox");
  });

  it("other organizations' admins don't see or act on the report", async () => {
    const other = await register({ orgName: "Other", domain: "other-org.test", localPart: "olga", displayName: "Olga", password: "a-very-strong-password" }, client);
    const octx = await adminContext(other.user.id);
    expect(await listReports(octx)).toEqual([]);
    const g = (await listReports(await adminContext(ann)))[0]!;
    await expect(releaseReport(octx, g.id)).rejects.toThrow(/Report not found/);
  });
});

describe("rooms that need approval", () => {
  let room: string;
  beforeAll(async () => {
    const ctx = await adminContext(ann);
    await expect(createResource(ctx, { name: "Hall", kind: "room", requiresApproval: true, approverUserIds: [] })).rejects.toThrow(/at least one approver/);
    room = (await createResource(ctx, { name: "Board Room", kind: "room", capacity: 10, requiresApproval: true, approverUserIds: [ann] })).id;
  });

  it("a booking waits for an approver, shows as tentative, and the approver is notified", async () => {
    const e = await createEvent(ben, ev(benCal, at(9), at(10), { title: "Kickoff", resourceIds: [room] }));
    expect(await bookingStates(e.id)).toEqual([expect.objectContaining({ resourceId: room, status: "pending" })]);
    const busy = (await resourceAvailability(orgId, at(0), at(23))).find((r) => r.id === room)!;
    expect(busy).toMatchObject({ requiresApproval: true, busy: [{ startsAt: at(9).toISOString(), endsAt: at(10).toISOString(), tentative: true }] });
    expect(JSON.stringify(busy)).not.toContain(ann); // approvers aren't shown to people booking
    const note = await getDb().query.notifications.findFirst({ where: and(eq(schema.notifications.userId, ann), eq(schema.notifications.kind, "calendar.approval_request")) });
    expect(note?.title).toBe("Booking request for Board Room: Kickoff");
    const list = await listApprovals(ann);
    expect(list.approver).toBe(true);
    expect(list.requests).toEqual([expect.objectContaining({ resourceId: room, eventId: e.id, title: "Kickoff", organizer: { name: "Ben Booker", email: "ben@acme.test" } })]);
    expect(await listApprovals(carl)).toEqual({ approver: false, requests: [] });
    // Still taken while it waits.
    await expect(createEvent(carl, ev(benCal, at(9), at(10), { resourceIds: [room] }))).rejects.toThrow();
  });

  it("only approvers decide; declining frees the slot and tells the organizer", async () => {
    const e = (await getDb().query.events.findFirst({ where: eq(schema.events.title, "Kickoff") }))!;
    await expect(decideBooking(ben, room, e.id, { decision: "approve" })).rejects.toThrow(/aren't an approver/);
    expect(await decideBooking(ann, room, e.id, { decision: "decline", note: "Reserved for the board" })).toEqual({ status: "declined" });
    await expect(decideBooking(ann, room, e.id, { decision: "approve" })).rejects.toThrow(/already approved or declined/);
    const note = await getDb().query.notifications.findFirst({ where: and(eq(schema.notifications.userId, ben), eq(schema.notifications.kind, "calendar.approval_result")) });
    expect(note).toMatchObject({ title: "Board Room was declined for Kickoff", body: "Reserved for the board", link: `calendar:${e.id}` });
    expect((await resourceAvailability(orgId, at(0), at(23))).find((r) => r.id === room)!.busy).toEqual([]);
    // Someone else can book the time now.
    const other = await createEvent(ann, ev(annCal, at(9), at(10), { title: "Board", resourceIds: [room] }));
    expect((await bookingStates(other.id))[0]!.status).toBe("confirmed"); // an approver booking needs no approval
    const log = await getDb().select().from(schema.auditLogs).where(and(eq(schema.auditLogs.orgId, orgId), eq(schema.auditLogs.action, "calendar.resource.decline")));
    expect(log).toHaveLength(1);
  });

  it("approves a repeating event as a whole, and asks again when its time changes", async () => {
    const e = await createEvent(ben, ev(benCal, at(14, 6), at(15, 6), { title: "Weekly sync", rrule: "FREQ=WEEKLY;COUNT=4", resourceIds: [room] }));
    expect((await bookingStates(e.id))[0]!.status).toBe("pending");
    await decideBooking(ann, room, e.id, { decision: "approve" });
    expect((await bookingStates(e.id))[0]!.status).toBe("confirmed");
    // Each date is booked, not tentative.
    const busy = (await resourceAvailability(orgId, at(0, 6), at(0, 28))).find((r) => r.id === room)!.busy.filter((b) => b.startsAt.endsWith("T14:00:00.000Z"));
    expect(busy).toHaveLength(4);
    expect(busy.every((b) => !("tentative" in b))).toBe(true);
    // A new title keeps the approval; a new time asks again.
    await updateEvent(ben, e.id, ev(benCal, at(14, 6), at(15, 6), { title: "Weekly sync (renamed)", rrule: "FREQ=WEEKLY;COUNT=4" }));
    expect((await bookingStates(e.id))[0]!.status).toBe("confirmed");
    await updateEvent(ben, e.id, ev(benCal, at(16, 6), at(17, 6), { title: "Weekly sync (renamed)", rrule: "FREQ=WEEKLY;COUNT=4" }));
    expect((await bookingStates(e.id))[0]!.status).toBe("pending");
  });

  it("approvers must be active members of the organization", async () => {
    const ctx = await adminContext(ann);
    const other = await register({ orgName: "Else", domain: "else.test", localPart: "eve", displayName: "Eve", password: "a-very-strong-password" }, client);
    await expect(updateResource(ctx, room, { name: "Board Room", kind: "room", requiresApproval: true, approverUserIds: [other.user.id] })).rejects.toThrow(/active people in your organization/);
  });
});

describe("files on events", () => {
  it("attaches the person's own uploads, and refuses anyone else's", async () => {
    const mine = await upload(annBox, "agenda.txt", "1. Welcome");
    const bens = await upload(benBox, "secret.txt", "Ben's file");
    await expect(createEvent(ann, ev(annCal, at(9, 20), at(10, 20), { attachmentIds: [bens] }))).rejects.toThrow(/isn't available any more/);
    const e = await createEvent(ann, ev(annCal, at(9, 20), at(10, 20), { title: "Planning", attachmentIds: [mine], attendees: [{ email: "carl@acme.test", status: "needs_action" }, { email: "guest@outside.example", status: "needs_action" }] }));
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.id, e.id) }))!;
    expect((await eventFiles(row)).map((f) => f.filename)).toEqual(["agenda.txt"]);
    // The unsent-upload cleanup leaves event files alone.
    await pruneUnattachedUploads(0);
    expect(await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, mine) })).toBeTruthy();
    expect(await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, bens) })).toBeUndefined();
  });

  it("guests in the organization can download; others can't", async () => {
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.title, "Planning") }))!;
    const [file] = await eventFiles(row);
    const res = await downloadEventFile(carl, file!.id);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment/);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("1. Welcome");
    await expect(downloadEventFile(ben, file!.id)).rejects.toThrow(/Attachment not found/);
  });

  it("goes with the invitation and to calendar apps (ATTACH)", async () => {
    await drainJobs();
    const mail = remote.filter((m) => m.to.includes("guest@outside.example"));
    expect(mail.length).toBeGreaterThan(0);
    const parsed = await simpleParser(mail.at(-1)!.raw);
    expect(parsed.attachments.some((a) => a.filename === "agenda.txt" && a.content.toString() === "1. Welcome")).toBe(true);
    const ics = parsed.attachments.find((a) => a.contentType === "text/calendar")?.content.toString() ?? (typeof parsed.text === "string" ? parsed.text : "");
    const everything = mail.at(-1)!.raw + ics;
    expect(everything.replace(/\r\n[ \t]/g, "")).toMatch(/ATTACH;FMTTYPE=text\/plain;FILENAME="agenda\.txt":https?:\/\/[^\r\n]+\/api\/calendar\/attachments\//);
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.title, "Planning") }))!;
    const dav = writeCalendarObject(row, null, await davAttachments(row)).replace(/\r\n[ \t]/g, "");
    expect(dav).toMatch(/ATTACH;FMTTYPE=text\/plain;FILENAME="agenda\.txt":/);
  });

  it("removing a file from the event leaves it to the cleanup", async () => {
    const row = (await getDb().query.events.findFirst({ where: eq(schema.events.title, "Planning") }))!;
    await updateEvent(ann, row.id, ev(annCal, row.startsAt, row.endsAt, { title: "Planning", attachmentIds: [], attendees: row.attendees }));
    expect(await eventFiles(row)).toEqual([]);
    await pruneUnattachedUploads(0);
    expect(await getDb().select().from(schema.eventAttachments)).toHaveLength(0);
  });
});
