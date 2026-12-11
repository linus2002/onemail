import { describe, expect, it } from "vitest";
import { plainQuoteOf, plainSignatureAt, plainSignatureBlock, withPlainSignature } from "@/client/mail/plain-signature";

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
  it("finds an edited signature below a \"> \" quote (a reopened draft) instead of adding a second one", () => {
    const draft = "Thanks\n\nOn Mon, 1 Dec 2026, Ana <ana@example.com> wrote:\n> Hello\n> -- \n> Ana\n\n-- \nBo (edited)\n";
    const at = plainSignatureAt(draft, plainSignatureBlock("Bo"));
    expect(draft.slice(at)).toBe("-- \nBo (edited)\n");
    const out = withPlainSignature(draft, "Bo Smith", { aboveQuote: false });
    expect(out.match(/^-- $/gm)).toHaveLength(1);
    expect(out).toContain("> Hello\n> -- \n> Ana\n");
    expect(out.endsWith("-- \nBo Smith\n")).toBe(true);
  });

  it("never takes the quote's copy of the same signature for the composer's", () => {
    const quoteSig = "\n\nOn Mon, 1 Dec 2026, Bo <bo@example.com> wrote:\nHello\n\n-- \nBo\n";
    const quote = plainQuoteOf(quoteSig);
    const own = plainSignatureBlock("Bo");
    // The composer's signature below the quote, then deleted by hand: the quoted copy stays where it is.
    expect(plainSignatureAt(quoteSig, own, quote)).toBe(-1);
    const out = withPlainSignature(quoteSig, "Bo Smith", { aboveQuote: false, own, quote });
    expect(out).toContain("Hello\n\n-- \nBo\n");
    expect(out.endsWith("-- \nBo Smith\n")).toBe(true);
    // Edited after it was put in: still found after the quote, and the quote is left whole.
    const edited = `${quoteSig}\n-- \nBo, Sales\n`;
    expect(edited.slice(plainSignatureAt(edited, own, quote))).toBe("-- \nBo, Sales\n");
    const swapped = withPlainSignature(edited, "", { aboveQuote: false, own, quote });
    expect(swapped.startsWith(quoteSig)).toBe(true);
    expect(swapped).not.toContain("Bo, Sales");
  });

  it("finds an edited signature below a forwarded message that ended in blank lines", () => {
    const fwd = "\n\n---------- Forwarded message ---------\nFrom: Ana <ana@example.com>\n\nHello\n-- \nAna\n\n\n";
    const quote = plainQuoteOf(fwd);
    expect(quote?.endsWith("Ana")).toBe(true);
    const own = plainSignatureBlock("Bo");
    const first = withPlainSignature(fwd, "Bo", { aboveQuote: false, own: null, quote });
    expect(first.endsWith("Ana\n\n-- \nBo\n")).toBe(true);
    // Edited by hand, so the block put in is no longer there: found again after the quote all the same.
    const edited = first.replace("-- \nBo\n", "-- \nBo, Sales\n");
    const out = withPlainSignature(edited, "Bo Smith", { aboveQuote: false, own, quote });
    expect(out.match(/^-- $/gm)).toHaveLength(2);
    expect(out).toContain("Hello\n-- \nAna\n");
    expect(out.endsWith("-- \nBo Smith\n")).toBe(true);
    expect(out).not.toContain("Bo, Sales");
  });
});
