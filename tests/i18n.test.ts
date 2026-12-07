import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CATALOGS, translate } from "@/client/i18n";
import { isLang, LANGUAGES, pickLanguage } from "@/lib/languages";
import { preferencesSchema } from "@/server/settings/preferences";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** Every .ts/.tsx file under src, as one string (to check catalog keys are still used). */
function sources(): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "i18n") walk(p); }
      else if (/\.tsx?$/.test(e.name)) out.push(fs.readFileSync(p, "utf8"));
    }
  };
  walk(path.join(__dirname, "..", "src"));
  return out.join("\n");
}

describe("translations", () => {
  const langs = Object.keys(CATALOGS) as (keyof typeof CATALOGS)[];
  const reference = CATALOGS.es;

  it("every language translates the same texts, keeping {placeholders}", () => {
    for (const lang of langs) {
      const cat = CATALOGS[lang];
      expect(Object.keys(cat).sort(), lang).toEqual(Object.keys(reference).sort());
      for (const [key, value] of Object.entries(cat)) {
        expect(value.trim(), `${lang}: ${key}`).not.toBe("");
        expect(placeholders(value), `${lang}: ${key}`).toEqual(placeholders(key));
      }
    }
  });

  it("has no texts the interface no longer uses", () => {
    const src = sources();
    const unused = Object.keys(reference).filter((k) => !k.startsWith("folder.") && !src.includes(JSON.stringify(k)));
    expect(unused).toEqual([]);
  });

  it("looks up, fills in values, and falls back to English", () => {
    expect(translate("de", "Moved to {name}", { name: "Rechnungen" })).toBe("Nach Rechnungen verschoben");
    expect(translate("fil", "{n} selected", { n: 3 })).toBe("3 ang napili");
    expect(translate("fr", "Not translated yet {x}", { x: 1 })).toBe("Not translated yet 1");
    expect(translate("en", "Send")).toBe("Send");
  });

  it("picks the browser's language when it is supported", () => {
    expect(pickLanguage(["es-MX", "en-US"])).toBe("es");
    expect(pickLanguage(["tl-PH"])).toBe("fil");
    expect(pickLanguage(["ja-JP", "pt-BR"])).toBe("pt");
    expect(pickLanguage(["ja-JP"])).toBe("en");
    expect(LANGUAGES.every((l) => isLang(l.code))).toBe(true);
  });

  it("stores the choice in preferences, ignoring unknown languages", () => {
    expect(preferencesSchema.parse({}).region.language).toBe("auto");
    expect(preferencesSchema.parse({ region: { language: "fil" } }).region.language).toBe("fil");
    expect(preferencesSchema.parse({ region: { language: "xx" } }).region.language).toBe("auto");
  });
});
