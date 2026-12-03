/**
 * ARC (RFC 8617) trust: lets mail through that failed DMARC only because a forwarder
 * or mailing list changed it on the way, when a forwarder the organization trusts
 * vouches that the original message passed DMARC.
 *
 * Anyone can add an ARC set, so a valid chain alone proves nothing. The rule:
 *   1. the whole chain must validate (mailauth arc=pass);
 *   2. walk back from the newest hop for as long as each hop's sealer (ARC-Seal d=) is trusted;
 *   3. one of those trusted hops must have recorded dmarc=pass for this same From domain
 *      in its ARC-Authentication-Results.
 * Results recorded by untrusted hops never count.
 */

export interface ArcHop {
  i: number;
  /** ARC-Seal d= of this hop. */
  sealer: string;
  /** dmarc= result this hop recorded in its ARC-Authentication-Results. */
  dmarc?: string;
  /** header.from= of that dmarc result. */
  headerFrom?: string;
}

export interface ArcInfo {
  /** mailauth chain validation: pass / fail / none. */
  result: string;
  /** Oldest first. */
  hops: ArcHop[];
}

/** Drops RFC 5322 comments (nested parentheses, backslash escapes); mailauth writes "dmarc=fail" inside comments. */
function stripComments(s: string): string {
  let out = "";
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && depth > 0) { i++; continue; }
    if (c === "(") depth++;
    else if (c === ")" && depth > 0) depth--;
    else if (depth === 0) out += c;
  }
  return out;
}

/** Reads the dmarc result and its header.from from an ARC-Authentication-Results value. */
export function parseAar(value: string): { dmarc?: string; headerFrom?: string } {
  const body = stripComments(value.replace(/^\s*arc-authentication-results\s*:/i, "").replace(/\r?\n[ \t]+/g, " "));
  // "i=1; mx.example; spf=pass ...; dmarc=pass header.from=example.com; ..." → the dmarc resinfo
  for (const part of body.split(";")) {
    const m = /^\s*dmarc\s*=\s*([a-z]+)\b(.*)$/i.exec(part);
    if (!m) continue;
    const from = /\bheader\.from\s*=\s*"?([^\s";]+)"?/i.exec(m[2]!);
    return { dmarc: m[1]!.toLowerCase(), headerFrom: from?.[1]?.toLowerCase().replace(/\.$/, "") };
  }
  return {};
}

const DOMAIN = /^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/;
export const isSealerDomain = (d: string) => DOMAIN.test(d);

/** "google.com" trusts d=google.com and its subdomains, never look-alikes such as d=evilgoogle.com. */
export function sealerTrusted(sealer: string, trusted: readonly string[]): boolean {
  const d = sealer.toLowerCase().replace(/\.$/, "");
  return trusted.some((t) => d === t || d.endsWith(`.${t}`));
}

/** The trusted sealer that vouches for the original authentication, or null. */
export function arcVouch(arc: ArcInfo | undefined, fromDomain: string, trusted: readonly string[]): string | null {
  if (!arc || arc.result !== "pass" || !trusted.length || !arc.hops.length) return null;
  const from = fromDomain.toLowerCase().replace(/\.$/, "");
  for (let k = arc.hops.length - 1; k >= 0; k--) {
    const hop = arc.hops[k]!;
    if (!sealerTrusted(hop.sealer, trusted)) return null; // past an untrusted hop nothing can be relied on
    if (hop.dmarc === "pass" && hop.headerFrom === from) return hop.sealer.toLowerCase();
  }
  return null;
}

/** Turns mailauth's ARC result (its non-enumerable `chain`) into ArcInfo. */
export function arcFromMailauth(arc: unknown): ArcInfo | undefined {
  type Link = { i?: number; "arc-seal"?: { parsed?: { d?: { value?: unknown } } }; "arc-authentication-results"?: { original?: unknown } };
  const a = arc as { status?: { result?: string }; chain?: Link[] | false } | false | undefined;
  if (!a || !a.status?.result) return undefined;
  const hops: ArcHop[] = [];
  for (const link of Array.isArray(a.chain) ? a.chain : []) {
    const sealer = String(link["arc-seal"]?.parsed?.d?.value ?? "").toLowerCase();
    const aar = link["arc-authentication-results"]?.original;
    if (!link.i || !sealer) continue;
    hops.push({ i: link.i, sealer, ...parseAar(typeof aar === "string" ? aar : Buffer.isBuffer(aar) ? aar.toString("utf8") : "") });
  }
  return { result: a.status.result, hops };
}
