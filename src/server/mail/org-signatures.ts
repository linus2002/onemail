/**
 * Organization signature templates (Admin → Signatures).
 *
 * An administrator designs one branded signature — logo, company line, banner — with fields such as
 * {{name}} or {{job_title}} that are filled in for each person from their work profile. A template applies
 * to everyone, to some domains or to some groups; the most specific match for the From address wins.
 *
 * Modes:
 *   default  offered in the composer as the person's signature (when they have no default of their own); editable.
 *   auto     added to every message when it is sent (web and mail apps); not shown while writing.
 *   locked   shown read-only while writing and added to every message when it is sent (web and mail apps).
 *
 * Images are stored once per organization and referenced as cid:sigasset-<id>@relaymail. Mail sent from the web
 * carries them as inline parts (so they show without "display images"); mail from mail apps, whose MIME we don't
 * rebuild, links them from a public URL instead.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { sanitizeEmailHtml } from "./sanitize";
import { env } from "../env";

export const MODES = ["default", "auto", "locked"] as const;
export type Mode = (typeof MODES)[number];
export const FIELDS = ["name", "first_name", "last_name", "job_title", "department", "mobile", "phone", "email", "company"] as const;
export type Field = (typeof FIELDS)[number];
export type Profile = Partial<Record<Field, string | null>>;

const MAX_ASSET = 1024 * 1024;
const ASSET_CID = /cid:sigasset-([0-9a-f-]{36})@relaymail/gi;
export const assetCid = (id: string) => `sigasset-${id}@relaymail`;

export const templateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  html: z.string().max(200_000),
  scopeKind: z.enum(["org", "domain", "group"]),
  scopeIds: z.array(z.string().uuid()).max(200).default([]),
  mode: z.enum(MODES),
  inReplies: z.boolean().default(true),
  enabled: z.boolean().default(true),
  position: z.number().int().min(0).max(10_000).default(0),
});

/** Template HTML as stored: sanitized, images only as our own cid: references (or http(s) links). */
export function cleanTemplateHtml(html: string): string {
  return sanitizeEmailHtml(html, { allowRemoteImages: true, resolveCid: (cid) => (/^sigasset-[0-9a-f-]{36}@relaymail$/i.test(cid) ? `cid:${cid}` : undefined) }).html;
}

// ---------------------------------------------------------------- filling in fields
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * {{field}} → the person's value (escaped). A line whose fields are all empty is left out, so
 * "Mobile: {{mobile}}" disappears for someone without a mobile number instead of showing "Mobile:".
 */
export function fillTemplate(html: string, p: Profile): string {
  const val = (f: string) => { const v = p[f.toLowerCase() as Field]; return typeof v === "string" ? v.trim() : ""; };
  const known = (f: string) => (FIELDS as readonly string[]).includes(f.toLowerCase());
  // Innermost line-like blocks (no nested block of the same kind) whose placeholders are all empty go away.
  let out = html;
  for (const tag of ["p", "div", "li", "tr"]) {
    const re = new RegExp(`<${tag}\\b[^>]*>(?:(?!<${tag}\\b)[\\s\\S])*?<\\/${tag}>`, "gi");
    out = out.replace(re, (block) => {
      const fields = [...block.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/gi)].map((m) => m[1]!).filter(known);
      return fields.length && fields.every((f) => !val(f)) ? "" : block;
    });
  }
  return out.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, f: string) => (known(f) ? esc(val(f)) : m));
}

export async function profileFor(userId: string, orgId: string, from: string): Promise<Profile> {
  const db = getDb();
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { name: true } });
  const name = u?.displayName ?? "";
  const parts = name.trim().split(/\s+/);
  return {
    name, first_name: parts[0] ?? "", last_name: parts.length > 1 ? parts[parts.length - 1]! : "",
    job_title: u?.jobTitle ?? "", department: u?.department ?? "", mobile: u?.mobilePhone ?? "", phone: u?.officePhone ?? "",
    email: from, company: org?.name ?? "",
  };
}

// ---------------------------------------------------------------- which template applies
type Row = typeof schema.orgSignatureTemplates.$inferSelect;

