/**
 * API routes for the AI extras (ai.ts: conversation summary, tasks and dates, important mail), the reader's
 * "Download all" (a ZIP of a message's attachments), text snippets (snippets.ts) and what the composer's send
 * checks need (the organization's domains). Mailbox routes check the mailbox with requireMailbox first.
 */
import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { RouteRegistrar } from "../api/router";
import { requireMailbox } from "../auth/authz";
import { membershipOf } from "../auth/security-policy";
import { adminContext } from "../admin/admin";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { uniqueZipNames, zipStream } from "../platform/zip-stream";
import { zipSegment } from "../platform/zip";
import * as ai from "./ai";
import * as snippets from "./snippets";

const uuid = z.string().uuid();
/** "Download all": at most this many files, this many bytes in all (one at a time is held in memory). */
export const ZIP_MAX_FILES = 100;
export const ZIP_MAX_BYTES = 250 * 1024 * 1024;
export const ZIP_TOO_LARGE = "These attachments are too large to download together. Download them one at a time.";

/** Shared snippets are managed by administrators who may change mail policies. */
async function sharedScope(userId: string) {
  const ctx = await adminContext(userId);
  if (!ctx.permissions.has("policies") || ctx.readOnly.has("policies")) throw new AppError("forbidden", "Managing shared snippets needs the Mail policies admin permission");
  return { orgId: ctx.orgId, owner: null };
}

export function registerAiComposeRoutes(route: RouteRegistrar) {
  // ---------------- AI extras (only when someone asks, for mail they can read)
  route("POST", "mailboxes/:mb/messages/:id/ai/conversation-summary", async ({ user, params }) =>
    ai.summarizeConversation(user.userId, (await requireMailbox(user.userId, params.mb!, "read")).mailboxId, uuid.parse(params.id)));
  route("POST", "mailboxes/:mb/messages/:id/ai/actions", async ({ user, params }) =>
    ai.extractActions(user.userId, (await requireMailbox(user.userId, params.mb!, "read")).mailboxId, uuid.parse(params.id)));
  route("POST", "mailboxes/:mb/ai/important", async ({ user, params, body }) =>
    ai.refineImportant(user.userId, (await requireMailbox(user.userId, params.mb!, "read")).mailboxId, z.object({ ids: z.array(uuid).max(30) }).parse(body).ids));

  // ---------------- "Download all": the message's attachments (not inline images) as one ZIP
  route("GET", "mailboxes/:mb/messages/:id/attachments-zip", async ({ user, params }) => {
    const x = await requireMailbox(user.userId, params.mb!, "read");
    const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(params.id)), eq(schema.messages.mailboxId, x.mailboxId)), columns: { id: true, subject: true, receivedAt: true } });
    if (!msg) throw notFound("Message");
    const atts = (await getDb().select({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, blobKey: schema.attachments.blobKey, scanStatus: schema.attachments.scanStatus })
      .from(schema.attachments).where(and(eq(schema.attachments.messageId, msg.id), eq(schema.attachments.mailboxId, x.mailboxId), eq(schema.attachments.isInline, false))))
      // Files with a virus are never served (as security/virus-scan.ts assertDownloadable).
      .filter((a) => a.scanStatus !== "infected");
    if (!atts.length) throw new AppError("not_found", "This message has no attachments to download");
    if (atts.length > ZIP_MAX_FILES || atts.reduce((n, a) => n + Number(a.sizeBytes), 0) > ZIP_MAX_BYTES) throw new AppError("invalid_input", ZIP_TOO_LARGE);
    const names = uniqueZipNames(atts.map((a) => a.filename));
    const stream = zipStream(atts.map((a, i) => ({ name: names[i]!, modified: msg.receivedAt, data: () => blobStore().get(a.blobKey) })));
    const file = `${zipSegment(msg.subject || "attachments", 60)}.zip`;
    return new NextResponse(stream, { headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="attachments.zip"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-store",
    } });
  }, { raw: true });

  // ---------------- the send checks: which domains are the organization's own
  route("GET", "me/org-domains", async ({ user }) => {
    const orgId = (await membershipOf(user.userId))?.orgId;
    if (!orgId) return { domains: [] };
    const rows = await getDb().select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.orgId, orgId));
    return { domains: rows.map((r) => r.name.toLowerCase()) };
  });

  // ---------------- text snippets: the person's own, and (read here) the organization's shared ones
  route("GET", "snippets", async ({ user }) => snippets.listSnippets(user.userId));
  route("POST", "snippets", async ({ user, body }) => snippets.saveSnippet(await snippets.personalScope(user.userId), body));
  route("PATCH", "snippets/:id", async ({ user, params, body }) => snippets.saveSnippet(await snippets.personalScope(user.userId), body, uuid.parse(params.id)));
  route("DELETE", "snippets/:id", async ({ user, params }) => { await snippets.deleteSnippet(await snippets.personalScope(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("GET", "org-snippets", async ({ user }) => {
    const scope = await sharedScope(user.userId);
    return snippets.listSharedSnippets(scope.orgId);
  });
  route("POST", "org-snippets", async ({ user, body }) => snippets.saveSnippet(await sharedScope(user.userId), body));
  route("PATCH", "org-snippets/:id", async ({ user, params, body }) => snippets.saveSnippet(await sharedScope(user.userId), body, uuid.parse(params.id)));
  route("DELETE", "org-snippets/:id", async ({ user, params }) => { await snippets.deleteSnippet(await sharedScope(user.userId), uuid.parse(params.id)); return { ok: true }; });
}
