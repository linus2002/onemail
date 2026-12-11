import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { clearJmapAuthCache, handleRequest, jmapAuth, type JmapUser } from "@/server/access/jmap";
import { getPool } from "@/server/db";

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
let user: JmapUser, acc: string;
type R = [string, Record<string, any>, string];
const one = async (name: string, args: Record<string, unknown>) => ((await handleRequest(user, { using: USING, methodCalls: [[name, { accountId: acc, ...args }, "c"]] })).methodResponses as R[])[0]!;
const deliver = (subject: string) => ingestRaw(Buffer.from(`From: Bob <bob@far.example>\r\nTo: ann@jstate.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far.example>\r\nDate: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\nHi\r\n`),
  { mailFrom: "bob@far.example", rcptTo: ["ann@jstate.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
const state = async () => (await one("Email/get", { ids: [] }))[1].state as string;

beforeAll(async () => {
  await resetDb();
  clearJmapAuthCache();
  const r = await register({ orgName: "S", domain: "jstate.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  acc = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  user = await jmapAuth(`Basic ${Buffer.from("ann@jstate.test:a-very-strong-password").toString("base64")}`, "127.0.0.1", "GET");
  await deliver("First");
  await deliver("Second");
});

describe("JMAP Email state", () => {
  it("stays the same with a message dated in the future", async () => {
    await getPool().query("update messages set received_at = now() + interval '3 days' where mailbox_id = $1", [acc]);
    const a = await state();
    await new Promise((r) => setTimeout(r, 20));
    expect(await state()).toBe(a);
    const id = (await one("Email/query", {}))[1].ids[0];
    const set = await one("Email/set", { ifInState: a, update: { [id]: { "keywords/$seen": true } } });
    expect(set[0]).toBe("Email/set");
    expect(set[1].updated).toEqual({ [id]: null });
  });

  it("carries the day it was taken, and accepts states without it", async () => {
    const s = await state();
    expect(s).toMatch(/^\d+-\d+\.\d+(\.\d+)?$/);
    expect(Number(s.split("-")[0])).toBe(Math.floor(Date.now() / 86_400_000));
    const old = s.replace(/^\d+-/, "");
    expect((await one("Email/changes", { sinceState: old }))[1]).toMatchObject({ created: [], updated: [], destroyed: [] });
    const id = (await one("Email/query", {}))[1].ids[0];
    expect((await one("Email/set", { ifInState: old, update: { [id]: { "keywords/$flagged": true } } }))[0]).toBe("Email/set");
  });

  it("uses the time the state was taken, not its newest change, for the deletion log's age", async () => {
    const s = await state();
    const modseq = s.replace(/^\d+-/, "").split(".")[0];
    const today = Math.floor(Date.now() / 86_400_000);
    const id = (await one("Email/query", {}))[1].ids[0];
    expect((await one("Email/set", { destroy: [id] }))[1].destroyed).toEqual([id]);
    // A quiet mailbox: its newest change long ago, the state taken today.
    const ch = await one("Email/changes", { sinceState: `${today}-${modseq}.1000` });
    expect(ch[0]).toBe("Email/changes");
    expect(ch[1].destroyed).toContain(id);
    // Taken (or, an old state, last changed) more than 30 days ago, with deletions since: can't tell.
    expect((await one("Email/changes", { sinceState: `${today - 40}-${modseq}.1000` }))[1].type).toBe("cannotCalculateChanges");
    expect((await one("Email/changes", { sinceState: `${modseq}.1000` }))[1].type).toBe("cannotCalculateChanges");
  });
});
