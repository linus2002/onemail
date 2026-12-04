/**
 * BIMI logos are SVG in the "SVG Tiny Portable/Secure" profile (SVG Tiny PS): a small,
 * square, self-contained drawing with no script, links, external references or
 * embedded images. Both the logo an admin uploads for a domain and logos fetched from
 * other senders' BIMI records are checked here, so only static drawings are stored or
 * shown.
 *
 * This is deliberately stricter than "safe to display" (logos are also shown through
 * <img>, which never runs script): anything outside the profile is refused with a
 * reason the admin can act on.
 */
import { DOMParser } from "@xmldom/xmldom";

export const MAX_BIMI_SVG_BYTES = 32 * 1024;
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** Elements of SVG Tiny 1.2 that may appear in a Tiny PS logo (no script, animation, media, links or foreign content). */
const ALLOWED = new Set([
  "svg", "g", "defs", "title", "desc", "use",
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "textArea", "tbreak",
  "linearGradient", "radialGradient", "stop", "solidColor",
]);

export type SvgCheck = { ok: true; svg: string; warnings: string[] } | { ok: false; problems: string[] };

export function checkBimiSvg(input: Buffer | string): SvgCheck {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (buf.length > MAX_BIMI_SVG_BYTES) return { ok: false, problems: [`The file is ${Math.ceil(buf.length / 1024)} KB; BIMI logos can be at most 32 KB.`] };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, "");
  } catch {
    return { ok: false, problems: ["The file isn't UTF-8 text, so it isn't an SVG."] };
  }
  // Entities could expand without limit or point at files: refuse DOCTYPEs outright.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return { ok: false, problems: ["The SVG has a DOCTYPE or ENTITY declaration. Remove it (SVG Tiny PS doesn't allow one)."] };
  if (/<\?(?!xml\s)/i.test(text)) return { ok: false, problems: ["The SVG has processing instructions (such as a stylesheet link). Remove them."] };

  let parseFailed = false;
  const doc = new DOMParser({ errorHandler: { error: () => { parseFailed = true; }, fatalError: () => { parseFailed = true; } } }).parseFromString(text, "image/svg+xml");
  const root = doc?.documentElement;
  if (parseFailed || !root) return { ok: false, problems: ["The file isn't valid SVG (XML) — it couldn't be read."] };
  if (root.localName !== "svg" || root.namespaceURI !== SVG_NS) return { ok: false, problems: ["The file isn't an SVG image (the root element must be <svg> in the SVG namespace)."] };

  const problems: string[] = [];
  const warnings: string[] = [];
  if (root.getAttribute("baseProfile") !== "tiny-ps") problems.push('The <svg> element needs baseProfile="tiny-ps".');
  if (root.getAttribute("version") !== "1.2") problems.push('The <svg> element needs version="1.2".');
  if (root.hasAttribute("x") || root.hasAttribute("y")) problems.push("Remove the x and y attributes from the <svg> element.");

  const children = Array.from(root.childNodes as unknown as ArrayLike<Element>).filter((n) => n.nodeType === 1);
  const title = children.find((c) => c.localName === "title" && c.namespaceURI === SVG_NS);
  if (!title || !(title.textContent ?? "").trim()) problems.push("Add a <title> with the brand name as a direct child of <svg>.");

  const viewBox = (root.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (viewBox.length !== 4 || viewBox.some((n) => !Number.isFinite(n))) problems.push("Add a viewBox to the <svg> element (for example viewBox=\"0 0 512 512\").");
  else if (viewBox[2]! <= 0 || viewBox[3]! <= 0) problems.push("The viewBox has no area.");
  else if (Math.abs(viewBox[2]! - viewBox[3]!) > 1e-6) problems.push(`The logo must be square; its viewBox is ${viewBox[2]} × ${viewBox[3]}.`);

  const refused = new Set<string>();
  const walk = (el: Element) => {
    const name = el.localName ?? el.nodeName;
    if (el.namespaceURI !== SVG_NS) refused.add(`<${el.nodeName}> (not SVG: remove editor data such as Inkscape or Illustrator metadata)`);
    else if (!ALLOWED.has(name)) refused.add(`<${name}>`);
    for (const a of Array.from(el.attributes as unknown as ArrayLike<Attr>)) {
      const an = a.localName ?? a.name;
      const value = a.value ?? "";
      if (/^on/i.test(an)) refused.add(`the ${a.name} attribute (event handlers)`);
      else if (an === "style") refused.add("style attributes (use presentation attributes such as fill= instead)");
      else if (an === "href" && (a.namespaceURI === XLINK_NS || !a.namespaceURI) && !value.trim().startsWith("#")) refused.add(`a link to ${value.slice(0, 60) || "nothing"} (only references inside the file, such as #id, are allowed)`);
      else if (a.namespaceURI && a.namespaceURI !== XLINK_NS && a.namespaceURI !== "http://www.w3.org/XML/1998/namespace" && a.namespaceURI !== "http://www.w3.org/2000/xmlns/") refused.add(`the ${a.name} attribute (editor data)`);
      if (/url\(\s*['"]?(?!#)/i.test(value)) refused.add(`a reference to an outside resource in ${a.name}`);
    }
    for (const c of Array.from(el.childNodes as unknown as ArrayLike<Node>)) if (c.nodeType === 1) walk(c as Element);
  };
  walk(root);
  if (refused.size) problems.push(`SVG Tiny PS doesn't allow ${[...refused].slice(0, 6).join(", ")}${refused.size > 6 ? ` and ${refused.size - 6} more` : ""}.`);

  if (problems.length) return { ok: false, problems };
  if (buf.length > 16 * 1024) warnings.push("Some receivers prefer logos under 16 KB.");
  return { ok: true, svg: text, warnings };
}
