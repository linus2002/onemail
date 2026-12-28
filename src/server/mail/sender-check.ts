/**
 * Phishing protection when a received message is shown (mailbox-service.ts getMessage), worked out at render time
 * from what is already stored, so it also covers mail that arrived before it existed:
 *
 *  - external: the sender's domain isn't one of the organization's. The reader shows a small "External" tag,
 *    unless the organization turned it off (Spam control → externalTag).
 *  - impersonation: an outside sender whose display name is someone in the organization's directory ("the CEO"),
 *    or one of the person's favourite (VIP) contacts while the address isn't theirs, or whose name shows one of the
 *    organization's addresses; or an outside domain made to look like the organization's own (lookalike.ts). The
 *    reader shows a warning banner.
 *  - suspicious links are marked for the reader's question (link-warnings.ts).
 *
 * Cheap: the organization's domains and directory names are kept for a minute per organization; favourite contacts
 * are one indexed query for the mailbox owner, only for outside mail with a display name.
 */
import { and, eq, isNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { domainOf, normalizeEmail } from "./address";
import { looksLike } from "./lookalike";
import { markSuspiciousLinks } from "./link-warnings";
import { orgSpam } from "./policy";

export type Impersonation =
  | { kind: "directory"; name: string }
  | { kind: "contact"; name: string }
  | { kind: "address"; name: string }
  | { kind: "domain"; domain: string };
export type SenderCheck = { external: boolean; showExternalTag: boolean; impersonation: Impersonation | null };

type OrgInfo = { at: number; domains: Set<string>; names: Map<string, string> };
const cache = new Map<string, OrgInfo>();
const CACHE_MS = 60_000;

/** A display name compared loosely: case, accents, punctuation, "Last, First" and extra spaces don't matter. */
export function normalizeName(name: string): string {
  let n = name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/["'`()[\]<>]/g, " ").trim();
  const comma = /^([^,]+),\s*([^,]+)$/.exec(n);
  if (comma) n = `${comma[2]} ${comma[1]}`;
  return n.replace(/[^\p{L}\p{N}@.\s-]/gu, " ").replace(/\s+/g, " ").trim();
}
/** Names too short or too generic to mean anyone in particular aren't compared. */
const meaningful = (n: string) => n.length >= 5 && /\p{L}/u.test(n);

async function orgInfo(orgId: string): Promise<OrgInfo> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const db = getDb();
  const [domains, people] = await Promise.all([
    db.select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.orgId, orgId)),
    db.select({ name: schema.users.displayName }).from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
      .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"))),
  ]);
  const names = new Map<string, string>();
  for (const p of people) { const n = normalizeName(p.name ?? ""); if (meaningful(n)) names.set(n, p.name); }
  const info = { at: Date.now(), domains: new Set(domains.map((d) => d.name.toLowerCase())), names };
  cache.set(orgId, info);
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return info;
}
/** Tests: forget what was kept. */
export function clearSenderCheckCache() { cache.clear(); }

const inDomains = (domain: string, domains: Set<string>) => [...domains].some((d) => domain === d || domain.endsWith(`.${d}`));

/** The mailbox owner's favourite contacts with this name whose addresses don't include the sender. */
async function vipNamed(mailboxId: string, orgId: string, name: string, from: string): Promise<string | null> {
  const db = getDb();
  const owner = await db.select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner"))).limit(1);
  if (!owner[0]) return null;
  const favs = await db.select({ displayName: schema.contacts.displayName, emails: schema.contacts.emails }).from(schema.contacts)
    .where(and(eq(schema.contacts.orgId, orgId), eq(schema.contacts.ownerUserId, owner[0].userId), eq(schema.contacts.favorite, true), isNull(schema.contacts.deletedAt)));
  const hit = favs.find((c) => normalizeName(c.displayName) === name && !c.emails.some((e) => normalizeEmail(e) === from));
  return hit?.displayName ?? null;
}

type Shown = { direction: string; fromAddress: string | null; fromName: string | null; htmlBody: string | null; authResults: Record<string, string> | null };

/** The sender check for a message shown from `mailboxId`, and its HTML with suspicious links marked. */
export async function checkReceived(orgId: string, mailboxId: string, msg: Shown): Promise<{ senderCheck: SenderCheck | null; htmlBody: string | null }> {
  if (msg.direction !== "inbound") return { senderCheck: null, htmlBody: msg.htmlBody };
  const info = await orgInfo(orgId);
  const from = msg.fromAddress ? normalizeEmail(msg.fromAddress) : "";
  const fromDomain = from.includes("@") ? domainOf(from) : "";
  const external = Boolean(fromDomain) && !inDomains(fromDomain, info.domains);
  // Verified: the organization's own mail, or a sender whose domain passed DMARC.
  const trusted = !external || msg.authResults?.dmarc === "pass";
  const htmlBody = msg.htmlBody ? markSuspiciousLinks(msg.htmlBody, { orgDomains: info.domains, trusted }) : msg.htmlBody;
  if (!fromDomain) return { senderCheck: null, htmlBody };
  let impersonation: Impersonation | null = null;
  if (external) {
    const name = normalizeName(msg.fromName ?? "");
    // A name that shows one of the organization's addresses ("ceo@our.org" <x@elsewhere.com>).
    const shownAddress = /[^\s@<>"]+@([^\s@<>"]+\.[^\s@<>"]+)/.exec(msg.fromName ?? "");
    if (shownAddress && normalizeEmail(shownAddress[0]) !== from && inDomains(shownAddress[1]!.toLowerCase(), info.domains)) impersonation = { kind: "address", name: shownAddress[0] };
    else if (meaningful(name) && info.names.has(name)) impersonation = { kind: "directory", name: info.names.get(name)! };
    if (!impersonation) {
      const own = [...info.domains].find((d) => looksLike(fromDomain, d));
      if (own) impersonation = { kind: "domain", domain: own };
    }
    if (!impersonation && meaningful(name)) {
      const vip = await vipNamed(mailboxId, orgId, name, from);
      if (vip) impersonation = { kind: "contact", name: vip };
    }
  }
  const showExternalTag = external && (await orgSpam(orgId)).settings.externalTag;
  return { senderCheck: { external, showExternalTag, impersonation }, htmlBody };
}
