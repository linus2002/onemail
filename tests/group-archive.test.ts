import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { resetDb, verifyDomains } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { addMembers, createGroup } from "@/server/admin/groups";
import { updateGroupExtras } from "@/server/mail/group-delivery";
import { archiveAddress, setGroupArchive } from "@/server/mail/group-archive";
import { ingestRaw } from "@/server/mail/ingest";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const u: Record<string, string> = {}, mbOf: Record<string, string> = {};
let teamId = "", innerId = "", annToken = "";
let n = 0;
const send = (to: string, subject: string) => ingestRaw(
  Buffer.from(`From: Client <client@far.example>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <ga-${++n}@far>\r\n\r\nhello\r\n`),
  { mailFrom: "client@far.example", rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
const archiveId = async () => (await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, teamId) }))!.archiveMailboxId!;
const archived = async () => getDb().select({ s: schema.messages.subject, isRead: schema.messages.isRead }).from(schema.messages).where(eq(schema.messages.mailboxId, await archiveId()));
const sees = async (who: string) => (await listAccessibleMailboxes(u[who]!)).filter((m) => m.kind === "group").map((m) => m.displayName);
const canRead = (who: string, id: string) => requireMailbox(u[who]!, id, "read").then(() => true, () => false);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ga", domain: "ga.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  u.ann = r.user.id;
  await verifyDomains();
  const ctx = await adminContext(u.ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const who of ["ben", "cy"]) {
    const inv = await createInvitation(ctx, { displayName: who, localPart: who, domainId, role: "user" });
    u[who] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const who of ["ann", "ben", "cy"]) mbOf[who] = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, u[who]!), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  teamId = (await createGroup(ctx, { name: "Team", localPart: "team", domainId, access: "public" }, [mbOf.ben!])).id;
  innerId = (await createGroup(ctx, { name: "Inner", localPart: "inner", domainId, access: "public" }, [mbOf.cy!])).id;
  await updateGroupExtras(ctx, teamId, { addGroups: [innerId] });
  annToken = (await createSession(u.ann, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("group archive", () => {
  it("keeps every message sent to the group once turned on, for members only", async () => {
    await send("team@ga.test", "Before");
    expect((await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, teamId) }))!.archiveMailboxId).toBeNull();

    // Through the admin API.
    const res = await dispatch(new NextRequest(`http://localhost:3000/api/admin/groups/${teamId}/archive`, {
      method: "PUT", headers: { cookie: `rm_session=${annToken}`, origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify({ enabled: true }),
    }), ["admin", "groups", teamId, "archive"]);
    expect(res.status).toBe(200);
    const id = await archiveId();
    const mb = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, id) }))!;
    expect(mb).toMatchObject({ kind: "group", address: archiveAddress(teamId), displayName: "Team (group archive)" });

    const r = await send("team@ga.test", "Kickoff");
    expect(r.map((x) => x.mailboxId).sort()).toEqual([mbOf.ben, mbOf.cy].sort()); // the SMTP answer is about people only
    expect(await archived()).toEqual([{ s: "Kickoff", isRead: true }]);

    // Members, also through a group inside the group, can read it; others can't; nobody can change it.
    expect(await sees("ben")).toEqual(["Team (group archive)"]);
    expect(await sees("cy")).toEqual(["Team (group archive)"]);
    expect(await sees("ann")).toEqual([]);
    expect(await canRead("ben", id)).toBe(true);
    expect(await canRead("cy", id)).toBe(true);
    expect(await canRead("ann", id)).toBe(false);
    await expect(requireMailbox(u.ben!, id, "write")).rejects.toThrow(/permission/);
    await expect(requireMailbox(u.ann!, id, "read")).rejects.toThrow(/not found/);
  });

  it("can't be written to directly", async () => {
    const r = await send(archiveAddress(teamId), "Sneaky");
    expect(r[0]!.status).toBe("unknown");
    expect((await archived()).map((m) => m.s)).toEqual(["Kickoff"]);
  });

  it("follows membership: people who join later see the history, people who leave lose it", async () => {
    const id = await archiveId();
    await addMembers(await adminContext(u.ann!), teamId, [mbOf.ann!], "member");
    expect(await canRead("ann", id)).toBe(true);
    expect(await sees("ann")).toEqual(["Team (group archive)"]);
    await getDb().delete(schema.mailGroupNested).where(eq(schema.mailGroupNested.groupId, teamId));
    expect(await canRead("cy", id)).toBe(false);
    // A suspended person's mailbox no longer counts.
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, mbOf.ben!));
    expect(await canRead("ben", id)).toBe(false);
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, mbOf.ben!));
  });

  it("turning it off stops it and hides it; turning it on brings the history back", async () => {
    const ctx = await adminContext(u.ann!);
    const id = await archiveId();
    await setGroupArchive(ctx, teamId, false);
    expect(await canRead("ben", id)).toBe(false);
    expect(await sees("ben")).toEqual([]);
    await send("team@ga.test", "While off");
    await setGroupArchive(ctx, teamId, true);
    expect(await archiveId()).toBe(id);
    expect((await archived()).map((m) => m.s)).toEqual(["Kickoff"]);
    expect(await canRead("ben", id)).toBe(true);
  });

  it("deleting the group keeps the mail but closes the archive", async () => {
    const id = await archiveId();
    const res = await dispatch(new NextRequest(`http://localhost:3000/api/admin/groups/${teamId}`, {
      method: "DELETE", headers: { cookie: `rm_session=${annToken}`, origin: "http://localhost:3000" },
    }), ["admin", "groups", teamId]);
    expect(res.status).toBe(200);
    expect(await canRead("ben", id)).toBe(false);
    const mb = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, id) }))!;
    expect(mb.disabledAt).not.toBeNull();
    expect((await getDb().select().from(schema.messages).where(eq(schema.messages.mailboxId, id))).length).toBe(1);
  });
});
