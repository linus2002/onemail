import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { createCase, createSearch, runSearch, setReviewTag, updateCase } from "@/server/admin/ediscovery";
import { ingestRaw } from "@/server/mail/ingest";

let ctx: Awaited<ReturnType<typeof adminContext>>, other: Awaited<ReturnType<typeof adminContext>>;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ed", domain: "ed.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
  const o = await register({ orgName: "O", domain: "o-ed.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  other = await adminContext(o.user.id);
  for (const s of ["Merger plan", "Lunch"]) {
    await ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@ed.test\r\nSubject: ${s}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhi\r\n`), { mailFrom: "x@far.example", rcptTo: ["ann@ed.test"] }, { authenticator: async () => ({}) });
  }
});

describe("eDiscovery review tags", () => {
  it("tags messages in a case, shows the tags with results, and stays within the organization", async () => {
    const c = await createCase(ctx, { name: "Audit" }) as { id: string };
    const s = await createSearch(ctx, c.id, { name: "All", query: "" }) as { id: string };
    const first = await runSearch(ctx, c.id, s.id);
    const merger = first.items.find((i) => i.subject === "Merger plan")!;
    await setReviewTag(ctx, c.id, merger.id, "privileged");
    const again = await runSearch(ctx, c.id, s.id);
    expect(again.items.find((i) => i.id === merger.id)?.reviewTag).toBe("privileged");
    expect(again.items.find((i) => i.subject === "Lunch")?.reviewTag).toBeNull();
    await setReviewTag(ctx, c.id, merger.id, null);
    expect((await runSearch(ctx, c.id, s.id)).items.find((i) => i.id === merger.id)?.reviewTag).toBeNull();
    const oc = await createCase(other, { name: "Theirs" }) as { id: string };
    await expect(setReviewTag(other, oc.id, merger.id, "relevant")).rejects.toThrow(/not found/i);
    await updateCase(ctx, c.id, { status: "closed" });
    await expect(setReviewTag(ctx, c.id, merger.id, "relevant")).rejects.toThrow();
  });
});
