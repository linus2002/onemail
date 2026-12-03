/**
 * Admin console → Organization: logo and announcement banner.
 *  - Logo: PNG, JPEG or WebP up to 256 KB (no SVG: it can carry script), checked by its
 *    magic bytes, stored in the blob store, served to signed-in members of the organization.
 *  - Announcement: one banner (info or warning, optional end) shown in Mail to everyone;
 *    people can dismiss it (per device). Each new text gets a new id, so it shows again.
 */
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { blobStore } from "../platform/storage";
import type { AdminCtx } from "./admin";

const MAX_LOGO = 256 * 1024;
export type Announcement = { id: string; text: string; level: "info" | "warning"; until: string | null };
type Branding = { logoKey?: string; logoType?: string; announcement?: Announcement | null };

export const announcementSchema = z.object({
  text: z.string().trim().min(1).max(500),
  level: z.enum(["info", "warning"]).default("info"),
  until: z.coerce.date().nullable().default(null),
}).nullable();

/** Image type from its first bytes (PNG, JPEG, WebP), or null. */
export function sniffImage(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

async function branding(orgId: string): Promise<Branding> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  return (org?.branding ?? {}) as Branding;
}
const patch = (orgId: string, p: Partial<Branding>) =>
  getDb().update(schema.organizations).set({ branding: sql`${schema.organizations.branding} || ${JSON.stringify(p)}::jsonb`, updatedAt: new Date() }).where(eq(schema.organizations.id, orgId));

export async function setLogo(ctx: AdminCtx, buf: Buffer | null) {
  if (buf === null) {
    await getDb().update(schema.organizations).set({ branding: sql`${schema.organizations.branding} - 'logoKey' - 'logoType'` }).where(eq(schema.organizations.id, ctx.orgId));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.org.logo_remove" });
    return { ok: true };
  }
  if (buf.length > MAX_LOGO) throw new AppError("invalid_input", "The logo can be at most 256 KB");
  const type = sniffImage(buf);
  if (!type) throw new AppError("invalid_input", "Use a PNG, JPEG or WebP image");
  const { key } = await blobStore().put(buf);
  await patch(ctx.orgId, { logoKey: key, logoType: type });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.org.logo", meta: { bytes: buf.length, type } });
  return { ok: true };
}

export async function orgLogo(orgId: string) {
  const b = await branding(orgId);
  if (!b.logoKey || !b.logoType) throw notFound("Logo");
  return { bytes: await blobStore().get(b.logoKey), type: b.logoType, key: b.logoKey };
}

export async function setAnnouncement(ctx: AdminCtx, raw: unknown) {
  const v = announcementSchema.parse(raw);
  const announcement: Announcement | null = v ? { id: crypto.randomUUID(), text: v.text, level: v.level, until: v.until ? v.until.toISOString() : null } : null;
  await patch(ctx.orgId, { announcement });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: announcement ? "admin.org.announce" : "admin.org.announce_end", meta: announcement ? { text: announcement.text, until: announcement.until } : {} });
  return announcement;
}

/** What Mail shows: whether there's a logo (and its version), and the current announcement unless it has ended. */
export async function publicBranding(orgId: string) {
  const b = await branding(orgId);
  const a = b.announcement && (!b.announcement.until || new Date(b.announcement.until) > new Date()) ? b.announcement : null;
  return { logoVersion: b.logoKey ? b.logoKey.slice(0, 12) : null, announcement: a };
}
