import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { getMessage } from "@/server/mail/mailbox-service";
import { checkLink, linkFor, rewriteLinks, setLinkCheckers, validSignature } from "@/server/mail/safe-links";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

let orgId: string, mailboxId: string;
const MSG = "00000000-0000-4000-8000-000000000001";

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Links", domain: "links.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  // No real DNS or Google here: phish.example is "listed", everything else is clean.
  setLinkCheckers({
    lookup: async (name) => { if (name.startsWith("phish.example.")) return ["127.0.1.4"]; throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); },
    safeBrowsing: async (url) => (url.includes("malware.example") ? "MALWARE" : null),
  });
});
afterAll(() => setLinkCheckers({ lookup: null, safeBrowsing: null }));

describe("safe links", () => {
  it("points http(s) links at the check, keeping the original on hover, and leaves other links alone", () => {
    const html = `<p><a href="https://shop.example/a?x=1&amp;y=2">Shop</a> <a href="mailto:bob@x.example">Mail</a> <a title="Docs" href='http://docs.example/'>Docs</a></p>`;
    const out = rewriteLinks(html, MSG);
    expect(out).toContain(`href="${linkFor(MSG, "https://shop.example/a?x=1&y=2").replace(/&/g, "&amp;")}"`);
    expect(out).toContain(`title="https://shop.example/a?x=1&amp;y=2"`);
    expect(out).toContain(`href="mailto:bob@x.example"`);
    expect(out).toMatch(/title="Docs" href="\/api\/link\?u=http%3A%2F%2Fdocs\.example%2F/);
  });

  it("only accepts its own signatures", () => {
    const sig = new URLSearchParams(linkFor(MSG, "https://a.example/").split("?")[1]).get("s")!;
    expect(validSignature(MSG, "https://a.example/", sig)).toBe(true);
    expect(validSignature(MSG, "https://evil.example/", sig)).toBe(false);
    expect(validSignature(MSG, "https://a.example/", "x".repeat(32))).toBe(false);
  });

  it("blocks listed domains, organization-blocked domains and Safe Browsing hits", async () => {
    expect(await checkLink("https://shop.example/", orgId)).toEqual({ safe: true });
    expect(await checkLink("https://login.phish.example/account", orgId)).toMatchObject({ safe: false, reason: expect.stringMatching(/Spamhaus DBL|SURBL/) });
    expect(await checkLink("https://cdn.malware.example/x.exe", orgId)).toMatchObject({ safe: false, reason: expect.stringMatching(/malware/) });
    await getDb().insert(schema.orgSenderLists).values({ orgId, list: "block", kind: "domain", value: "badco.example" });
    setLinkCheckers({}); // clear the cache
    expect(await checkLink("https://www.badco.example/", orgId)).toMatchObject({ safe: false, reason: expect.stringMatching(/blocks badco\.example/) });
  });

  it("rewrites received mail when shown, and the click either goes on or warns", async () => {
    await ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@links.test\r\nSubject: Links\r\nMessage-ID: <sl1@x>\r\nContent-Type: text/html\r\n\r\n<a href="https://login.phish.example/">Verify your account</a> <a href="https://shop.example/">Shop</a>\r\n`),
      { mailFrom: "x@far.example", rcptTo: ["ann@links.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const row = (await getDb().query.messages.findFirst({ where: eq(schema.messages.messageIdHeader, "<sl1@x>") }))!;
    const shown = await getMessage(mailboxId, row.id);
    const hrefs = [...shown.htmlBody!.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    expect(hrefs.every((h) => h.startsWith("/api/link?"))).toBe(true);

    const click = (href: string) => dispatch(new NextRequest(`http://localhost:3000${href}`), href.replace(/^\/api\//, "").split("?")[0]!.split("/"));
    const bad = await click(hrefs[0]!);
    expect(bad.status).toBe(200);
    expect(await bad.text()).toMatch(/This link may be dangerous[\s\S]*open it anyway/);
    const good = await click(hrefs[1]!);
    expect(good.status).toBe(302);
    expect(good.headers.get("location")).toBe("https://shop.example/");
    const forged = await click(hrefs[1]!.replace("shop.example", "evil.example"));
    expect(forged.status).toBe(400);
  });
});
