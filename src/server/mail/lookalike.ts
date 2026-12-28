/**
 * Look-alike domains (pure): "examp1e.com" or "exarnple.com" for "example.com". Used by the sender check
 * (sender-check.ts: an outside sender on a domain made to look like the organization's own) and the link warnings
 * (link-warnings.ts: a link to such a domain).
 *
 * Both names are reduced to a "skeleton" where characters people mix up read the same (rn → m, vv → w, 0 → o,
 * 1 / l / i → l, 5 → s…). Two different domains with the same skeleton, or skeletons one edit apart (a letter
 * doubled, dropped or swapped) with the same ending, look alike. Short names (under 4 letters before the ending)
 * aren't compared by edits: too many real domains are one letter apart.
 */
import { domainToASCII, domainToUnicode } from "node:url";

/** The registrable part of a host, roughly (example.co.uk stays whole; a.b.example.com → example.com). */
export function baseDomain(host: string): string {
  const parts = host.toLowerCase().replace(/\.$/, "").split(".");
  if (parts.length <= 2) return parts.join(".");
  const two = parts.slice(-2).join(".");
  return /^(co|com|net|org|gov|edu|ac|ne|or)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join(".") : two;
}

/** Hosts as people read them: punycode (xn--) shown in its own letters. */
export const readableHost = (host: string) => domainToUnicode(host) || host;

const CONFUSABLE: [RegExp, string][] = [
  [/rn/g, "m"], [/vv/g, "w"], [/cl/g, "d"], [/[0оο]/g, "o"], [/[1il|ıІі]/g, "l"], [/[5ѕ]/g, "s"], [/[3еє]/g, "e"],
  [/[аɑ@4]/g, "a"], [/[8]/g, "b"], [/[6]/g, "g"], [/[7]/g, "t"], [/[2]/g, "z"], [/[сϲ]/g, "c"], [/[рρ]/g, "p"], [/[хχ]/g, "x"],
  [/[уγ]/g, "y"], [/[kκк]/g, "k"], [/[-_]/g, ""],
];

/** The name with the characters people confuse made the same. */
export function skeleton(name: string): string {
  let s = (readableHost(name.toLowerCase()) || name.toLowerCase()).normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  for (const [re, to] of CONFUSABLE) s = s.replace(re, to);
  return s;
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    // Two neighbours swapped ("exmaple") count as one edit.
    else if (a[i] === b[j + 1] && a[i + 1] === b[j]) { i += 2; j += 2; }
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Splits a registrable domain into its name and ending ("example" + "com", "example" + "co.uk"). */
function split(domain: string): { name: string; tld: string } {
  const d = baseDomain(domain);
  const dot = d.indexOf(".");
  return dot < 0 ? { name: d, tld: "" } : { name: d.slice(0, dot), tld: d.slice(dot + 1) };
}

/** Whether `candidate` is a different domain made to look like `real` (both registrable domains or hosts). */
export function looksLike(candidate: string, real: string): boolean {
  const c = baseDomain(domainToASCII(candidate) || candidate), r = baseDomain(domainToASCII(real) || real);
  if (!c || !r || c === r) return false;
  const a = split(c), b = split(r);
  const sa = skeleton(a.name), sb = skeleton(b.name);
  // The same name read the same way: on any ending (examp1e.net for example.com is just as misleading).
  if (sa === sb) return true;
  // One edit apart: only for the same ending, and names long enough that it isn't simply another word.
  return a.tld === b.tld && Math.min(sa.length, sb.length) >= 4 && editDistanceAtMostOne(sa, sb);
}
