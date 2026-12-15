import { afterAll, describe, expect, it } from "vitest";
import { CATALOGS, setLanguage } from "@/client/i18n";
import { FIXED, NOT_FOUND, PATTERNS, translateServerMessage } from "@/client/apps/server-messages";

describe("server messages in the interface language", () => {
  afterAll(() => setLanguage("en"));

  it("every pattern and fixed message has a translation in every language", () => {
    for (const lang of Object.keys(CATALOGS) as (keyof typeof CATALOGS)[]) {
      for (const key of [...NOT_FOUND, ...FIXED, ...PATTERNS]) expect(CATALOGS[lang][key], `${lang}: ${key}`).toBeTruthy();
    }
  });

  it("translates fixed messages, fills in values, and leaves unknown text alone", () => {
    setLanguage("de");
    expect(translateServerMessage("Message not found")).toBe("Nachricht nicht gefunden");
    expect(translateServerMessage("A group can have at most 500 members")).toBe("Eine Gruppe kann höchstens 500 Mitglieder haben");
    expect(translateServerMessage("The rule \"Old mail\" deletes mail after 30 days. Lengthen or turn it off first."))
      .toBe("Die Regel „Old mail“ löscht E-Mails nach 30 Tagen. Verlängern oder deaktivieren Sie sie zuerst.");
    // The more specific pattern wins ("… and 3 more"), and a message inside a message is translated too.
    expect(translateServerMessage("Your organization's mail policy does not allow sending to a@x.com, b@y.com and 3 more"))
      .toBe("Die Mail-Richtlinie Ihrer Organisation erlaubt das Senden an a@x.com, b@y.com und 3 weitere nicht");
    expect(translateServerMessage("Message not found (2 tries left)")).toBe("Nachricht nicht gefunden (noch 2 Versuche)");
    expect(translateServerMessage("Something only the server knows about")).toBe("Something only the server knows about");
  });

  it("a pattern that names a value twice only matches when both are the same", () => {
    setLanguage("es");
    expect(translateServerMessage("b.com is an alias of a.com. Add the address on a.com instead."))
      .toBe("b.com es un alias de a.com. Añade la dirección en a.com.");
    // The server's fallback wording differs between the two places: not this pattern, so the English stays.
    const mixed = "b.com is an alias of another domain. Add the address on that domain instead.";
    expect(translateServerMessage(mixed)).toBe(mixed);
  });

  it("in English every message comes back unchanged", () => {
    setLanguage("en");
    for (const m of ["A group can have at most 500 members", "Message not found", "Message not found (1 try left)"]) expect(translateServerMessage(m)).toBe(m);
  });
});
