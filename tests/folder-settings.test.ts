import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { ingestRaw } from "@/server/mail/ingest";
import { NextRequest } from "next/server";
import { createSession } from "@/server/auth/service";
import { dispatch } from "@/server/api/router";
import { createFolder, deleteFolder, folderSizes, listFolders } from "@/server/mail/mailbox-service";
import { folderNotifies, getPreferences, preferencesSchema, updatePreferences } from "@/server/settings/preferences";
import { getDb, schema } from "@/server/db";
import { conversationIn, folderNotifies as clientFolderNotifies } from "@/client/mail/types";

const PASSWORD = "a-very-strong-password";
let userId: string, mailboxId: string;
const deliver = (subject: string, body: string) => ingestRaw(Buffer.from(`From: Bob <bob@far.example>\r\nTo: ann@fold.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far.example>\r\nDate: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\n${body}\r\n`),
  { mailFrom: "bob@far.example", rcptTo: ["ann@fold.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fold", domain: "fold.test", localPart: "ann", displayName: "Ann", password: PASSWORD }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "ann@fold.test") }))!.id;
});

describe("folder notification rule", () => {
  const prefs = (folders: { notify?: string[]; quiet?: string[]; flat?: string[] }) => ({ folders: { notify: [], quiet: [], flat: [], ...folders } });
  const inbox = { id: "00000000-0000-4000-8000-000000000001", kind: "inbox" };
  const custom = { id: "00000000-0000-4000-8000-000000000002", kind: "custom" };
  const spam = { id: "00000000-0000-4000-8000-000000000003", kind: "spam" };

  it("notifies for the Inbox unless silenced, for other folders only when turned on, and never for Spam", () => {
    for (const fn of [folderNotifies, clientFolderNotifies]) {
      expect(fn(prefs({}), inbox)).toBe(true);
      expect(fn(prefs({ quiet: [inbox.id] }), inbox)).toBe(false);
      expect(fn(prefs({}), custom)).toBe(false);
      expect(fn(prefs({ notify: [custom.id] }), custom)).toBe(true);
      expect(fn(prefs({ notify: [spam.id] }), spam)).toBe(false);
    }
  });

  it("groups a folder into conversations unless it is set to single messages or conversation view is off", () => {
    const on = { conversation: { enabled: true, latestOnTop: true, subjectGrouping: false }, ...prefs({ flat: [custom.id] }) };
    expect(conversationIn(on, inbox.id)).toBe(true);
    expect(conversationIn(on, custom.id)).toBe(false);
    expect(conversationIn(on, null)).toBe(true);
    expect(conversationIn({ ...on, conversation: { ...on.conversation, enabled: false } }, inbox.id)).toBe(false);
  });
});

describe("per-folder preferences", () => {
  it("default to no overrides, so documents saved before them still validate", () => {
    expect(preferencesSchema.parse({}).folders).toEqual({ notify: [], quiet: [], flat: [] });
  });

  it("are saved per list, a change to one list keeping the others", async () => {
    const folder = await createFolder(mailboxId, "Projects", null);
    await updatePreferences(userId, { folders: { notify: [folder.id], flat: [folder.id] } });
    await updatePreferences(userId, { folders: { flat: [] } });
    expect((await getPreferences(userId)).folders).toEqual({ notify: [folder.id], quiet: [], flat: [] });
    await expect(updatePreferences(userId, { folders: { notify: ["not-a-folder-id"] } })).rejects.toThrow();
  });
});

describe("folder sizes", () => {
  it("adds up the size and count of every message in each folder", async () => {
    await deliver("Size one", "a".repeat(2000));
    await deliver("Size two", "b".repeat(5000));
    const inbox = (await listFolders(mailboxId)).find((f) => f.kind === "inbox")!;
    const sizes = await folderSizes(mailboxId);
    const row = sizes.find((s) => s.folderId === inbox.id)!;
    expect(row.total).toBe(2);
    const stored = await getDb().select({ size: schema.messages.sizeBytes }).from(schema.messages)
      .where(and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.folderId, inbox.id)));
    expect(row.bytes).toBe(stored.reduce((n, m) => n + Number(m.size), 0));
    expect(row.bytes).toBeGreaterThan(7000);
    // A folder with nothing in it has no row (the client shows 0).
    const empty = (await listFolders(mailboxId)).find((f) => f.name === "Projects")!;
    expect(sizes.some((s) => s.folderId === empty.id)).toBe(false);
  });
});

describe("per-folder lists stay small and merge", () => {
  it("drop repeated ids, apply additions and removals to what is stored, and forget folders that are gone", async () => {
    const a = await createFolder(mailboxId, "Keep A", null);
    const b = await createFolder(mailboxId, "Keep B", null);
    await updatePreferences(userId, { folders: { notify: [a.id, a.id], quiet: [], flat: [] } });
    expect((await getPreferences(userId)).folders.notify).toEqual([a.id]);
    // Two tabs: each sends only its own change, neither undoes the other.
    await updatePreferences(userId, { folders: { add: { notify: [b.id] } } });
    await updatePreferences(userId, { folders: { add: { flat: [a.id] }, remove: { notify: [a.id] } } });
    expect((await getPreferences(userId)).folders).toEqual({ notify: [b.id], quiet: [], flat: [a.id] });
    // A folder that no longer exists, or one in a mailbox the person can't use, is dropped on the next save.
    await deleteFolder(mailboxId, b.id);
    const stranger = "00000000-0000-4000-8000-0000000000aa";
    await updatePreferences(userId, { folders: { add: { quiet: [stranger] } } });
    expect((await getPreferences(userId)).folders).toEqual({ notify: [], quiet: [], flat: [a.id] });
    await expect(updatePreferences(userId, { folders: { add: { notify: ["nope"] } } })).rejects.toThrow();
  });
});

describe("folder sizes route", () => {
  it("answers only for a mailbox the person can use", async () => {
    const other = await register({ orgName: "Other", domain: "other-fold.test", localPart: "bo", displayName: "Bo", password: PASSWORD }, { ip: "127.0.0.1", userAgent: "vitest" });
    const call = async (uid: string) => {
      const cookie = `rm_session=${(await createSession(uid, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
      const path = `mailboxes/${mailboxId}/folders/sizes`;
      return dispatch(new NextRequest(`http://localhost:3000/api/${path}`, { method: "GET", headers: { cookie, origin: "http://localhost:3000" } }), path.split("/"));
    };
    expect((await call(userId)).status).toBe(200);
    const refused = await call(other.user.id);
    expect([403, 404]).toContain(refused.status);
  });
});
