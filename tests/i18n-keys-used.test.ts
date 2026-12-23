import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CATALOGS } from "@/client/i18n";

const STR = /"(?:[^"\\\n]|\\.)*"/.source;

/** From `open` (just after an opening bracket), the index of the matching close, skipping strings, templates and comments. */
function closeOf(text: string, open: number): number {
  let depth = 1;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") { if (--depth === 0) return i; }
  }
  return text.length;
}

/** Split the text between brackets at its top-level commas. */
function topLevel(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") { for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++; }
    else if (c === "(" || c === "[" || c === "{") i = closeOf(text, i + 1);
    else if (c === ",") { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

const literal = (s: string): string | null => (new RegExp(`^${STR}$`).test(s) ? (JSON.parse(s) as string) : null);

/** Texts a file passes to t() / tr(), directly or in the ways the app translates later. */
function keysIn(text: string): string[] {
  const out: string[] = [];
  // 1. t("…") / tr("…"), and the branches of a choice inside the first argument: t(a ? "X" : "Y"), t(x ?? "Y").
  for (const m of text.matchAll(/(?<![\w.$])(?:t|tr)\(/g)) {
    const start = m.index + m[0].length;
    const arg = topLevel(text.slice(start, closeOf(text, start)))[0] ?? "";
    const whole = literal(arg);
    if (whole !== null) { out.push(whole); continue; }
    if (!/[?]/.test(arg.replace(/\?\./g, ""))) continue;
    for (const b of arg.matchAll(new RegExp(`(?:\\?\\??|:)\\s*(${STR})\\s*(?=$|:|\\))`, "g"))) out.push(JSON.parse(b[1]!) as string);
  }
  // 2. Dialog options the dialogs translate themselves: askConfirm(…, { title: "…", ok: "…" }) (apps/dialogs.tsx).
  for (const m of text.matchAll(/(?<![\w.$])(?:askConfirm|askPrompt|askPassword)\(/g)) {
    const start = m.index + m[0].length;
    const call = text.slice(start, closeOf(text, start));
    for (const o of call.matchAll(new RegExp(`(?<![\\w$])(?:title|ok)\\s*:\\s*(${STR})`, "g"))) out.push(JSON.parse(o[1]!) as string);
  }
  // 3. Label tables: const NAME: [value, string][] = [[x, "Label"], …], translated later through a destructured name
  //    (NAME.map(([v, l]) => … t(l) …), also through a filtered copy: const shown = NAME.filter(…)).
  for (const m of text.matchAll(/(?:^|\n)[ \t]*(?:export )?const ([A-Z][A-Z0-9_]*)\s*:\s*\[[^=\n]*\]\[\]\s*=\s*\[/g)) {
    const name = m[1]!;
    const body = text.slice(m.index + m[0].length, closeOf(text, m.index + m[0].length));
    const aliases = [name, ...[...text.matchAll(new RegExp(`const (\\w+) = ${name}\\.(?:filter|slice)\\(`, "g"))].map((a) => a[1]!)];
    const positions = new Set<number>();
    for (const a of aliases) {
      for (const d of text.matchAll(new RegExp(`(?<![\\w$])${a}\\.(?:map|filter|find|forEach|flatMap)\\(\\(\\[([^\\]]*)\\]`, "g"))) {
        // Only inside that callback: the same short name (l, label) is often used for other tables in the file.
        const open = d.index + d[0].indexOf("(") + 1;
        const callback = text.slice(open, closeOf(text, open));
        d[1]!.split(",").map((s) => s.trim()).forEach((v, i) => {
          if (/^[\w$]+$/.test(v) && new RegExp(`(?<![\\w.$])(?:t|tr)\\(\\s*${v.replace(/\$/g, "\\$")}(?![\\w$])`).test(callback)) positions.add(i);
        });
      }
    }
    if (!positions.size) continue;
    for (const tuple of topLevel(body)) {
      if (!tuple.startsWith("[")) continue;
      const items = topLevel(tuple.slice(1, closeOf(tuple, 1)));
      for (const i of positions) { const s = items[i] !== undefined ? literal(items[i]!) : null; if (s !== null) out.push(s.trim()); }
    }
  }
  return out.filter((k) => k.trim() !== "");
}

/** Every text passed to t() / tr() in src (outside the catalogs), with the file it is in. */
function usedKeys(): { key: string; file: string }[] {
  const out: { key: string; file: string }[] = [];
  const root = path.join(__dirname, "..", "src");
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "i18n") walk(p); }
      else if (/\.tsx?$/.test(e.name)) {
        const file = path.relative(root, p).replace(/\\/g, "/");
        for (const key of keysIn(fs.readFileSync(p, "utf8"))) out.push({ key, file });
      }
    }
  };
  walk(root);
  return out;
}

describe("translations of the texts in use", () => {
  it("finds texts in choices, dialog options and label tables", () => {
    const src = `
      const KINDS: [string | null, string][] = [[null, "All files"], ["pdf", "PDFs"]];
      const ICONS: [string, string][] = [["a", "#fff"]];
      const shown = KINDS.filter(([k]) => k);
      shown.map(([k, l]) => <b>{t(l)}</b>);
      ICONS.map(([k, c]) => c);
      t(a === "x" ? "Not a newsletter" : "Not a notification", { n: 1 });
      tr(x ?? "Fallback");
      t(m.label);
      askConfirm(tr("Delete it?"), { ok: "Delete", title: "Delete file", danger: true });
      call({ ok: "not a dialog" });`;
    expect(keysIn(src).sort()).toEqual(["All files", "Delete file", "Delete it?", "Delete", "Fallback", "Not a newsletter", "Not a notification", "PDFs"].sort());
  });

  it("every text passed to t() / tr() has a translation", () => {
    const es = CATALOGS.es as Record<string, string>;
    const missing = [...new Set(usedKeys().filter(({ key }) => !(key in es)).map(({ key, file }) => `${file}: ${key}`))];
    expect(missing).toEqual([]);
  });
});
