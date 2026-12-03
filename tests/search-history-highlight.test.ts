import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { highlightTerms, parseSearchQuery } from "@/server/mail/search-query";
import { highlight, markDom, matcher, matchers } from "@/client/mail/highlight";
import { addToHistory, clearAllHistory, clearHistory, loadHistory, MAX_HISTORY, removeFromHistory } from "@/client/mail/search-history";

const render = (text: string, re: RegExp | null) => renderToStaticMarkup(createElement("span", null, highlight(text, re)));

describe("highlight terms from a query", () => {
  it("collects free text, subject:, from: and filename:, and leaves out negated terms", () => {
    const h = highlightTerms(parseSearchQuery(`"Quarterly Report" from:carol subject:Q3 filename:pdf -budget -from:dave is:unread`).terms);
    expect(h).toEqual({ words: ["quarterly", "report"], phrases: ["quarterly report", "q3"], from: ["carol"], filename: ["pdf"] });
  });
  it("splits free text the way the full-text index does, and caps the number of terms", () => {
    expect(highlightTerms(parseSearchQuery("re-org, café").terms).words).toEqual(["re", "org", "café"]);
    expect(highlightTerms(parseSearchQuery(Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ")).terms).words).toHaveLength(20);
  });
});

describe("highlighting text", () => {
  it("marks whole words only, case-insensitively", () => {
    const re = matcher(["art"]);
    expect(render("Art, start and ART.", re)).toBe('<span><mark class="hit">Art</mark>, start and <mark class="hit">ART</mark>.</span>');
    expect(render("Café crème", matcher(["café"]))).toBe('<span><mark class="hit">Café</mark> crème</span>');
  });
  it("marks substrings, longest first, and escapes regex characters", () => {
    expect(render("Q3 (final) report", matcher(["report"], ["q3 (final)"]))).toBe('<span><mark class="hit">Q3 (final)</mark> <mark class="hit">report</mark></span>');
    expect(render("price: $5.00?", matcher([], ["$5.00?"]))).toBe('<span>price: <mark class="hit">$5.00?</mark></span>');
  });
  it("leaves text alone when nothing matches or there is no search", () => {
    expect(render("nothing here", matcher(["absent"]))).toBe("<span>nothing here</span>");
    expect(render("nothing here", null)).toBe("<span>nothing here</span>");
    expect(matcher([], [])).toBeNull();
    expect(matchers(undefined)).toBeNull();
  });
  it("escapes markup in the text it highlights", () => {
    expect(render("<b>report</b>", matcher(["report"]))).toBe('<span>&lt;b&gt;<mark class="hit">report</mark>&lt;/b&gt;</span>');
  });
});

describe("highlighting a message body", () => {
  const parse = (body: string) => new DOMParser().parseFromString(`<html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`, "text/xml");
  const bodyOf = (doc: Document) => doc.getElementsByTagName("body")[0]!;
  const html = (doc: Document) => new XMLSerializer().serializeToString(bodyOf(doc)).replace(/ xmlns="[^"]+"/, "");

  it("wraps matches in text, across elements, without touching attributes or styles", () => {
    const doc = parse(`<p title="report">The <b>Report</b> is late; report soon.</p><style>.report{}</style><a href="https://x/report">link</a>`) as unknown as Document;
    expect(markDom(bodyOf(doc), matcher(["report"]))).toBe(2);
    expect(html(doc)).toBe(`<body><p title="report">The <b><mark class="rm-hit">Report</mark></b> is late; <mark class="rm-hit">report</mark> soon.</p><style>.report{}</style><a href="https://x/report">link</a></body>`);
  });
  it("does nothing without a search, and does not mark twice", () => {
    const doc = parse(`<p>report</p>`) as unknown as Document;
    expect(markDom(bodyOf(doc), null)).toBe(0);
    markDom(bodyOf(doc), matcher(["report"]));
    expect(markDom(bodyOf(doc), matcher(["report"]))).toBe(0);
    expect(html(doc)).toBe(`<body><p><mark class="rm-hit">report</mark></p></body>`);
  });
  it("stops after 500 marks so a huge message stays responsive", () => {
    const doc = parse(`<p>${"a ".repeat(800)}</p>`) as unknown as Document;
    expect(markDom(bodyOf(doc), matcher(["a"]))).toBe(500);
  });
});

describe("search history (browser storage)", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; },
    };
  });

  it("keeps the newest first, without repeats, up to 10", () => {
    for (let i = 0; i < 12; i++) addToHistory("u1", "mb1", `q${i}`);
    addToHistory("u1", "mb1", "q5");
    addToHistory("u1", "mb1", "   ");
    const h = loadHistory("u1", "mb1");
    expect(h).toHaveLength(MAX_HISTORY);
    expect(h.slice(0, 3)).toEqual(["q5", "q11", "q10"]);
    expect(h.filter((x) => x === "q5")).toHaveLength(1);
  });
  it("is separate per person and per mailbox; remove, clear and sign-out forget", () => {
    addToHistory("u1", "mb1", "from:anna");
    addToHistory("u1", "mb2", "invoice");
    addToHistory("u2", "mb1", "secret");
    expect(loadHistory("u1", "mb1")).toEqual(["from:anna"]);
    expect(loadHistory("u2", "mb1")).toEqual(["secret"]);
    expect(removeFromHistory("u1", "mb1", "from:anna")).toEqual([]);
    expect(clearHistory("u1", "mb2")).toEqual([]);
    store.set("rm.mailbox", "keep-me");
    clearAllHistory();
    expect(loadHistory("u2", "mb1")).toEqual([]);
    expect(store.get("rm.mailbox")).toBe("keep-me");
  });
  it("copes with broken or unavailable storage", () => {
    store.set("rm.searchHistory:u1:mb1", "{not json");
    expect(loadHistory("u1", "mb1")).toEqual([]);
    store.set("rm.searchHistory:u1:mb1", JSON.stringify(["ok", 5, null]));
    expect(loadHistory("u1", "mb1")).toEqual(["ok"]);
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    // Nothing is stored, but the page still gets the list to show for now.
    expect(addToHistory("u1", "mb1", "x")).toEqual(["x"]);
    expect(loadHistory("u1", "mb1")).toEqual([]);
    expect(() => clearAllHistory()).not.toThrow();
  });
});

describe("search results carry what to highlight", () => {
  let ctx: MailboxContext;
  beforeAll(async () => {
    await resetDb();
    const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice A", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    ctx = await requireMailbox(a.user.id, a.mailbox.id, "read");
    const raw = ["From: Carol <carol@far.example>", "To: alice@acme.test", "Subject: Quarterly report", "Message-ID: <hl-1@far.example>", "", "The quarterly numbers are in.", ""].join("\r\n");
    await ingestRaw(Buffer.from(raw), { mailFrom: "carol@far.example", rcptTo: ["alice@acme.test"] }, { authenticator: async () => ({}) });
  });

  it("returns highlight terms with a search, and none without", async () => {
    const r = await listMessages(ctx.mailboxId, listQuerySchema.parse({ view: "all", q: "quarterly from:carol", conversation: false }));
    expect(r.items.map((i) => i.subject)).toEqual(["Quarterly report"]);
    expect(r.highlight).toEqual({ words: ["quarterly"], phrases: ["quarterly"], from: ["carol"], filename: [] });
    expect(render(r.items[0]!.subject, matchers(r.highlight)!.subject)).toBe('<span><mark class="hit">Quarterly</mark> report</span>');
    const plain = await listMessages(ctx.mailboxId, listQuerySchema.parse({ view: "all", conversation: false }));
    expect(plain.highlight).toBeUndefined();
  });
});