/** The template for mail from this address of this mailbox: a group it belongs to, then its domain, then everyone. */
export async function templateFor(db: Pick<Tx, "select" | "query">, orgId: string, mailboxId: string, from: string, reply: boolean): Promise<Row | null> {
  const rows = (await db.select().from(schema.orgSignatureTemplates)
    .where(and(eq(schema.orgSignatureTemplates.orgId, orgId), eq(schema.orgSignatureTemplates.enabled, true)))
    .orderBy(asc(schema.orgSignatureTemplates.position), asc(schema.orgSignatureTemplates.createdAt)))
    .filter((t) => !reply || t.inReplies);
  if (!rows.length) return null;
  const domainName = from.split("@")[1]?.toLowerCase() ?? "";
  const domain = await db.query.domains.findFirst({ where: and(eq(schema.domains.orgId, orgId), eq(schema.domains.name, domainName)), columns: { id: true } });
  // Mail sent as an outside address (Send mail as, e.g. a personal Gmail) isn't the organization's mail:
  // no company signature on it, not even the one for everyone. (Alias domains are rows of their own, so they count.)
  if (!domain) return null;
  const groups = rows.some((t) => t.scopeKind === "group")
    ? new Set((await db.select({ groupId: schema.mailGroupMembers.groupId }).from(schema.mailGroupMembers).where(eq(schema.mailGroupMembers.mailboxId, mailboxId))).map((g) => g.groupId))
    : new Set<string>();
  return rows.find((t) => t.scopeKind === "group" && t.scopeIds.some((g) => groups.has(g)))
    ?? rows.find((t) => t.scopeKind === "domain" && domain && t.scopeIds.includes(domain.id))
    ?? rows.find((t) => t.scopeKind === "org")
    ?? null;
}

export type Rendered = { templateId: string; name: string; mode: Mode; html: string };

/** The filled-in signature for a person sending from an address (images still as cid: references). */
export async function renderFor(userId: string, orgId: string, mailboxId: string, from: string, reply: boolean, db: Pick<Tx, "select" | "query"> = getDb()): Promise<Rendered | null> {
  const t = await templateFor(db, orgId, mailboxId, from, reply);
  if (!t) return null;
  return { templateId: t.id, name: t.name, mode: t.mode as Mode, html: fillTemplate(t.html, await profileFor(userId, orgId, from)) };
}

/** For showing in the browser (composer, admin preview): images from the signed-in asset URL, marked to go back to cid:. */
export const forDisplay = (html: string) => html.replace(/src="cid:sigasset-([0-9a-f-]{36})@relaymail"/gi, (_m, id: string) => `src="/api/signature-assets/${id}" data-cid="${assetCid(id)}"`);
/** For mail apps' messages: images from the public asset URL. */
export const forMailApps = (html: string) => html.replace(/src="cid:sigasset-([0-9a-f-]{36})@relaymail"/gi, (_m, id: string) => `src="${env().APP_ORIGIN}/api/public/signature-assets/${id}"`);

/** The block added to a message, marked so it can be told apart (and not added twice). */
export const signatureBlock = (html: string) => `<div data-org-signature="1"><br>-- <br>${html}</div>`;

/**
 * Inline parts for every signature image the message's HTML references: attachment rows pointing at the
 * asset's blob, so the sent copy, the delivered copies and the MIME all carry the picture.
 */
export async function attachSignatureAssets(tx: Tx, orgId: string, mailboxId: string, messageId: string, html: string | null) {
  const ids = [...new Set([...(html ?? "").matchAll(ASSET_CID)].map((m) => m[1]!.toLowerCase()))];
  if (!ids.length) return;
  const assets = await tx.select().from(schema.orgSignatureAssets).where(and(eq(schema.orgSignatureAssets.orgId, orgId), inArray(schema.orgSignatureAssets.id, ids)));
  const have = new Set((await tx.select({ cid: schema.attachments.contentId }).from(schema.attachments).where(eq(schema.attachments.messageId, messageId))).map((a) => a.cid));
  const rows = assets.filter((a) => !have.has(assetCid(a.id))).map((a) => ({
    mailboxId, messageId, filename: a.filename, contentType: a.contentType, sizeBytes: a.sizeBytes, blobKey: a.blobKey,
    isInline: true, contentId: assetCid(a.id), scanStatus: "clean" as const, textContent: null,
  }));
  if (rows.length) await tx.insert(schema.attachments).values(rows);
}

// ---------------------------------------------------------------- admin
export async function listTemplates(orgId: string) {
  return getDb().select().from(schema.orgSignatureTemplates).where(eq(schema.orgSignatureTemplates.orgId, orgId))
    .orderBy(asc(schema.orgSignatureTemplates.position), asc(schema.orgSignatureTemplates.createdAt));
}

