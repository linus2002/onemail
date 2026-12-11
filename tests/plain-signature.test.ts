import { describe, expect, it } from "vitest";
import { plainSignatureAt, plainSignatureBlock, withPlainSignature } from "@/client/mail/plain-signature";

const reply = "\n\nOn Mon, 1 Dec 2026, Ana <ana@example.com> wrote:\nHello\n-- \nAna Quoted\nSales\n";

describe("plain-text signature", () => {
  it("ignores the quoted message's signature", () => {
    expect(plainSignatureAt(reply)).toBe(-1);
  });

  it("puts the default signature above the quote, leaving the quoted one alone", () => {
    const out = withPlainSignature(reply, "Bo", { aboveQuote: true });
    expect(out).toContain("-- \nBo\n");
    expect(out).toContain("-- \nAna Quoted\nSales\n");
    expect(out.indexOf("-- \nBo")).toBeLessThan(out.indexOf("wrote:"));
  });

  it("swaps the composer's own signature, not the quoted one, keeping everything after it", () => {
    const first = withPlainSignature(reply, "Bo", { aboveQuote: true });
    const second = withPlainSignature(first, "Bo Smith", { aboveQuote: true });
    expect(second).not.toContain("-- \nBo\n");
    expect(second).toContain("-- \nBo Smith\n");
    expect(second).toContain("Hello\n-- \nAna Quoted\nSales\n");
    expect(withPlainSignature(second, "", { aboveQuote: true })).not.toContain("Bo Smith");
  });

  it("finds a signature placed below the quote by the block it put in", () => {
    const own = plainSignatureBlock("Bo");
    const below = withPlainSignature(reply, "Bo", { aboveQuote: false });
    expect(below.endsWith(own)).toBe(true);
    const swapped = withPlainSignature(below, "Bo Smith", { aboveQuote: false, own });
    expect(swapped).toContain("Ana Quoted\nSales\n");
    expect(swapped.endsWith("-- \nBo Smith\n")).toBe(true);
    expect(swapped).not.toContain("-- \nBo\n");
  });

  it("finds the signature of a new message", () => {
    const body = "Hi\n\n-- \nBo\n";
    expect(plainSignatureAt(body)).toBe(4);
    expect(withPlainSignature(body, "Bo Smith", { aboveQuote: false })).toBe("Hi\n\n-- \nBo Smith\n");
  });
});
