/**
 * Safe links: links in received mail are checked when they are clicked, not only when the mail arrives
 * (phishing pages are often harmless at delivery and switched on later).
 *
 * When a message is shown, each http(s) link is pointed at /api/link with the original address and a
 * signature (so the endpoint can't be used to send people anywhere else). On the click the destination is
 * checked against the organization's blocked senders (domains), the Spamhaus DBL and SURBL domain lists, and
 * Google Safe Browsing when SAFE_BROWSING_API_KEY is set. Safe: straight on. Listed: a warning page, from
 * which the person may continue unless the organization says otherwise. Spam control → Settings turns it off.
 */
import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { keyedHash } from "../security/crypto";
import { blocklists, checkListing } from "./reputation";
import { orgSpam } from "./policy";

const PURPOSE = "safe-link";
const sign = (messageId: string, url: string) => keyedHash(PURPOSE, `${messageId}\n${url}`).slice(0, 32);

export function linkFor(messageId: string, url: string): string {
  return `/api/link?${new URLSearchParams({ u: url, m: messageId, s: sign(messageId, url) })}`;
}

export function validSignature(messageId: string, url: string, sig: string): boolean {
  const want = Buffer.from(sign(messageId, url));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

const decodeEntities = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const encodeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The message HTML with every http(s) link pointed at the click-time check (the original stays visible on hover). */
export function rewriteLinks(html: string, messageId: string): string {
  return html.replace(/<a\b([^>]*?)\shref\s*=\s*("([^"]*)"|'([^']*)')([^>]*)>/gi, (whole, before: string, _q, dq: string | undefined, sq: string | undefined, after: string) => {
    const url = decodeEntities((dq ?? sq ?? "").trim());
    if (!/^https?:\/\//i.test(url)) return whole;
    const title = /\stitle\s*=/i.test(`${before} ${after}`) ? "" : ` title="${encodeAttr(url)}"`;
    return `<a${before} href="${encodeAttr(linkFor(messageId, url))}"${title}${after}>`;
  });
}

export type LinkVerdict = { safe: boolean; reason?: string };
const cache = new Map<string, { at: number; v: LinkVerdict }>();
const CACHE_MS = 30 * 60_000;

/** The registrable part of a host, roughly (example.co.uk stays whole; a.b.example.com → example.com). */
function baseDomain(host: string): string {
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const two = parts.slice(-2).join(".");
  return /^(co|com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join(".") : two;
}

type SafeBrowsing = (url: string) => Promise<string | null>;
/** Google Safe Browsing (v4 lookup): the threat type, or null. */
const googleSafeBrowsing: SafeBrowsing = async (url) => {
  const key = process.env.SAFE_BROWSING_API_KEY;
  if (!key) return null;
  const { safeRequest } = await import("../platform/safe-http");
  const body = Buffer.from(JSON.stringify({
    client: { clientId: "relaymail", clientVersion: "1.0" },
    threatInfo: { threatTypes: ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"], platformTypes: ["ANY_PLATFORM"], threatEntryTypes: ["URL"], threatEntries: [{ url }] },
  }));
  const res = await safeRequest(`https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(key)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body, timeoutMs: 5000, maxBytes: 64 * 1024 });
  if (res.status !== 200) return null;
  const j = JSON.parse(res.body.toString("utf8") || "{}") as { matches?: { threatType: string }[] };
  return j.matches?.[0]?.threatType ?? null;
};
let safeBrowsing: SafeBrowsing = googleSafeBrowsing;
let listLookup: Parameters<typeof checkListing>[2] | undefined;
/** Tests: replace the outside checks (null restores them). */
export function setLinkCheckers(c: { safeBrowsing?: SafeBrowsing | null; lookup?: Parameters<typeof checkListing>[2] | null }) {
  if (c.safeBrowsing !== undefined) safeBrowsing = c.safeBrowsing ?? googleSafeBrowsing;
  if (c.lookup !== undefined) listLookup = c.lookup ?? undefined;
  cache.clear();
}

/** Checks a destination for an organization. A check that can't be done doesn't block the link. */
export async function checkLink(url: string, orgId: string): Promise<LinkVerdict> {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return { safe: false, reason: "This isn't a valid web address." }; }
  const key = `${orgId}\n${url}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
  const base = baseDomain(host);
  let v: LinkVerdict = { safe: true };
  const org = await orgSpam(orgId);
  const blocked = org.block.find((e) => e.kind === "domain" && (host === e.value.replace(/^@/, "") || host.endsWith(`.${e.value.replace(/^@/, "")}`)));
  if (blocked) v = { safe: false, reason: `Your organization blocks ${blocked.value}.` };
  if (v.safe && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    for (const list of blocklists().filter((l) => l.kind === "domain")) {
      const r = await checkListing(base, list, listLookup);
      if (r.listed) { v = { safe: false, reason: `${base} is on the ${list.name} list of spam and phishing domains.` }; break; }
    }
  }
  if (v.safe) {
    const threat = await safeBrowsing(url).catch(() => null);
    if (threat) v = { safe: false, reason: `Google Safe Browsing reports this page as ${threat.toLowerCase().replace(/_/g, " ")}.` };
  }
  cache.set(key, { at: Date.now(), v });
  if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  return v;
}

/** The organization a message belongs to, and whether it checks links. */
export async function linkContext(messageId: string): Promise<{ orgId: string; enabled: boolean; allowContinue: boolean } | null> {
  const db = getDb();
  const row = await db.select({ orgId: schema.mailboxes.orgId }).from(schema.messages).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.messages.mailboxId))
    .where(eq(schema.messages.id, messageId)).limit(1);
  if (!row[0]) return null;
  const s = (await orgSpam(row[0].orgId)).settings;
  return { orgId: row[0].orgId, enabled: s.safeLinks, allowContinue: s.safeLinksAllowContinue };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]!);

/** The page shown instead of a dangerous link. */
export function warningPage(url: string, reason: string, allowContinue: boolean): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>Link blocked</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:560px;margin:12vh auto;padding:0 20px;color:#1f2329}h1{font-size:22px;color:#b42318}code{word-break:break-all;background:#f4f5f7;padding:2px 4px;border-radius:4px}a.btn{display:inline-block;margin-top:16px;color:#b42318}</style></head>
<body><h1>This link may be dangerous</h1><p>${esc(reason)}</p><p>It goes to <code>${esc(url)}</code></p>
<p>If you weren't expecting this email, don't open the link and don't enter a password or payment details.</p>
${allowContinue ? `<a class="btn" href="${esc(url)}" rel="noopener noreferrer">I understand the risk: open it anyway</a>` : "<p>Your organization doesn't allow opening it.</p>"}
</body></html>`;
}
