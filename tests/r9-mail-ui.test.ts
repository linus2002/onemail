/**
 * Ninth audit, mail screens: a confirm's button reads its translated question (red, named after the verb, in every
 * language), tag colours are checked and their chips stay readable, and push notifications write their own words
 * in the recipient's language.
 */
import { afterEach, describe, expect, it } from "vitest";
import { englishOf, setLanguage, t } from "@/client/i18n";
import { confirmButton } from "@/client/apps/confirm-verb";
import { chipText, parseHexColour } from "@/client/mail/colour";
import { pushLanguage, pushText } from "@/server/platform/push-text";

afterEach(() => setLanguage("en"));

describe("askConfirm's button in another language", () => {
  it("is red and named after the verb when the question was translated", () => {
    setLanguage("es");
    const q = t("Delete filter \"{name}\"?", { name: "Facturas" });
    expect(q).not.toMatch(/^Delete/);
    expect(englishOf(q)).toBe("Delete filter \"Facturas\"?");
    const b = confirmButton(q);
    expect(b).toEqual({ ok: "Delete", danger: true });
    expect(t(b.ok)).not.toBe("Delete");
  });

  it("reads a translated sentence with more text after it", () => {
    setLanguage("fr");
    const q = `${t("Permanently delete the {n} messages in Trash?", { n: 3 })}\n\nextra`;
    expect(confirmButton(q)).toEqual({ ok: "Permanently delete", danger: true });
  });

  it("keeps a harmless question blue, and explicit options win", () => {
    setLanguage("de");
    const q = t("Replace the current signature with this design?");
    expect(confirmButton(q).danger).toBe(false);
    expect(confirmButton(q, { ok: "Replace", danger: true })).toEqual({ ok: "Replace", danger: true });
  });

  it("works on English as before", () => {
    expect(confirmButton("Remove this device?")).toEqual({ ok: "Remove", danger: true });
    expect(confirmButton("Make this the default?")).toEqual({ ok: "Make", danger: false });
    expect(confirmButton("Are you sure?")).toEqual({ ok: "OK", danger: false });
  });
});

describe("tag colours", () => {
  it("accepts #rgb and #rrggbb only", () => {
    expect(parseHexColour("#26E")).toBe("#2266ee");
    expect(parseHexColour("2563eb")).toBe("#2563eb");
    expect(parseHexColour(" #2563EB ")).toBe("#2563eb");
    expect(parseHexColour("blue")).toBeNull();
    expect(parseHexColour("#12345")).toBeNull();
    expect(parseHexColour("#2563eb; color: red")).toBeNull();
  });

  it("puts dark text on light chips and white on dark ones", () => {
    expect(chipText("#ffeb3b")).toBe("#111");
    expect(chipText("#ffffff")).toBe("#111");
    expect(chipText("#2563eb")).toBe("#fff");
    expect(chipText("#000")).toBe("#fff");
    expect(chipText("not a colour")).toBe("#fff");
  });
});

describe("push notification words", () => {
  it("follow the interface language, else the region format, else English", () => {
    expect(pushLanguage({ language: "de", locale: "auto" })).toBe("de");
    expect(pushLanguage({ language: "auto", locale: "pt-BR" })).toBe("pt");
    expect(pushLanguage({ language: "auto", locale: "auto" })).toBe("en");
    expect(pushLanguage(undefined)).toBe("en");
    expect(pushText("es", "New message")).toBe("Mensaje nuevo");
    expect(pushText("fr", "(no subject)")).toBe("(sans objet)");
    expect(pushText("en", "New message")).toBe("New message");
  });
});
