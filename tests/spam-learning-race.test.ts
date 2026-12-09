import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { learningStats, trainJob } from "@/server/mail/spam-learning";
import { getDb, schema } from "@/server/db";

let orgId: string, mailboxId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Race", domain: "race.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
});

describe("spam learning under concurrency", () => {
  it("a message marked spam and then not spam in quick succession is counted once", async () => {
    await ingestRaw(Buffer.from("From: x@far.example\r\nTo: ann@race.test\r\nSubject: Quick change\r\nMessage-ID: <race1@far.example>\r\n\r\nSome words here for tokens\r\n"),
      { mailFrom: "x@far.example", rcptTo: ["ann@race.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const msg = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.messageIdHeader, "<race1@far.example>")) }))!;
    // Both jobs run at once on a message that has never been trained.
    await Promise.all([
      trainJob({ mailboxId, messageIds: [msg.id], label: "spam" }),
      trainJob({ mailboxId, messageIds: [msg.id], label: "ham" }),
    ]);
    const s = await learningStats(orgId);
    expect(s.spam + s.ham).toBe(1);
    const trained = await getDb().select().from(schema.spamTrained).where(eq(schema.spamTrained.messageId, msg.id));
    expect(trained).toHaveLength(1);
    expect(s[trained[0]!.label as "spam" | "ham"]).toBe(1);
  });
});
