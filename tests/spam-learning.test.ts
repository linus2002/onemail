import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { applyAction } from "@/server/mail/mailbox-service";
import { ingestRaw } from "@/server/mail/ingest";
import { learningStats, resetLearning, scoreFor, spamProbability, tokenize } from "@/server/mail/spam-learning";
import { getDb, schema } from "@/server/db";

let userId: string, mailboxId: string, orgId: string;
const SPAMMY = ["Cheap replica watches, limited offer", "Exclusive replica watches discount today", "Luxury replica watches for less", "Replica watches clearance, buy now"];
const WANTED = ["Minutes of the budget meeting", "Budget review for the quarter", "Agenda for Thursday's planning meeting", "Quarterly budget figures attached"];

async function deliver(subject: string, body: string, from: string, i: number) {
  await ingestRaw(Buffer.from(`From: ${from}\r\nTo: ann@learn.test\r\nSubject: ${subject}\r\nMessage-ID: <l${i}@x>\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`),
    { mailFrom: from, rcptTo: ["ann@learn.test"], remoteIp: "198.51.100.7" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
  return (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.messageIdHeader, `<l${i}@x>`)) }))!;
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Learn", domain: "learn.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id; orgId = r.org.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
});

describe("the learned spam filter", () => {
  it("tokenizes words, the sender's domain and link hosts", () => {
    const t = tokenize({ subject: "Big SALE", text: "Visit https://Shop.Example/deal now 12345", from: "promo@deals.example" });
    expect(t).toEqual(expect.arrayContaining(["from:deals.example", "url:shop.example", "subject:big", "subject:sale", "visit", "now"]));
    expect(t).not.toContain("12345");
  });

  it("stays out of the way until it has learned enough, then tells spam from wanted mail", async () => {
    let n = 0;
    const spamIds: string[] = [], hamIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      spamIds.push((await deliver(SPAMMY[i % 4]!, "Replica watches at unbeatable prices, order today and save big on luxury brands.", "promo@replicas.example", n++)).id);
      hamIds.push((await deliver(WANTED[i % 4]!, "Hi team, the budget meeting notes and the planning agenda are below. Thanks, Bob", "bob@partner.example", n++)).id);
    }
    expect(await spamProbability(orgId, ["replica"])).toBeNull();
    await applyAction(mailboxId, spamIds, { op: "spam" }, { userId });
    await applyAction(mailboxId, hamIds, { op: "not_spam" }, { userId });
    await drainJobs();
    expect(await learningStats(orgId)).toMatchObject({ spam: 20, ham: 20, active: true });

    const spamP = await spamProbability(orgId, tokenize({ subject: "Replica watches sale", text: "Luxury replica watches, order today", from: "x@other.example" }));
    const hamP = await spamProbability(orgId, tokenize({ subject: "Budget meeting moved", text: "The planning meeting agenda is attached, thanks", from: "carol@partner.example" }));
    expect(spamP!).toBeGreaterThan(0.9);
    expect(hamP!).toBeLessThan(0.1);
    expect(scoreFor(spamP).points).toBeGreaterThan(0);
    expect(scoreFor(hamP).points).toBeLessThan(0);

    // New mail is scored with it (the sender isn't blocked, so only the content speaks).
    const fresh = await deliver("Replica watches, final discount", "Luxury replica watches, order today and save.", "sales@new-shop.example", n++);
    expect(fresh.spamScore).toBeGreaterThan(0);
    expect(JSON.stringify(fresh.authResults ?? "")).toBeDefined();

    // Changing your mind unlearns first: the message counts once, on the new side.
    await applyAction(mailboxId, [spamIds[0]!], { op: "not_spam" }, { userId });
    await drainJobs();
    expect(await learningStats(orgId)).toMatchObject({ spam: 19, ham: 21 });

    await resetLearning(orgId);
    expect(await learningStats(orgId)).toMatchObject({ spam: 0, ham: 0, active: false });
  });
});
