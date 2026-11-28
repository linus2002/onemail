import { describe, expect, it } from "vitest";
import { evaluateFilters, filterInputSchema, type RuleFilter, type RuleMessage } from "@/server/mail/rules";
import { parseSearchQuery } from "@/server/mail/search-query";
import { normalizeSubject, threadCandidateIds, parseReferencesHeader } from "@/server/mail/threading";
import { sanitizeEmailHtml, htmlToText } from "@/server/mail/sanitize";
import { parseAddressList, assertHeaderSafe, isValidEmail } from "@/server/mail/address";
import { HeuristicClassifier } from "@/server/mail/spam";
import { priorityFromHeaders } from "@/server/mail/ingest";
import { base32Decode, base32Encode, decryptSecret, encryptSecret, hashPassword, hotp, totp, verifyPassword, verifyTotp } from "@/server/security/crypto";
import { backoffMs } from "@/server/platform/jobs";

const msg = (over: Partial<RuleMessage> = {}): RuleMessage => ({
  from: "alice@vendor.com", to: ["me@acme.test"], cc: [], bcc: [], deliveredTo: "me@acme.test",
  subject: "Invoice #42", content: "Please pay", priority: "normal", attachments: [], mailboxAddresses: ["me@acme.test"], ...over,
});
const F = "00000000-0000-4000-8000-000000000001";
const G = "00000000-0000-4000-8000-000000000002";
const T1 = "00000000-0000-4000-8000-0000000000a1";
const T2 = "00000000-0000-4000-8000-0000000000a2";
const filter = (over: Partial<RuleFilter>): RuleFilter => ({ id: crypto.randomUUID(), enabled: true, position: 0, match: "all", conditions: [], actions: [], stopProcessing: false, ...over });

describe("rules engine", () => {
  it("matches all/any conditions and applies first-wins one-time actions", () => {
    const plan = evaluateFilters([
      filter({ position: 1, conditions: [{ field: "subject", op: "contains", value: "invoice" }], actions: [{ type: "move", folderId: F }, { type: "tag", tagId: T1 }] }),
      filter({ position: 2, match: "any", conditions: [{ field: "from", op: "ends_with", value: "@vendor.com" }, { field: "subject", op: "is", value: "x" }], actions: [{ type: "move", folderId: G }, { type: "tag", tagId: T2 }] }),
    ], msg());
    expect(plan.moveToFolderId).toBe(F); // first filter wins
    expect(plan.tagIds).toEqual([T1, T2]); // tags accumulate
    expect(plan.matched).toHaveLength(2);
  });
  it("respects stop processing, ordering and disabled filters", () => {
    const plan = evaluateFilters([
      filter({ position: 2, match: "always", actions: [{ type: "flag", flag: "info" }] }),
      filter({ position: 1, match: "always", actions: [{ type: "mark_read" }], stopProcessing: true }),
      filter({ position: 0, enabled: false, match: "always", actions: [{ type: "delete" }] }),
    ], msg());
    expect(plan.read).toBe(true);
    expect(plan.flag).toBeUndefined();
    expect(plan.delete).toBeUndefined();
  });
  it("handles negative operators across address lists, only-me and attachments", () => {
    expect(evaluateFilters([filter({ conditions: [{ field: "to_cc", op: "not_contains", value: "boss" }], actions: [{ type: "mark_read" }] })], msg({ cc: ["boss@acme.test"] })).read).toBeUndefined();
    expect(evaluateFilters([filter({ conditions: [{ field: "to", op: "only_me" }], actions: [{ type: "mark_read" }] })], msg()).read).toBe(true);
    expect(evaluateFilters([filter({ conditions: [{ field: "has_attachment", op: "is_true" }, { field: "attachment_name", op: "ends_with", value: ".pdf" }], actions: [{ type: "archive" }] })],
      msg({ attachments: [{ filename: "INV.PDF", contentType: "application/pdf" }] })).archive).toBe(true);
    expect(evaluateFilters([filter({ conditions: [{ field: "priority", op: "is_higher_than", value: "normal" }], actions: [{ type: "archive" }] })], msg({ priority: "high" })).archive).toBe(true);
  });
  it("validates filter definitions like the reference product", () => {
    expect(filterInputSchema.safeParse({ name: "x", direction: "incoming", match: "any", conditions: [{ field: "from", op: "is", value: "a@b.c" }], actions: [{ type: "delete" }] }).success).toBe(false);
    expect(filterInputSchema.safeParse({ name: "x", direction: "outgoing", match: "always", conditions: [], actions: [{ type: "forward", to: "a@b.co" }] }).success).toBe(false);
    expect(filterInputSchema.safeParse({ name: "x", direction: "outgoing", match: "always", conditions: [], actions: [{ type: "auto_bcc", address: "a@b.co" }] }).success).toBe(true);
  });
});

describe("search query parser", () => {
  it("parses operators, quotes and negation", () => {
    const q = parseSearchQuery('from:alice subject:"quarterly report" is:unread has:attachment -tag:spam larger:2M after:2026-01-01 budget');
    expect(q.errors).toEqual([]);
    expect(q.terms).toEqual([
      { kind: "field", field: "from", value: "alice", negate: false },
      { kind: "field", field: "subject", value: "quarterly report", negate: false },
      { kind: "is", state: "unread", negate: false },
      { kind: "has_attachment", negate: false },
      { kind: "tag", tag: "spam", negate: true },
      { kind: "size", op: "larger", bytes: 2 * 1024 * 1024 },
      { kind: "date", op: "after", date: new Date("2026-01-01T00:00:00Z") },
      { kind: "text", value: "budget", negate: false },
    ]);
  });
  it("reports invalid values instead of guessing", () => {
    expect(parseSearchQuery("before:yesterday is:weird").errors).toHaveLength(2);
  });
});

