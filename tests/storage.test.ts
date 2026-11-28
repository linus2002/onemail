import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { reconcileUsage, storageOverview } from "@/server/mail/storage";
import { getDb, getPool, schema } from "@/server/db";

let mailboxId: string;
const pass = async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" });
const send = (from: string, subject: string, body: string, attachment?: string) => ingestRaw(Buffer.from(attachment
  ? `From: ${from}\r\nTo: sam@st.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\n${body}\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=f.bin\r\nContent-Transfer-Encoding: base64\r\n\r\n${attachment}\r\n--b--\r\n`
  : `From: ${from}\r\nTo: sam@st.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\n${body}\r\n`), { mailFrom: from, rcptTo: ["sam@st.test"] }, { authenticator: pass });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "St", domain: "st.test", localPart: "sam", displayName: "Sam", password: "a-very-strong-password" }, { ip: null, userAgent: null });
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  await send("big@far.example", "Big file", "see attached", Buffer.alloc(30_000, 7).toString("base64"));
  await send("small@far.example", "Hello", "hi");
  await send("small@far.example", "Old note", "from long ago");
  await getPool().query(`update messages set received_at = now() - interval '400 days' where subject = 'Old note'`);
});

describe("storage view", () => {
  it("breaks usage down by folder, size, age, sender and attachments", async () => {
    const s = await storageOverview(mailboxId);
    expect(s.messages).toBe(3);
    const rows = await getDb().select({ size: schema.messages.sizeBytes }).from(schema.messages).where(eq(schema.messages.mailboxId, mailboxId));
    expect(s.usedBytes).toBe(rows.reduce((t, r) => t + r.size, 0));
    expect(s.folders.find((f) => f.kind === "inbox")).toMatchObject({ count: 3, bytes: s.usedBytes });
    expect(s.folders.some((f) => f.kind === "outbox")).toBe(false);
    expect(s.largest.map((m) => m.subject)[0]).toBe("Big file");
    expect(s.largest[0]).toMatchObject({ hasAttachments: true, folderName: "Inbox" });
    expect(s.byAge.find((a) => a.bucket === "month")!.count).toBe(2);
    expect(s.byAge.find((a) => a.bucket === "two")!.count).toBe(1);
    expect(s.topSenders[0]).toMatchObject({ address: "big@far.example", count: 1 });
    expect(s.topSenders.find((x) => x.address === "small@far.example")!.count).toBe(2);
    expect(s.attachments).toEqual({ count: 1, bytes: 30_000 });
  });

  it("corrects a drifted counter, from the view and hourly for everyone", async () => {
    const real = (await storageOverview(mailboxId)).usedBytes;
    await getDb().update(schema.mailboxes).set({ usedBytes: 5 }).where(eq(schema.mailboxes.id, mailboxId));
    expect((await storageOverview(mailboxId)).usedBytes).toBe(real);
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) }))!.usedBytes).toBe(real);
    await getDb().update(schema.mailboxes).set({ usedBytes: real * 50 }).where(eq(schema.mailboxes.id, mailboxId));
    expect(await reconcileUsage()).toBeGreaterThanOrEqual(1);
    expect(await reconcileUsage()).toBe(0); // nothing left to fix
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) }))!.usedBytes).toBe(real);
  });

  it("quota checks use the corrected figure", async () => {
    const real = (await storageOverview(mailboxId)).usedBytes;
    await getDb().update(schema.mailboxes).set({ quotaBytes: real + 200, usedBytes: real * 10 }).where(eq(schema.mailboxes.id, mailboxId));
    expect((await send("x@far.example", "Blocked by a wrong counter", "hi"))[0]!.status).toBe("over_quota");
    await reconcileUsage();
    expect((await send("x@far.example", "Fits", "hi"))[0]!.status).toBe("delivered");
  });

  it("lists a folder largest first (what 'Largest first' opens)", async () => {
    const inbox = (await storageOverview(mailboxId)).folders.find((f) => f.kind === "inbox")!;
    const r = await listMessages(mailboxId, listQuerySchema.parse({ folderId: inbox.id, sort: "size_desc", conversation: false }));
    const sizes = r.items.map((i) => (i as unknown as { sizeBytes: number }).sizeBytes);
    expect(r.items[0]!.subject).toBe("Big file");
    expect([...sizes].sort((a, b) => b - a)).toEqual(sizes);
  });
});
