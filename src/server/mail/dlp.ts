/**
 * Data-loss prevention (Mail policy → Content rules): outgoing mail that seems to contain
 * sensitive data is refused before it leaves.
 *
 * Detectors check structure, not just shape, to keep false alarms down: card numbers must
 * pass the Luhn checksum, IBANs the mod-97 check. Keywords are whole words or phrases
 * (case-insensitive); admins can't supply regular expressions, so a rule can't stall sending.
 */
import { z } from "zod";

export const DETECTORS = ["credit_card", "iban", "us_ssn"] as const;
export type Detector = (typeof DETECTORS)[number];
export const DETECTOR_LABEL: Record<Detector, string> = { credit_card: "a payment card number", iban: "a bank account number (IBAN)", us_ssn: "a US Social Security number" };

export const dlpRuleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  detectors: z.array(z.enum(DETECTORS)).max(DETECTORS.length).default([]),
  keywords: z.array(z.string().trim().min(2).max(80)).max(100).default([]),
  /** "external": only mail with a recipient outside the organization; "all": any mail. */
  scope: z.enum(["external", "all"]).default("external"),
}).refine((r) => r.detectors.length > 0 || r.keywords.length > 0, "Choose something to look for");
export type DlpRule = z.infer<typeof dlpRuleSchema>;

const MAX_SCAN = 500_000; // characters; longer content is checked up to here

function luhn(digits: string): boolean {
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** Which detectors fire on this text. */
export function detect(text: string, which: readonly Detector[]): Detector[] {
  const t = text.slice(0, MAX_SCAN);
  const hits: Detector[] = [];
  if (which.includes("credit_card")) {
    // 13–19 digits, optionally grouped with spaces or dashes.
    for (const m of t.matchAll(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g)) {
      const digits = m[0].replace(/[ -]/g, "");
      if (digits.length >= 13 && digits.length <= 19 && !/^(\d)\1+$/.test(digits) && luhn(digits)) { hits.push("credit_card"); break; }
    }
  }
  if (which.includes("iban")) {
    for (const m of t.matchAll(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/gi)) {
      if (ibanValid(m[0])) { hits.push("iban"); break; }
    }
  }
  if (which.includes("us_ssn")) {
    for (const m of t.matchAll(/\b(\d{3})-(\d{2})-(\d{4})\b/g)) {
      const [a, b, c] = [m[1]!, m[2]!, m[3]!];
      if (a !== "000" && a !== "666" && a[0] !== "9" && b !== "00" && c !== "0000") { hits.push("us_ssn"); break; }
    }
  }
  return hits;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The first keyword of the list found as a whole word or phrase. */
export function findKeyword(text: string, keywords: readonly string[]): string | null {
  const t = text.slice(0, MAX_SCAN);
  for (const k of keywords) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(k).replace(/\s+/g, "\\s+")}(?![\\p{L}\\p{N}])`, "iu");
    if (re.test(t)) return k;
  }
  return null;
}

/** The first rule the message breaks, with a reason to show the sender — or null. */
export function checkContent(rules: readonly DlpRule[], content: string, hasExternalRecipient: boolean): { rule: string; reason: string } | null {
  for (const r of rules) {
    if (r.scope === "external" && !hasExternalRecipient) continue;
    const found = detect(content, r.detectors);
    if (found.length) return { rule: r.name, reason: `it seems to contain ${DETECTOR_LABEL[found[0]!]}` };
    const k = findKeyword(content, r.keywords);
    if (k) return { rule: r.name, reason: `it contains "${k}"` };
  }
  return null;
}
