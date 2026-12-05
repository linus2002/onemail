/**
 * BIMI (Brand Indicators for Message Identification).
 *
 * Our domains: an admin uploads the brand logo (SVG Tiny PS, checked by bimi-svg.ts)
 * and optionally the URL of a mark certificate (VMC or CMC, issued by a certificate
 * authority; Gmail and Apple Mail need one, Yahoo and others don't). The logo is served
 * publicly at /api/bimi/<domain id>/logo.svg and the admin publishes
 * default._bimi.<domain> TXT "v=BIMI1; l=<that URL>; [a=<certificate URL>]".
 * The domain DNS check (admin/domain-dns.ts) verifies the record and that DMARC is
 * enforced, which receivers require before showing a logo.
 *
 * Other senders: when mail arrives that passed DMARC for its From domain and that
 * domain enforces DMARC (p=quarantine or p=reject), the domain's BIMI record is looked
 * up in the background, the logo is fetched (https only, public addresses only, 32 KB,
 * no redirects), checked like an upload and cached in bimi_logos. The reader then shows
 * it in place of the sender's initial. Mark certificates aren't validated, so a logo
 * proves only that the mail really came from the domain shown, which is why it's shown
 * only for authenticated mail and never in Spam; admins can turn logos off
 * (Spam control → Sender logos).
 */
import https from "node:https";
import { createHash } from "node:crypto";
import { dnsResolver } from "../platform/dns";
import { isIP } from "node:net";
import { and, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { getDomain } from "tldts";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { env } from "../env";
import { vetHost } from "../migration/source";
import { checkBimiSvg, MAX_BIMI_SVG_BYTES } from "./bimi-svg";
import { parseSpamSettings } from "./policy";
import type { AdminCtx } from "../admin/admin";

export const BIMI_QUEUE = "mail.bimi";
type Domain = typeof schema.domains.$inferSelect;

// ---------------------------------------------------------------- our domains
export const bimiLogoUrl = (domainId: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}/api/bimi/${domainId}/logo.svg`;

/** The record to publish, once a logo is uploaded. */
export function bimiRecordFor(d: Pick<Domain, "id" | "name" | "bimi">) {
  if (!d.bimi) return null;
  return { type: "TXT", name: `default._bimi.${d.name}`, value: `v=BIMI1; l=${bimiLogoUrl(d.id)};${d.bimi.certUrl ? ` a=${d.bimi.certUrl};` : ""}` };
}

/** BIMI tags (v, l, a, …) of a record, lower-cased names. */
export function parseBimiRecord(record: string): Map<string, string> {
  return new Map(record.split(";").map((t) => t.trim()).filter(Boolean).map((t) => {
    const i = t.indexOf("=");
    return i < 0 ? [t.toLowerCase(), ""] as [string, string] : [t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).trim()] as [string, string];
  }));
}
export const isBimiRecord = (r: string) => /^v\s*=\s*BIMI1\s*(;|$)/i.test(r.trim());

const certUrlSchema = z.string().trim().max(500).url("Enter the certificate's https:// address").refine((u) => u.startsWith("https://"), "The certificate address must start with https://");
export const bimiInput = z.object({
  /** The SVG text; null removes the logo (and the certificate URL). Omitted keeps the current logo. */
  svg: z.string().max(MAX_BIMI_SVG_BYTES * 2).nullable().optional(),
  certUrl: z.union([certUrlSchema, z.literal(""), z.null()]).optional(),
});

export async function setDomainBimi(ctx: AdminCtx, domainId: string, raw: unknown) {
  const v = bimiInput.parse(raw);
  const db = getDb();
  const d = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domainId), eq(schema.domains.orgId, ctx.orgId)) });
  if (!d) throw notFound("Domain");
  if (d.aliasOfDomainId) throw new AppError("invalid_input", "This domain is an alias: set the logo on the domain it points to");
  if (v.svg === null) {
    await db.update(schema.domains).set({ bimi: null }).where(eq(schema.domains.id, d.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.bimi_remove", targetType: "domain", targetId: d.id, meta: { name: d.name } });
    return { ok: true, warnings: [] as string[] };
  }
  let logo = d.bimi ? { logoKey: d.bimi.logoKey, sha256: d.bimi.sha256 } : null;
  let warnings: string[] = [];
  if (v.svg !== undefined) {
    const check = checkBimiSvg(v.svg);
    if (!check.ok) throw new AppError("invalid_input", `This logo can't be used for BIMI. ${check.problems.join(" ")}`);
    const bytes = Buffer.from(check.svg, "utf8");
    logo = { logoKey: (await blobStore().put(bytes)).key, sha256: createHash("sha256").update(bytes).digest("hex") };
    warnings = check.warnings;
  }
  if (!logo) throw new AppError("invalid_input", "Upload the logo first");
  const certUrl = v.certUrl === undefined ? d.bimi?.certUrl ?? null : v.certUrl || null;
  const bimi = { ...logo, certUrl, updatedAt: new Date().toISOString() };
  await db.update(schema.domains).set({ bimi }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.bimi", targetType: "domain", targetId: d.id, meta: { name: d.name, sha256: logo.sha256, certificate: Boolean(certUrl) } });
  return { ok: true, warnings };
}

