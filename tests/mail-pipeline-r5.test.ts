import "./helpers";
import { describe, expect, it } from "vitest";
import { dataAnswer } from "@/server/mail/smtp-answer";
import { relayedBy, relayHeader } from "@/server/mail/relay-tag";
import { groupRelayRaw } from "@/server/mail/delivery";
import { replyKey } from "@/server/jobs/handlers";
import type { RecipientResult } from "@/server/mail/ingest";

const r = (address: string, status: RecipientResult["status"], extra: Partial<RecipientResult> = {}): RecipientResult => ({ address, status, ...extra });

describe("the MX's answer to DATA", () => {
  it("accepts mail with nothing to deliver here (a group with only outside members)", () => {
    expect(dataAnswer([]).code).toBe(250);
  });
  it("defers (452) only when nobody got it and a directly addressed mailbox is full", () => {
    expect(dataAnswer([r("a@x.test", "over_quota")]).code).toBe(452);
    expect(dataAnswer([r("a@x.test", "over_quota"), r("b@x.test", "unknown")]).code).toBe(452);
  });
  it("accepts when someone got it, listing the full direct recipients for a report", () => {
    const a = dataAnswer([r("a@x.test", "delivered"), r("b@x.test", "over_quota", { senderVerified: true })]);
    expect(a.code).toBe(250);
    expect(a.fullDirect.map((x) => x.address)).toEqual(["b@x.test"]);
  });
  it("never defers for a group's members, whose outcome isn't the sender's", () => {
    expect(dataAnswer([r("team@x.test", "over_quota", { viaGroup: true }), r("team@x.test", "over_quota", { viaGroup: true })]).code).toBe(250);
  });
  it("refuses when every recipient refused it or is gone", () => {
    expect(dataAnswer([r("a@x.test", "rejected", { reason: "552 5.7.1 bad file" })])).toMatchObject({ code: 552, message: "5.7.1 bad file" });
    expect(dataAnswer([r("a@x.test", "unknown")]).code).toBe(550);
    expect(dataAnswer([r("a@x.test", "rejected"), r("b@x.test", "over_quota")]).code).toBe(550);
  });
});

describe("a group's relay marker", () => {
  const head = (line: string) => [{ key: line.slice(0, line.indexOf(":")).toLowerCase(), line }];
  it("is recognised only with this server's key, for this group and message", () => {
    const h = relayHeader("team@org.test", "<m1@x.test>");
    expect(relayedBy(head(h), "team@org.test", "<m1@x.test>")).toBe(true);
    expect(relayedBy(head(h), "team@org.test", "<m2@x.test>")).toBe(false);
    expect(relayedBy(head(h), "other@org.test", "<m1@x.test>")).toBe(false);
    // An outside sender adding a marker of their own can't stop the relay.
    expect(relayedBy(head(`X-Relaymail-Relayed: team@org.test; t=${"0".repeat(32)}`), "team@org.test", "<m1@x.test>")).toBe(false);
  });
  it("is added to relayed copies, which then count as relayed", () => {
    const out = groupRelayRaw(Buffer.from("Message-ID: <m1@x.test>\r\nSubject: hi\r\n\r\nbody"), "team@org.test").toString("latin1");
    const lines = out.split("\r\n\r\n")[0]!.split("\r\n").map((l) => ({ key: l.slice(0, l.indexOf(":")).toLowerCase(), line: l }));
    expect(relayedBy(lines, "team@org.test", "<m1@x.test>")).toBe(true);
  });
  it("handles bare-LF messages: matching line endings, and a body line doesn't count as a header", () => {
    const out = groupRelayRaw(Buffer.from("Subject: hi\n\nList-Id: <in.the.body>\n"), "team@org.test").toString("latin1");
    expect(out).not.toMatch(/\r\n/);
    expect(out.split("\n\n")[0]).toMatch(/^List-Id: <team\.org\.test>$/m);
  });
});

describe("automatic replies: once per sender", () => {
  it("counts a sender with a new envelope address per message (VERP, SRS) by its From", () => {
    expect(replyKey("bounces+1a2b3c4d5e@mail.shop.test", "news@shop.test")).toBe("news@shop.test");
    expect(replyKey("SRS0=abcd=xy=example.test=ann@fwd.test", "ann@example.test")).toBe("ann@example.test");
    expect(replyKey("Ann@Example.test", "ann@example.test")).toBe("ann@example.test");
  });
});
