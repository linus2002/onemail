import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { updatePreferences } from "@/server/settings/preferences";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";
import { wallOf } from "@/lib/time";

let mailboxId: string;
const replies: string[] = [];
let n = 0;
const deliver = (from: string) => ingestRaw(Buffer.from(`From: ${from}\r\nTo: ann@vac.test\r\nSubject: Hello ${++n}\r\nMessage-ID: <v${n}@far>\r\n\r\nhi\r\n`),
  { mailFrom: from, rcptTo: ["ann@vac.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { replies.push(...env.to); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Vac", domain: "vac.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  await updatePreferences(r.user.id, { region: { timeZone: "Asia/Tokyo" } });
});

describe("vacation reply days", () => {
  const today = wallOf(new Date(), "Asia/Tokyo").dow; // the owner's day, not the server's
  const setDays = (activeDays: number[] | null) => getDb().insert(schema.vacationResponders).values({ mailboxId, enabled: true, subject: "Away", body: "Back soon", activeDays })
    .onConflictDoUpdate({ target: schema.vacationResponders.mailboxId, set: { activeDays } });

  it("stays quiet on days that aren't chosen", async () => {
    await setDays([(today + 1) % 7]);
    await deliver("one@far.example");
    await drainJobs();
    expect(replies).not.toContain("one@far.example");
  });

  it("replies on chosen days, judged on the owner's clock", async () => {
    await setDays([today]);
    await deliver("two@far.example");
    await drainJobs();
    expect(replies).toContain("two@far.example");
    expect((await getDb().query.vacationResponders.findFirst({ where: eq(schema.vacationResponders.mailboxId, mailboxId) }))?.activeDays).toEqual([today]);
  });
});