/** The uploaded logo, for the public URL in the BIMI record (receivers fetch it without signing in). */
export async function publicBimiLogo(domainId: string): Promise<{ bytes: Buffer; sha256: string }> {
  const d = await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId), columns: { bimi: true } });
  if (!d?.bimi) throw notFound("Logo");
  return { bytes: await blobStore().get(d.bimi.logoKey), sha256: d.bimi.sha256 };
}

/** Response headers for any BIMI SVG we serve: an image that can't run or load anything. */
export const svgHeaders = (cache: string) => ({
  "Content-Type": "image/svg+xml", "X-Content-Type-Options": "nosniff", "Cache-Control": cache,
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cross-Origin-Resource-Policy": "cross-origin",
});

// ---------------------------------------------------------------- other senders
export type BimiTxt = (name: string) => Promise<string[][]>;
export type BimiFetch = (url: string) => Promise<Buffer>;
class BimiProblem extends Error {
  constructor(readonly status: "none" | "invalid" | "error", message: string) { super(message); }
}

/** Mail whose sender logo may be shown: DMARC passed and the domain enforces DMARC. */
export function logoEligible(auth: { dmarc?: string | null; dmarcPolicy?: string | null } | null | undefined): boolean {
  return auth?.dmarc === "pass" && (auth.dmarcPolicy === "quarantine" || auth.dmarcPolicy === "reject");
}

const fresh = (row: { status: string; fetchedAt: Date }, now = Date.now()) =>
  now - row.fetchedAt.getTime() < (row.status === "error" ? 3600_000 : 24 * 3600_000);

/** From ingest: look the sender domain's logo up in the background unless we did recently. */
export async function queueBimiLookup(domain: string, tx: DBOrTx) {
  const d = domain.toLowerCase();
  const row = await tx.query.bimiLogos.findFirst({ where: eq(schema.bimiLogos.domain, d), columns: { status: true, fetchedAt: true } });
  if (row && fresh(row)) return;
  await enqueue(BIMI_QUEUE, { domain: d }, { tx, dedupeKey: d, maxAttempts: 1 });
}

/** The BIMI record for a domain: its own default._bimi, else its organizational domain's. */
async function findRecord(domain: string, txt: BimiTxt): Promise<Map<string, string>> {
  const names = [...new Set([domain, getDomain(domain, { allowPrivateDomains: true }) ?? domain])];
  for (const name of names) {
    let records: string[];
    try {
      records = (await txt(`default._bimi.${name}`)).map((p) => p.join("")).filter(isBimiRecord);
    } catch (e) {
      const code = (e as { code?: string }).code ?? "";
      if (["ENODATA", "ENOTFOUND", "NXDOMAIN"].includes(code)) continue;
      throw new BimiProblem("error", `DNS lookup failed (${code || "error"})`);
    }
    if (records.length > 1) throw new BimiProblem("invalid", "More than one BIMI record");
    if (records.length === 1) return parseBimiRecord(records[0]!);
  }
  throw new BimiProblem("none", "No BIMI record");
}

