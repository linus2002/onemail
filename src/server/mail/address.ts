import type { AddressJson } from "../db/schema";

// Pragmatic RFC 5322 addr-spec check (no quoted local parts, no IP literals).
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isValidEmail(s: string): boolean {
  return s.length <= 254 && EMAIL_RE.test(s);
}

export function normalizeEmail(s: string): string {
  return s.trim().toLowerCase();
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/** Rejects CR/LF so user input can never inject extra SMTP/MIME headers. */
export function assertHeaderSafe(value: string, field = "header"): string {
  if (/[\r\n\0]/.test(value)) throw new Error(`Invalid characters in ${field}`);
  return value;
}

/** Parses "Name <a@b>, c@d" style recipient strings. */
export function parseAddressList(input: string): AddressJson[] {
  const out: AddressJson[] = [];
  let buf = "";
  let inQuote = false;
  let inAngle = false;
  const flush = () => {
    const part = buf.trim();
    buf = "";
    if (!part) return;
    const m = /^(?:"?([^"<]*?)"?\s*)?<([^>]+)>$/.exec(part);
    if (m) out.push({ name: m[1]?.trim() || undefined, address: normalizeEmail(m[2]!) });
    else out.push({ address: normalizeEmail(part) });
  };
  for (const ch of input) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === "<" && !inQuote) inAngle = true;
    if (ch === ">" && !inQuote) inAngle = false;
    if ((ch === "," || ch === ";") && !inQuote && !inAngle) flush();
    else buf += ch;
  }
  flush();
  return out;
}

export function formatAddress(a: AddressJson): string {
  if (!a.name) return a.address;
  const safe = a.name.replace(/["\\\r\n]/g, "");
  return `"${safe}" <${a.address}>`;
}