async function checkScope(orgId: string, kind: string, ids: string[]) {
  if (kind === "org") return [];
  if (!ids.length) throw new AppError("invalid_input", kind === "domain" ? "Choose at least one domain" : "Choose at least one group");
  const table = kind === "domain" ? schema.domains : schema.mailGroups;
  const found = await getDb().select({ id: table.id }).from(table).where(and(eq(table.orgId, orgId), inArray(table.id, ids)));
  if (found.length !== new Set(ids).size) throw new AppError("invalid_input", kind === "domain" ? "Unknown domain" : "Unknown group");
  return [...new Set(ids)];
}

export async function saveTemplate(orgId: string, id: string | null, raw: unknown) {
  const v = templateSchema.parse(raw);
  const values = { ...v, html: cleanTemplateHtml(v.html), scopeIds: await checkScope(orgId, v.scopeKind, v.scopeIds), updatedAt: new Date() };
  const db = getDb();
  if (!id) return (await db.insert(schema.orgSignatureTemplates).values({ orgId, ...values }).returning())[0]!;
  const [row] = await db.update(schema.orgSignatureTemplates).set(values).where(and(eq(schema.orgSignatureTemplates.id, id), eq(schema.orgSignatureTemplates.orgId, orgId))).returning();
  if (!row) throw notFound("Signature template");
  return row;
}

export async function deleteTemplate(orgId: string, id: string) {
  const r = await getDb().delete(schema.orgSignatureTemplates).where(and(eq(schema.orgSignatureTemplates.id, id), eq(schema.orgSignatureTemplates.orgId, orgId))).returning({ id: schema.orgSignatureTemplates.id });
  if (!r.length) throw notFound("Signature template");
}

export async function addAsset(orgId: string, buf: Buffer, filename: string) {
  if (buf.length > MAX_ASSET) throw new AppError("invalid_input", "Signature images can be at most 1 MB");
  const { sniffImage } = await import("../admin/branding");
  const type = sniffImage(buf) ?? (buf.subarray(0, 6).toString("latin1").startsWith("GIF8") ? "image/gif" : null);
  if (!type) throw new AppError("invalid_input", "Use a PNG, JPEG, GIF or WebP image");
  const { key } = await blobStore().put(buf);
  const [row] = await getDb().insert(schema.orgSignatureAssets).values({ orgId, filename: filename.replace(/[\r\n"\\/]/g, "_").slice(0, 200) || "image", contentType: type, sizeBytes: buf.length, blobKey: key }).returning();
  return { id: row!.id, cid: assetCid(row!.id), url: `/api/signature-assets/${row!.id}`, filename: row!.filename };
}

/** An image, for members of its organization (orgId given) or for anyone (public: mail apps link to it). */
export async function assetBytes(id: string, orgId: string | null) {
  const a = await getDb().query.orgSignatureAssets.findFirst({ where: orgId ? and(eq(schema.orgSignatureAssets.id, id), eq(schema.orgSignatureAssets.orgId, orgId)) : eq(schema.orgSignatureAssets.id, id) });
  if (!a) throw notFound("Image");
  return { bytes: await blobStore().get(a.blobKey), type: a.contentType };
}

// ---------------------------------------------------------------- work profile
export const profileSchema = z.object({
  jobTitle: z.string().trim().max(120).nullable().optional(),
  department: z.string().trim().max(120).nullable().optional(),
  mobilePhone: z.string().trim().max(60).nullable().optional(),
  officePhone: z.string().trim().max(60).nullable().optional(),
});
export type ProfilePatch = z.infer<typeof profileSchema>;
const nullIfEmpty = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() ? v.trim() : null);
export function profileValues(p: ProfilePatch) {
  return Object.fromEntries(Object.entries({ jobTitle: nullIfEmpty(p.jobTitle), department: nullIfEmpty(p.department), mobilePhone: nullIfEmpty(p.mobilePhone), officePhone: nullIfEmpty(p.officePhone) }).filter(([, v]) => v !== undefined));
}

/** Whether people may edit their own work profile (Admin → Signatures). On by default. */
export async function selfEditAllowed(orgId: string): Promise<boolean> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { policies: true } });
  return (org?.policies as { signatureProfileSelfEdit?: boolean } | undefined)?.signatureProfileSelfEdit !== false;
}