describe("threading", () => {
  it("normalizes reply/forward prefixes in several languages", () => {
    expect(normalizeSubject("Re: RE: Fwd: AW: Budget  plan")).toBe("budget plan");
    expect(normalizeSubject("Re[2]: hello")).toBe("hello");
  });
  it("orders candidates nearest-parent first", () => {
    expect(threadCandidateIds("<c@x>", ["<a@x>", "<b@x>", "<c@x>"])).toEqual(["<c@x>", "<b@x>", "<a@x>"]);
    expect(parseReferencesHeader("<a@x> <b@x>\r\n <c@x>")).toEqual(["<a@x>", "<b@x>", "<c@x>"]);
  });
});

describe("HTML sanitization", () => {
  it("removes scripts, handlers, forms and javascript URLs", () => {
    const { html } = sanitizeEmailHtml('<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:alert(1)">x</a><form><input></form><iframe src="//e"></iframe></p>', { allowRemoteImages: true });
    expect(html).not.toMatch(/script|onclick|javascript:|<form|<iframe|<input/i);
    expect(html).toContain("Hi");
  });
  it("blocks remote images until allowed and resolves cid images", () => {
    const r = sanitizeEmailHtml('<img src="https://track.example/p.gif"><img src="cid:logo1">', { allowRemoteImages: false, resolveCid: (c) => (c === "logo1" ? "/api/a/1" : undefined) });
    expect(r.blockedRemoteImages).toBe(1);
    expect(r.html).toContain('data-remote-src="https://track.example/p.gif"');
    expect(r.html).toContain('src="/api/a/1"');
  });
  it("forces safe link targets and strips dangerous CSS", () => {
    const { html } = sanitizeEmailHtml('<a href="https://x.test" style="background:url(javascript:x)">x</a>', { allowRemoteImages: true });
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).not.toContain("url(");
  });
  it("converts HTML to text", () => {
    expect(htmlToText("<p>Hello&nbsp;<b>you</b></p><p>Bye</p>")).toBe("Hello you\nBye");
  });
});

describe("addresses", () => {
  it("parses display names, quotes and separators", () => {
    expect(parseAddressList('"Doe, Jane" <Jane@X.com>; bob@y.org, Carl <c@z.io>')).toEqual([
      { name: "Doe, Jane", address: "jane@x.com" }, { address: "bob@y.org" }, { name: "Carl", address: "c@z.io" },
    ]);
  });
  it("prevents header injection", () => {
    expect(() => assertHeaderSafe("Hi\r\nBcc: evil@x.com")).toThrow();
    expect(isValidEmail("a@b")).toBe(false);
    expect(isValidEmail("first.last+tag@sub.example.co")).toBe(true);
  });
});

describe("spam engine", () => {
  const base = { from: "x@spam.test", subject: "Hello", text: "hi", html: null, headers: new Map([["message-id", "1"], ["date", "d"]]), auth: {}, recipientCount: 1, lists: { allow: [], block: [], trusted: [], reject: [] } };
  const c = new HeuristicClassifier();
  it("scores authentication failures and spam content", () => {
    expect(c.classify({ ...base, auth: { spf: "fail", dmarc: "fail" } }).action).toBe("spam");
    expect(c.classify(base).action).toBe("deliver");
  });
  it("applies sender lists with domain entries", () => {
    expect(c.classify({ ...base, lists: { ...base.lists, reject: ["@spam.test"] } }).action).toBe("reject");
    expect(c.classify({ ...base, auth: { dmarc: "fail", spf: "fail" }, lists: { ...base.lists, allow: ["x@spam.test"] } }).action).toBe("deliver");
    expect(c.classify({ ...base, lists: { ...base.lists, block: ["x@spam.test"] } }).action).toBe("spam");
  });
});

describe("priority headers", () => {
  it("maps X-Priority and Importance", () => {
    expect(priorityFromHeaders((n) => (n === "x-priority" ? "1 (Highest)" : undefined))).toBe("high");
    expect(priorityFromHeaders((n) => (n === "importance" ? "low" : undefined))).toBe("low");
    expect(priorityFromHeaders(() => undefined)).toBe("normal");
  });
});

describe("security primitives", () => {
  it("hashes and verifies passwords", async () => {
    const h = await hashPassword("correct horse battery");
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("wrong", h)).toBe(false);
  });
  it("encrypts secrets with authentication", () => {
    const enc = encryptSecret("imap-password");
    expect(decryptSecret(enc)).toBe("imap-password");
    const tampered = enc.slice(0, -2) + (enc.endsWith("A") ? "B" : "A") + enc.slice(-1);
    expect(() => decryptSecret(tampered)).toThrow();
  });
  it("implements RFC 4226/6238 test vectors", () => {
    const key = Buffer.from("12345678901234567890");
    expect(hotp(key, 0)).toBe("755224");
    expect(hotp(key, 9)).toBe("520489");
    const secret = base32Encode(key);
    expect(base32Decode(secret).equals(key)).toBe(true);
    expect(totp(secret, 59_000)).toBe("287082"); // RFC 6238 T=59 (6-digit truncation)
    expect(verifyTotp(secret, totp(secret, Date.now()))).toBe(true);
  });
  it("computes bounded exponential backoff", () => {
    expect(backoffMs(1, () => 0.5)).toBe(30_000);
    expect(backoffMs(3, () => 0.5)).toBe(120_000);
    expect(backoffMs(50, () => 0.5)).toBe(6 * 3600_000);
  });
});