/** GET over https from a public address only, at most 32 KB, no redirects. */
export const httpsFetch: BimiFetch = async (url) => {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new BimiProblem("invalid", "The logo address isn't https");
  let address: string;
  try {
    address = await vetHost(u.hostname, false);
  } catch {
    throw new BimiProblem("invalid", "The logo's server is unreachable or on a private network");
  }
  return new Promise<Buffer>((resolve, reject) => {
    const req = https.get({
      host: address, servername: isIP(u.hostname) ? undefined : u.hostname, port: u.port || 443, path: `${u.pathname}${u.search}`,
      headers: { Host: u.host, Accept: "image/svg+xml", "User-Agent": "Relaymail-BIMI/1" }, timeout: 10_000,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new BimiProblem("invalid", `The logo address answered ${res.statusCode}`)); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BIMI_SVG_BYTES) { req.destroy(); reject(new BimiProblem("invalid", "The logo is larger than 32 KB")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", (e) => reject(new BimiProblem("error", e.message)));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => reject(e instanceof BimiProblem ? e : new BimiProblem("error", `Fetching the logo failed (${e.message})`)));
  });
};

/** Look up, fetch, check and cache one domain's logo. Never throws for the sender's mistakes. */
export async function refreshBimiLogo(domain: string, opts: { txt?: BimiTxt; fetch?: BimiFetch } = {}) {
  const d = domain.toLowerCase();
  let row: typeof schema.bimiLogos.$inferInsert;
  try {
    const tags = await findRecord(d, opts.txt ?? ((name: string) => dnsResolver().resolveTxt(name)));
    const url = (tags.get("l") ?? "").split(",")[0]!.trim();
    if (!url) throw new BimiProblem("none", "The record declines BIMI (empty l=)");
    if (!/^https:\/\//i.test(url)) throw new BimiProblem("invalid", "The logo address isn't https");
    const check = checkBimiSvg(await (opts.fetch ?? httpsFetch)(url));
    if (!check.ok) throw new BimiProblem("invalid", check.problems.join(" ").slice(0, 500));
    row = { domain: d, status: "ok", url, blobKey: (await blobStore().put(Buffer.from(check.svg, "utf8"))).key, note: null };
  } catch (e) {
    if (!(e instanceof BimiProblem)) throw e;
    row = { domain: d, status: e.status, url: null, blobKey: null, note: e.message.slice(0, 500) };
  }
  row.fetchedAt = new Date();
  await getDb().insert(schema.bimiLogos).values(row).onConflictDoUpdate({ target: schema.bimiLogos.domain, set: row });
  return row;
}

/** Address of the sender's logo for the reader, or null when none may be shown for this message. */
export async function brandLogoFor(mailboxId: string, msg: { direction: string; fromAddress: string | null; folderId: string; authResults: Record<string, string> | null }) {
  if (msg.direction !== "inbound" || !msg.fromAddress || !logoEligible(msg.authResults)) return null;
  const domain = msg.fromAddress.slice(msg.fromAddress.lastIndexOf("@") + 1).toLowerCase();
  if (!domain) return null;
  const db = getDb();
  const [logo, folder, mailbox] = await Promise.all([
    db.query.bimiLogos.findFirst({ where: eq(schema.bimiLogos.domain, domain), columns: { status: true, blobKey: true } }),
    db.query.folders.findFirst({ where: eq(schema.folders.id, msg.folderId), columns: { kind: true } }),
    db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } }),
  ]);
  if (logo?.status !== "ok" || !logo.blobKey || folder?.kind === "spam" || !mailbox) return null;
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, mailbox.orgId), columns: { policies: true } });
  if (!parseSpamSettings((org?.policies as { spam?: unknown } | null)?.spam).senderLogos) return null;
  return `/api/bimi-logos/${encodeURIComponent(domain)}?v=${logo.blobKey.slice(0, 12)}`;
}

/** A cached sender logo (for signed-in people; shown through <img>). */
export async function cachedBimiLogo(domain: string): Promise<Buffer> {
  const row = await getDb().query.bimiLogos.findFirst({ where: eq(schema.bimiLogos.domain, domain.toLowerCase()) });
  if (row?.status !== "ok" || !row.blobKey) throw notFound("Logo");
  return blobStore().get(row.blobKey);
}

/** Maintenance: forget cached results not refreshed for 90 days (they're looked up again on the next mail). */
export async function pruneBimiLogos(days = 90) {
  await getDb().delete(schema.bimiLogos).where(lt(schema.bimiLogos.fetchedAt, new Date(Date.now() - days * 86400_000)));
}
