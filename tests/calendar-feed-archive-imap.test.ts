import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { resetDb, verifyDomains } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { setGroupArchive } from "@/server/mail/group-archive";
import { updateClientSettings } from "@/server/access/auth";
import { createImapServer } from "@/server/access/imap";
import { ingestRaw } from "@/server/mail/ingest";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann = "", ben = "", token = "", calId = "", imapPort = 0;
const servers: net.Server[] = [];

async function call(method: string, url: string, body?: unknown, signedIn = true) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { ...(signedIn ? { cookie: `rm_session=${token}` } : {}), origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, json: type.includes("json") ? await res.json() : null, text: type.includes("json") ? "" : await res.text() };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Cf", domain: "cf.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  await verifyDomains();
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  token = (await createSession(ann, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  calId = ((await call("GET", "calendars")).json as { id: string; isDefault: boolean }[]).find((c) => c.isDefault)!.id;
  const benMb = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, ben), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  const g = await createGroup(ctx, { name: "Team", localPart: "team", domainId, access: "public" }, [benMb]);
  await setGroupArchive(ctx, g.id, true);
  await ingestRaw(Buffer.from("From: x@far.example\r\nTo: team@cf.test\r\nSubject: Kickoff\r\nMessage-ID: <k1@far>\r\n\r\nhello\r\n"), { mailFrom: "x@far.example", rcptTo: ["team@cf.test"] }, { authenticator: async () => ({}) });
  await updateClientSettings(ben, { imapEnabled: true });
  const s = createImapServer({ allowPlaintext: true, maxMessageBytes: 1024 * 1024 });
  imapPort = await new Promise<number>((res) => s.listen(0, "127.0.0.1", () => res((s.address() as net.AddressInfo).port)));
  servers.push(s);
});
afterAll(async () => { for (const s of servers) await new Promise<void>((r) => s.close(() => r())); });

describe("calendar subscription link", () => {
  it("serves the calendar to anyone with the link, full or busy only, until it's turned off", async () => {
    const day = new Date(Date.UTC(2027, 2, 1, 9));
    const ev = await call("POST", "calendar/events", { calendarId: calId, title: "Dentist", description: "Private", location: "Main St", startsAt: day, endsAt: new Date(day.getTime() + 3600_000), allDay: false, timezone: "UTC", rrule: "FREQ=WEEKLY;COUNT=4", reminderMinutes: null, attendees: [], showAs: "free" });
    expect(ev.status).toBe(200);
    await call("DELETE", `calendar/events/${ev.json.id}?occurrence=${new Date(day.getTime() + 7 * 86400_000).toISOString()}`);

    const made = await call("POST", `calendars/${calId}/feed`, { detail: "full" });
    const url = made.json.url as string;
    expect(url).toMatch(/^http:\/\/localhost:3000\/api\/calendar-feed\/[\w-]+\.ics$/);
    const file = url.split("/").pop()!;
    const listed = ((await call("GET", "calendars")).json as { id: string; feed: unknown; feedTokenHash?: string }[]).find((c) => c.id === calId)!;
    expect(listed.feed).toEqual({ detail: "full" });
    expect(listed.feedTokenHash).toBeUndefined();

    const full = await call("GET", `calendar-feed/${file}`, undefined, false);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(full.text).toContain("SUMMARY:Dentist");
    expect(full.text).toContain("LOCATION:Main St");
    expect(full.text).toContain("RRULE:FREQ=WEEKLY;COUNT=4");
    expect(full.text).toContain("EXDATE:20270308T090000Z");
    expect(full.text).toContain("TRANSP:TRANSPARENT");

    // A new busy-only link replaces the old one.
    const busyFile = ((await call("POST", `calendars/${calId}/feed`, { detail: "busy" })).json.url as string).split("/").pop()!;
    expect((await call("GET", `calendar-feed/${file}`, undefined, false)).status).toBe(404);
    const busy = await call("GET", `calendar-feed/${busyFile}`, undefined, false);
    expect(busy.text).toContain("SUMMARY:Busy");
    expect(busy.text).not.toMatch(/Dentist|Private|Main St/);

    await call("DELETE", `calendars/${calId}/feed`);
    expect((await call("GET", `calendar-feed/${busyFile}`, undefined, false)).status).toBe(404);
    expect((await call("GET", "calendar-feed/nonsense.ics", undefined, false)).status).toBe(404);
  });
});

describe("group archive in mail apps", () => {
  it("shows read-only under Shared/ for members", async () => {
    const c = new ImapFlow({ host: "127.0.0.1", port: imapPort, secure: false, doSTARTTLS: false, auth: { user: "ben@cf.test", pass: PW }, logger: false, disableAutoIdle: true } as ConstructorParameters<typeof ImapFlow>[0]);
    await c.connect();
    try {
      const paths = (await c.list()).map((f) => f.path);
      const inbox = paths.find((p) => p.startsWith("Shared/Team (group archive)/") && p.endsWith("INBOX"));
      expect(inbox).toBeTruthy();
      const box = await c.mailboxOpen(inbox!);
      expect(box.exists).toBe(1);
      expect(box.readOnly).toBe(true);
      const m = await c.fetchOne("1", { envelope: true });
      expect(m && m.envelope!.subject).toBe("Kickoff");
    } finally { await c.logout().catch(() => c.close()); }
  });
});
