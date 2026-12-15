import { describe, expect, it } from "vitest";
import { storedHeaders } from "@/server/mail/ingest";
import { groupRelayRaw, storedVerdict } from "@/server/mail/delivery";
import { loopHops, loopsThrough } from "@/server/mail/forwarding";
import { MAX_REFERENCES, parseReferencesHeader } from "@/server/mail/threading";
import { isInternalAddress } from "@/server/migration/source";
import { HeuristicClassifier } from "@/server/mail/spam";

const line = (key: string, value: string) => ({ key, line: `${key}: ${value}` });

describe("stored headers", () => {
  it("records the envelope sender as Return-Path, replacing one the message brought", () => {
    const h = storedHeaders([line("return-path", "<forged@x.test>"), line("subject", "Hi")], "real@sender.test");
    expect(h[0]).toEqual(["return-path", "Return-Path: <real@sender.test>"]);
    expect(h.filter(([k]) => k === "return-path")).toHaveLength(1);
    expect(storedHeaders([], "")[0]).toEqual(["return-path", "Return-Path: <>"]);
  });
  it("keeps imports' own Return-Path", () => {
    expect(storedHeaders([line("return-path", "<a@b.test>")], null)).toEqual([["return-path", "return-path: <a@b.test>"]]);
  });
  it("keeps the headers automatic replies check, even after a long Received chain", () => {
    const lines = [...Array.from({ length: 300 }, (_, i) => line("received", `hop ${i}`)), line("auto-submitted", "auto-generated")];
    const h = storedHeaders(lines, "x@y.test");
    expect(h.some(([k]) => k === "auto-submitted")).toBe(true);
    expect(h.length).toBeLessThanOrEqual(1 + 200 + 50);
  });
});

describe("forwarding and relay loops", () => {
  it("reads one hop per line and comma-joined lists alike", () => {
    const lines = [line("x-relaymail-loop", "a@x.test"), line("x-relaymail-loop", "b@x.test, c@x.test")];
    expect(loopHops(lines)).toEqual(["a@x.test", "b@x.test", "c@x.test"]);
    expect(loopsThrough(lines, "C@x.test")).toBe(true);
    expect(loopsThrough([line("x-relaymail-loop", "1@x, 2@x, 3@x, 4@x, 5@x")], "z@x")).toBe(true);
  });
  it("marks relayed group mail and adds list headers only when missing", () => {
    const out = groupRelayRaw(Buffer.from("From: a@b.test\r\nSubject: hi\r\n\r\nbody"), "team@org.test").toString("latin1");
    expect(out).toMatch(/^X-Relaymail-Loop: team@org\.test\r\nX-Relaymail-Relayed: team@org\.test; t=[0-9a-f]{32}\r\nList-Id: <team\.org\.test>\r\nPrecedence: list\r\nFrom:/);
    const listed = groupRelayRaw(Buffer.from("List-Id: <other.list>\r\nPrecedence: bulk\r\n\r\nx"), "team@org.test").toString("latin1");
    expect(listed.match(/^List-Id:/gim)).toHaveLength(1);
    expect(listed.match(/^Precedence:/gim)).toHaveLength(1);
  });
});

describe("stored authentication verdicts", () => {
  it("become authentication results (an ARC-excused DMARC failure counts as a pass)", () => {
    expect(storedVerdict({ spf: "pass", dmarc: "fail", arc: "pass", dmarcOverride: "arc:fwd.test" })).toEqual({ spf: "pass", dmarc: "pass" });
    expect(storedVerdict({ dmarc: "fail", dmarcPolicy: "reject" })).toEqual({ dmarc: "fail", dmarcPolicy: "reject" });
  });
});

describe("References", () => {
  it("keeps the first and the latest ids of a huge list", () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `<m${i}@x.test>`);
    const out = parseReferencesHeader(ids.join(" "));
    expect(out).toHaveLength(MAX_REFERENCES);
    expect(out[0]).toBe("<m0@x.test>");
    expect(out[out.length - 1]).toBe("<m4999@x.test>");
  });
});

describe("internal addresses", () => {
  it("blocks IPv4 hidden in 6to4, Teredo and local NAT64", () => {
    expect(isInternalAddress("2002:7f00:1::1")).toBe(true); // 6to4 of 127.0.0.1
    expect(isInternalAddress("2002:0a00:0001::1")).toBe(true); // 6to4 of 10.0.0.1
    expect(isInternalAddress("2002:0808:0808::1")).toBe(false); // 6to4 of 8.8.8.8
    expect(isInternalAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true); // Teredo
    expect(isInternalAddress("64:ff9b:1::a00:1")).toBe(true);
    expect(isInternalAddress("2606:4700:4700::1111")).toBe(false);
  });
});

describe("organization allow list", () => {
  const c = new HeuristicClassifier();
  const base = { from: "ceo@partner.test", subject: "Invoice", text: "Please pay", html: null, headers: new Map([["message-id", "x"], ["date", "y"]]), recipientCount: 1, lists: { allow: [], block: [], trusted: [], reject: [] } };
  it("doesn't let a forged allowed sender past DMARC", () => {
    expect(c.classify({ ...base, auth: { dmarc: "fail", dmarcPolicy: "reject" }, orgAllowed: true }).action).toBe("reject");
    expect(c.classify({ ...base, auth: { dmarc: "pass" }, orgAllowed: true }).skipped).toBe("allowlisted");
  });
});
