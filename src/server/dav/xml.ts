/**
 * WebDAV XML (RFC 4918, 4791, 6352, 6578): reading request bodies and writing multistatus responses.
 */
import { DOMParser } from "@xmldom/xmldom";

export const NS = {
  d: "DAV:",
  c: "urn:ietf:params:xml:ns:caldav",
  card: "urn:ietf:params:xml:ns:carddav",
  cs: "http://calendarserver.org/ns/",
  ical: "http://apple.com/ns/ical/",
} as const;
const PREFIX: Record<string, string> = Object.fromEntries(Object.entries(NS).map(([k, v]) => [v, k]));

/** A property name in Clark notation: "{DAV:}getetag". */
export type PropName = string;
export const pn = (ns: string, local: string): PropName => `{${ns}}${local}`;

export const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" })[ch]!);

/** Parses a request body. Null for an empty body; throws for one that isn't XML (or has a DOCTYPE). */
export function parseXml(body: string): Element | null {
  if (!body.trim()) return null;
  if (/<!DOCTYPE/i.test(body)) throw new Error("DOCTYPE not allowed");
  let failed = false;
  const doc = new DOMParser({ errorHandler: { warning: () => undefined, error: () => undefined, fatalError: () => { failed = true; } } }).parseFromString(body, "text/xml");
  const root = doc?.documentElement as unknown as Element | null;
  if (failed || !root) throw new Error("Malformed XML");
  return root;
}

export const elements = (el: Element | null | undefined): Element[] => {
  const out: Element[] = [];
  if (el) for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1) out.push(n as Element);
  return out;
};
export const nameOf = (el: Element) => pn(el.namespaceURI ?? "", el.localName ?? el.nodeName);
export const child = (el: Element | null | undefined, ns: string, local: string) => elements(el).find((e) => nameOf(e) === pn(ns, local)) ?? null;
export const descendants = (el: Element | null | undefined, ns: string, local: string): Element[] => {
  const out: Element[] = [];
  const walk = (e: Element) => { for (const c of elements(e)) { if (nameOf(c) === pn(ns, local)) out.push(c); walk(c); } };
  if (el) walk(el);
  return out;
};

/** What a PROPFIND (or a REPORT's <prop>) asks for: named properties, or all of them. */
export type PropRequest = { all: true } | { all: false; names: PropName[] };
export function propRequest(root: Element | null): PropRequest {
  if (!root) return { all: true };
  const prop = child(root, NS.d, "prop");
  if (prop) return { all: false, names: elements(prop).map(nameOf) };
  return { all: true }; // allprop, propname (treated as allprop) or an empty propfind
}

/** One property's value: inner XML (already escaped), or null when it doesn't exist on this resource. */
export type PropValue = string | null;
export type PropStat = { name: PropName; value: string };

/** Renders a property element. */
function renderProp(name: PropName, inner: string | null): string {
  const m = /^\{([^}]*)\}(.+)$/.exec(name);
  const ns = m?.[1] ?? "", local = m?.[2] ?? name;
  const prefix = PREFIX[ns];
  if (prefix) return inner === null || inner === "" ? `<${prefix}:${local}/>` : `<${prefix}:${local}>${inner}</${prefix}:${local}>`;
  return inner === null || inner === "" ? `<x:${local} xmlns:x="${xmlEscape(ns)}"/>` : `<x:${local} xmlns:x="${xmlEscape(ns)}">${inner}</x:${local}>`;
}

export type MultiResponse =
  | { href: string; found: PropStat[]; missing: PropName[]; forbidden?: PropName[] }
  | { href: string; status: number };

const STATUS_TEXT: Record<number, string> = { 200: "OK", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 507: "Insufficient Storage" };
const statusLine = (code: number) => `HTTP/1.1 ${code} ${STATUS_TEXT[code] ?? ""}`.trim();

export function multistatus(responses: MultiResponse[], extra = ""): string {
  const ns = Object.entries(NS).map(([k, v]) => `xmlns:${k}="${v}"`).join(" ");
  const body = responses.map((r) => {
    const href = `<d:href>${xmlEscape(r.href)}</d:href>`;
    if ("status" in r) return `<d:response>${href}<d:status>${statusLine(r.status)}</d:status></d:response>`;
    const stats: string[] = [];
    if (r.found.length) stats.push(`<d:propstat><d:prop>${r.found.map((p) => renderProp(p.name, p.value)).join("")}</d:prop><d:status>${statusLine(200)}</d:status></d:propstat>`);
    if (r.forbidden?.length) stats.push(`<d:propstat><d:prop>${r.forbidden.map((n) => renderProp(n, null)).join("")}</d:prop><d:status>${statusLine(403)}</d:status></d:propstat>`);
    if (r.missing.length) stats.push(`<d:propstat><d:prop>${r.missing.map((n) => renderProp(n, null)).join("")}</d:prop><d:status>${statusLine(404)}</d:status></d:propstat>`);
    return `<d:response>${href}${stats.join("")}</d:response>`;
  }).join("");
  return `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus ${ns}>${body}${extra}</d:multistatus>`;
}

/** A DAV:error body with one precondition element (RFC 4918 §16). */
export function davError(ns: string, local: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:">${renderProp(pn(ns, local), null)}</d:error>`;
}

/** Splits property requests into found / missing using a value lookup. */
export function answer(href: string, req: PropRequest, values: Record<PropName, PropValue>, defaults: PropName[]): MultiResponse {
  const names = req.all ? defaults : req.names;
  const found: PropStat[] = [], missing: PropName[] = [];
  for (const n of names) {
    const v = values[n];
    if (v === undefined || v === null) missing.push(n); else found.push({ name: n, value: v });
  }
  return { href, found, missing };
}
