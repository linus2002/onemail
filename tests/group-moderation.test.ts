import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { decideHeld, heldForModerator, updateGroupExtras } from "@/server/mail/group-delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const relayed: { from: string; to: string[] }[] = [];
let ctx: Awaited<ReturnType<typeof adminContext>>, ann: string, ben: string, cat: string, annBox: string, benBox: string, catBox: string, team: string, sales: string;
const subjects = async (mailboxId: string) => (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(eq(schema.messages.mailboxId, mailboxId))).map((r) => r.s);
const inbound = (to: string, subject: string, from = "client@far.example") => ingestRaw(Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhello\r\n`),
  { mailFrom: from, rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { relayed.push({ from: env.from, to: env.to }); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Grp", domain: "grp.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (l: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: l, localPart: l, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben"); cat = await join("cat");
  [annBox, benBox, catBox] = await Promise.all([ann, ben, cat].map(async (u) => (await listAccessibleMailboxes(u))[0]!.id)) as [string, string, string];
  sales = (await createGroup(ctx, { name: "Sales", localPart: "sales", domainId, access: "public" }, [catBox])).id;
  team = (await createGroup(ctx, { name: "Team", localPart: "team", domainId, access: "public" }, [benBox])).id;
  await getDb().insert(schema.mailGroupMembers).values({ groupId: team, mailboxId: annBox, role: "moderator" });
});

describe("nested groups and outside members", () => {
  it("reaches members of groups inside the group, and relays to outside members", async () => {
    await updateGroupExtras(ctx, team, { addGroups: [sales], addExternal: ["partner@ext.example"] });
    await inbound("team@grp.test", "Kickoff");
    await drainJobs();
    expect(await subjects(benBox)).toContain("Kickoff");
    expect(await subjects(catBox)).toContain("Kickoff"); // via Sales inside Team
    expect(relayed).toContainEqual({ from: "team@grp.test", to: ["partner@ext.example"] });
  });

  it("refuses loops and organization addresses as outside members", async () => {
    await expect(updateGroupExtras(ctx, sales, { addGroups: [team] })).rejects.toThrow(/already includes/);
    await expect(updateGroupExtras(ctx, team, { addExternal: ["ben@grp.test"] })).rejects.toThrow(/in your organization/);
  });
});

describe("moderated groups", () => {
  it("holds mail from non-moderators until a moderator approves it", async () => {
    await updateGroupExtras(ctx, team, { moderated: true, removeExternal: ["partner@ext.example"] });
    const [r] = await inbound("team@grp.test", "Please review");
    expect(r?.status).toBe("quarantined");
    expect(await subjects(benBox)).not.toContain("Please review");
    const held = await heldForModerator(ann);
    expect(held.map((h) => h.subject)).toEqual(["Please review"]);
    expect(await heldForModerator(ben)).toEqual([]); // not a moderator
    await expect(decideHeld(ben, held[0]!.id, "approved")).rejects.toThrow(/not found/i);
    await decideHeld(ann, held[0]!.id, "approved");
    expect(await subjects(benBox)).toContain("Please review");
    await expect(decideHeld(ann, held[0]!.id, "approved")).rejects.toThrow(/already decided/);
    const note = await getDb().query.notifications.findFirst({ where: and(eq(schema.notifications.userId, ann), eq(schema.notifications.kind, "group.held")) });
    expect(note?.title).toMatch(/Waiting for approval in Team/);
  });

  it("rejected mail is never delivered", async () => {
    await inbound("team@grp.test", "Spammy offer");
    const [h] = await heldForModerator(ann);
    await decideHeld(ann, h!.id, "rejected");
    expect(await subjects(benBox)).not.toContain("Spammy offer");
  });
});
