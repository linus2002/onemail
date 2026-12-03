import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { applyAction } from "@/server/mail/mailbox-service";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

let mailboxId: string, userId: string, otherMailbox: string;
const ids: string[] = [];
const flags = async (list: string[]) => {
  const rows = await getDb().select({ id: schema.messages.id, flag: schema.messages.flag }).from(schema.messages).where(inArray(schema.messages.id, list));
  return list.map((id) => rows.find((r) => r.id === id)!.flag);
};

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Flags", domain: "flags.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  for (const subject of ["One", "Two", "Three"]) {
    const raw = Buffer.from(`From: x@far.example\r\nTo: ann@flags.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhi\r\n`);
    await ingestRaw(raw, { mailFrom: "x@far.example", rcptTo: ["ann@flags.test"] }, { authenticator: async () => ({}) });
  }
  ids.push(...(await getDb().select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.mailboxId, mailboxId))).map((m) => m.id));
  const other = await register({ orgName: "Other", domain: "other-flags.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  otherMailbox = (await listAccessibleMailboxes(other.user.id))[0]!.id;
});

describe("undoing flag changes", () => {
  it("puts back each message's own previous flag", async () => {
    await applyAction(mailboxId, [ids[0]!], { op: "flag", flag: "info" }, { userId });
    await applyAction(mailboxId, [ids[1]!], { op: "flag", flag: "followup" }, { userId });
    const r = await applyAction(mailboxId, ids, { op: "flag", flag: "important" }, { userId });
    expect(await flags(ids)).toEqual(["important", "important", "important"]);
    expect(r.undo?.op).toBe("restore_flags");
    const { ids: undoIds, ...undo } = r.undo!;
    await applyAction(mailboxId, undoIds, undo, { userId });
    expect(await flags(ids)).toEqual(["info", "followup", "none"]);
  });

  it("offers nothing to undo when no flag changed", async () => {
    const r = await applyAction(mailboxId, [ids[0]!], { op: "flag", flag: "info" }, { userId });
    expect(r.undo).toBeUndefined();
  });

  it("can't change another mailbox's messages through a crafted undo", async () => {
    await expect(applyAction(otherMailbox, ids, { op: "restore_flags", flags: ids.map((id) => ({ id, flag: "followup" as const })) }, { userId })).rejects.toThrow(/not found/i);
    await applyAction(mailboxId, [ids[2]!], { op: "restore_flags", flags: [{ id: ids[2]!, flag: "followup" }, { id: crypto.randomUUID(), flag: "info" }] }, { userId });
    expect((await flags([ids[2]!]))[0]).toBe("followup");
  });
});
