import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CATALOGS } from "@/client/i18n";

/** Every literal key passed to t("…") or tr("…") in src (outside the catalogs), with the file it is in. */
function usedKeys(): { key: string; file: string }[] {
  const out: { key: string; file: string }[] = [];
  const root = path.join(__dirname, "..", "src");
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "i18n") walk(p); }
      else if (/\.tsx?$/.test(e.name)) {
        const text = fs.readFileSync(p, "utf8");
        for (const m of text.matchAll(/(?<![\w.$])(?:t|tr)\(\s*("(?:[^"\\\n]|\\.)*")\s*[,)]/g)) {
          out.push({ key: JSON.parse(m[1]!) as string, file: path.relative(root, p).replace(/\\/g, "/") });
        }
      }
    }
  };
  walk(root);
  return out;
}

describe("translations of the texts in use", () => {
  it("every literal t(\"…\") / tr(\"…\") text has a translation", () => {
    const es = CATALOGS.es as Record<string, string>;
    const missing = [...new Set(usedKeys().filter(({ key }) => !(key in es)).map(({ key, file }) => `${file}: ${key}`))];
    expect(missing).toEqual([]);
  });
});
