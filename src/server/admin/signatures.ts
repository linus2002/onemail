/** Admin → Signatures: organization signature templates, their images, and whether people edit their own work profile. */
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { readFormLimited } from "../api/http";
import type { RouteRegistrar } from "../api/router";
import { adminContext, type AdminCtx } from "./admin";
import { scopedUserIds } from "./roles";
import { addAsset, cleanTemplateHtml, deleteTemplate, FIELDS, fillTemplate, forDisplay, listTemplates, profileFor, saveTemplate, selfEditAllowed } from "../mail/org-signatures";

const uuid = z.string().uuid();

/** A template that reaches beyond someone's scope would change other people's mail: scoped admin roles can't manage these. */
function assertUnscoped(ctx: AdminCtx) {
  if (ctx.scope) throw new AppError("forbidden", "Admin roles limited to some domains or groups can't manage organization signatures");
}

export function registerSignatureRoutes(route: RouteRegistrar) {
  route("GET", "admin/signatures", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    return {
      templates: (await listTemplates(ctx.orgId)).map((t) => ({ ...t, html: forDisplay(t.html) })),
      fields: FIELDS,
      selfEdit: await selfEditAllowed(ctx.orgId),
    };
  });
  route("POST", "admin/signatures", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    assertUnscoped(ctx);
    const row = await saveTemplate(ctx.orgId, null, body);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.signature.create", targetType: "signature_template", targetId: row.id, meta: { name: row.name, mode: row.mode, scope: row.scopeKind } });
    return { ...row, html: forDisplay(row.html) };
  });
  // Registered before "admin/signatures/:id": the dispatcher takes the first route that matches.
  route("PUT", "admin/signatures/settings", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    assertUnscoped(ctx);
    const v = z.object({ selfEdit: z.boolean() }).parse(body);
    await getDb().update(schema.organizations)
      .set({ policies: sql`${schema.organizations.policies} || ${JSON.stringify({ signatureProfileSelfEdit: v.selfEdit })}::jsonb` })
      .where(eq(schema.organizations.id, ctx.orgId));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.signature.settings", meta: v });
    return { ok: true };
  });
  route("PUT", "admin/signatures/:id", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    assertUnscoped(ctx);
    const row = await saveTemplate(ctx.orgId, uuid.parse(params.id), body);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.signature.update", targetType: "signature_template", targetId: row.id, meta: { name: row.name, mode: row.mode, scope: row.scopeKind, enabled: row.enabled } });
    return { ...row, html: forDisplay(row.html) };
  });
  route("DELETE", "admin/signatures/:id", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    assertUnscoped(ctx);
    const id = uuid.parse(params.id);
    await deleteTemplate(ctx.orgId, id);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.signature.delete", targetType: "signature_template", targetId: id });
    return { ok: true };
  });
  /** An image for templates (logo, banner); returns the reference to put in the template. */
  route("POST", "admin/signatures/assets", async ({ user, req }) => {
    const ctx = await adminContext(user.userId);
    assertUnscoped(ctx);
    const file = (await readFormLimited(req, 1024 * 1024 + 64 * 1024, "Signature images can be at most 1 MB")).get("file");
    if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
    return addAsset(ctx.orgId, Buffer.from(await file.arrayBuffer()), file.name || "image");
  });
  /** The template filled in with the admin's own details (or a chosen person's), for the editor's preview. */
  route("POST", "admin/signatures/preview", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    const v = z.object({ html: z.string().max(200_000), userId: uuid.optional() }).parse(body);
    const who = v.userId ?? ctx.userId;
    // A scoped admin role may only preview with the details of people it covers.
    if (who !== ctx.userId) {
      const scoped = await scopedUserIds(ctx);
      if (scoped && !scoped.has(who)) throw new AppError("forbidden", "This person is outside your admin role's scope");
    }
    const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, who) });
    if (!member || member.orgId !== ctx.orgId) throw new AppError("invalid_input", "Unknown person");
    const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, who), columns: { email: true } });
    return { html: forDisplay(fillTemplate(cleanTemplateHtml(v.html), await profileFor(who, ctx.orgId, u?.email ?? ""))) };
  });
}
