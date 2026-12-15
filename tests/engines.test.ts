import { describe, expect, it } from "vitest";
import { conditionSchema, evaluateCondition, evaluateFilters, filterInputSchema, type RuleFilter, type RuleMessage } from "@/server/mail/rules";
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
  it("follows the sender's published DMARC policy by default", () => {
    const fail = (dmarcPolicy?: string) => c.classify({ ...base, auth: { dmarc: "fail", dmarcPolicy, dmarcDomain: "spam.test" } });
    const rejected = fail("reject");
    expect(rejected.action).toBe("reject");
    expect(rejected.smtpReason).toBe("550 5.7.1 Unauthenticated email from spam.test is not accepted due to the domain's DMARC policy");
    expect(rejected.reasons).toEqual(["DMARC fail (spam.test publishes p=reject)"]);
    expect(fail("quarantine").action).toBe("spam");
    expect(fail("none")).toMatchObject({ action: "deliver", score: 4 }); // scored only
    expect(fail(undefined).action).toBe("deliver"); // no record found
    expect(fail("constructor").action).toBe("deliver"); // unknown values are ignored
  });
  it("applies the policy only to an actual DMARC fail", () => {
    for (const dmarc of ["pass", "temperror", "none"]) {
      expect(c.classify({ ...base, auth: { dmarc, dmarcPolicy: "reject" } }).action).toBe("deliver");
    }
  });
  it("lets the organization override the sender's policy", () => {
    const auth = { dmarc: "fail", dmarcPolicy: "reject" };
    expect(c.classify({ ...base, auth, policy: { dmarcFail: "score" } }).action).toBe("deliver");
    expect(c.classify({ ...base, auth, policy: { dmarcFail: "quarantine" } }).action).toBe("quarantine");
    // An allowed server (by IP) is trusted outright; an allowed address or domain isn't proof of who sent it.
    expect(c.classify({ ...base, auth, orgAllowedByIp: true }).action).toBe("deliver");
    expect(c.classify({ ...base, auth, orgAllowed: true }).action).toBe("reject");
    expect(c.classify({ ...base, auth: { dmarc: "pass" }, orgAllowed: true, subject: "YOU HAVE WON!!!" })).toMatchObject({ action: "deliver", skipped: "allowlisted" });
    // A person's own allowed list does not beat a forged-sender rejection.
    expect(c.classify({ ...base, auth, lists: { ...base.lists, allow: ["x@spam.test"] } }).action).toBe("reject");
  });
  it("keeps sender text out of the SMTP reply", () => {
    const v = c.classify({ ...base, from: "x@evil.test\r\n250 OK", auth: { dmarc: "fail", dmarcPolicy: "reject" } });
    expect(v.smtpReason).toBe("550 5.7.1 Unauthenticated email from evil.test250ok is not accepted due to the domain's DMARC policy");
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
    // Always change the character (the old version left it as is about 1 time in 64, so the test flaked).
    const c = enc.at(-2)!;
    const tampered = enc.slice(0, -2) + (c === "A" ? "B" : "A") + enc.slice(-1);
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

describe("filter condition: when mail arrives", () => {
  const msg = (iso: string, timeZone = "Europe/Berlin") => ({
    from: "a@b.example", to: [], cc: [], bcc: [], deliveredTo: "", subject: "", content: "", priority: "normal" as const,
    attachments: [], mailboxAddresses: [], receivedAt: new Date(iso), timeZone,
  });
  const cond = (value: string[], op: "between" | "not_between" = "between") => conditionSchema.parse({ field: "received_at", op, value });

  it("matches a time-of-day window on the owner's clock, also across midnight", () => {
    const afterHours = cond(["18:00", "08:00"]);
    expect(evaluateCondition(afterHours, msg("2026-06-01T20:30:00Z"))).toBe(true); // 22:30 in Berlin
    expect(evaluateCondition(afterHours, msg("2026-06-01T04:00:00Z"))).toBe(true); // 06:00
    expect(evaluateCondition(afterHours, msg("2026-06-01T10:00:00Z"))).toBe(false); // 12:00
    expect(evaluateCondition(afterHours, msg("2026-06-01T10:00:00Z", "Pacific/Auckland"))).toBe(true); // 22:00 in Auckland
    expect(evaluateCondition(cond(["09:00", "17:00"], "not_between"), msg("2026-06-01T06:00:00Z"))).toBe(true); // 08:00 is outside 09–17
  });

  it("matches a date range, inclusive", () => {
    const range = cond(["2026-12-24", "2026-12-26"]);
    expect(evaluateCondition(range, msg("2026-12-26T23:30:00Z"))).toBe(false); // 00:30 on the 27th in Berlin (UTC+1)
    expect(evaluateCondition(range, msg("2026-12-24T00:30:00Z"))).toBe(true);
  });

  it("refuses malformed ranges and 'between' on other fields", () => {
    expect(() => conditionSchema.parse({ field: "received_at", op: "between", value: ["18:00", "2026-01-01"] })).toThrow();
    expect(() => conditionSchema.parse({ field: "received_at", op: "between", value: ["2026-02-01", "2026-01-01"] })).toThrow();
    expect(() => conditionSchema.parse({ field: "received_at", op: "contains", value: "x" })).toThrow();
    expect(() => conditionSchema.parse({ field: "subject", op: "between", value: ["a", "b"] })).toThrow();
  });
});

describe("filter match: advanced pattern", () => {
  const base = { from: "boss@acme.example", to: ["me@x.example"], cc: [], bcc: [], deliveredTo: "", subject: "Invoice overdue", content: "", priority: "normal" as const, attachments: [], mailboxAddresses: [] };
  const conds = [
    { field: "from" as const, op: "contains" as const, value: "acme" },
    { field: "from" as const, op: "contains" as const, value: "globex" },
    { field: "subject" as const, op: "contains" as const, value: "newsletter" },
  ];
  const rule = (pattern: string): RuleFilter => ({ id: "f", enabled: true, position: 0, match: "pattern", pattern, conditions: conds, actions: [{ type: "flag", flag: "important" }], stopProcessing: false });
  const hits = (pattern: string, m = base) => evaluateFilters([rule(pattern)], m).matched.length === 1;

  it("combines conditions with and / or / not and brackets", () => {
    expect(hits("(1 or 2) and not 3")).toBe(true);
    expect(hits("(1 or 2) and not 3", { ...base, subject: "Weekly newsletter" })).toBe(false);
    expect(hits("2 or 3")).toBe(false);
    expect(hits("1 || 2 && 3")).toBe(true); // and binds tighter: 1 || (2 && 3)
    expect(hits("!(1)")).toBe(false);
  });

  it("validates patterns when the filter is saved", () => {
    const input = (pattern: string, actions: unknown[] = [{ type: "flag", flag: "important" }]) => filterInputSchema.safeParse({ name: "P", direction: "incoming", match: "pattern", pattern, conditions: conds, actions });
    expect(input("(1 or 2) and not 3").success).toBe(true);
    expect(input("1 and 4").error?.issues[0]?.message).toMatch(/no condition 4/);
    expect(input("(1 or 2").error?.issues[0]?.message).toMatch(/bracket/);
    expect(input("1 2").error?.issues[0]?.message).toMatch(/Unexpected/);
    expect(input("").success).toBe(false);
    expect(input("1 or 2", [{ type: "delete" }]).success).toBe(false);
    expect(input("1 and 2", [{ type: "delete" }]).success).toBe(true);
  });
});

describe("password strength meter", () => {
  it("ranks common, short and repetitive passwords low and long varied ones high", async () => {
    const { passwordStrength } = await import("@/lib/password-strength");
    expect(passwordStrength("password1").score).toBe(0);
    expect(passwordStrength("aaaaaaaaaaaaaaaa").score).toBeLessThanOrEqual(1);
    expect(passwordStrength("ann.lee2024!", ["ann"]).hints).toContain("Don't use your name or email address.");
    expect(passwordStrength("correct horse battery staple").score).toBeGreaterThanOrEqual(3);
    expect(passwordStrength("T7#qL9v!xR2@mZ").score).toBe(4);
    expect(passwordStrength("").score).toBe(0);
  });
});
