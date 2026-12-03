import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { sendQuarantineDigests } from "@/server/mail/quarantine-digest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

let orgId: string, mailboxId: string;
const hold = (subject: string, createdAt = new Date()) => getDb().insert(schema.quarantinedMessages).values({
  orgId, mailboxId, rawBlobKey: "x", fromAddress: "promo@spam.example", subject, reason: "score 20", createdAt,
});
const digests = async () => getDb().select({ subject: schema.messages.subject, text: schema.messages.textBody }).from(schema.messages)
  .where(and(eq(schema.messages.mailboxId, mailboxId), like(schema.messages.subject, "Quarantine:%")));
const setDigest = (on: boolean) => getDb().update(schema.organizations).set({ policies: { spam: { quarantineDigest: on } } }).where(eq(schema.organizations.id, orgId));

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Digest", domain: "digest.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
});

describe("quarantine digest", () => {
  it("sends nothing while the organization hasn't turned it on", async () => {
    await hold("Win a prize");
    expect(await sendQuarantineDigests()).toBe(0);
  });

  it("lists held mail once, then waits a day and only reports what's new", async () => {
    await setDigest(true);
    await hold("Very old", new Date(Date.now() - 10 * 86400_000)); // older than a week: not listed
    const now = new Date();
    expect(await sendQuarantineDigests(now)).toBe(1);
    await drainJobs();
    const [first] = await digests();
    expect(first?.subject).toBe("Quarantine: 1 message held for you");
    expect(first?.text).toContain("Win a prize");
    expect(first?.text).toContain("promo@spam.example");
    expect(first?.text).not.toContain("Very old");

    await hold("Cheap watches");
    expect(await sendQuarantineDigests(new Date(now.getTime() + 3600_000))).toBe(0); // same day
    expect(await sendQuarantineDigests(new Date(now.getTime() + 24 * 3600_000))).toBe(1);
    await drainJobs();
    const all = await digests();
    expect(all).toHaveLength(2);
    const second = all.find((d) => d !== first && d.text?.includes("Cheap watches"));
    expect(second?.text).not.toContain("Win a prize");
    expect(await sendQuarantineDigests(new Date(now.getTime() + 48 * 3600_000))).toBe(0); // nothing new
  });
});
