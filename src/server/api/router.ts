/**
 * JSON API router. One table of routes = one documented contract (API_DOCUMENTATION.md).
 * Every handler receives an authenticated user (unless `public`), and mailbox-scoped
 * routes resolve authorization via requireMailbox before touching data.
 */
import { NextResponse, type NextRequest } from "next/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import * as auth from "../auth/service";
import { listAccessibleMailboxes, requireMailbox, type Capability } from "../auth/authz";
import * as mail from "../mail/mailbox-service";
import * as compose from "../mail/compose-service";
import { filterInputSchema } from "../mail/rules";
import { getPreferences, updatePreferences } from "../settings/preferences";
import { assertSameOrigin, clearSessionCookie, clientInfo, sessionUser, setSessionCookie, SESSION_COOKIE } from "./http";
import type { SessionUser } from "../auth/service";
import { registerAppRoutes } from "../apps/routes";
import { registerStreamRoutes } from "../apps/streams";
import { registerAdminRoutes } from "../admin/admin";
import { DEFAULT_SECURITY, passwordRules } from "../auth/security-policy";
import * as recovery from "../auth/recovery";
import * as external from "../mail/external-sync";
import * as forwarding from "../mail/forwarding";
import * as sendAs from "../mail/send-as";
import * as mailApps from "../access/auth";
import * as storage from "../mail/storage";
import { adminContext } from "../admin/admin";

type Ctx = { req: NextRequest; params: Record<string, string>; user: SessionUser; body: unknown; query: URLSearchParams };
type Handler = (ctx: Ctx) => Promise<unknown>;
interface Route { method: string; pattern: string; handler: Handler; public?: boolean; raw?: boolean; restricted?: boolean; crossSite?: boolean }

const routes: Route[] = [];
/**
 * restricted: usable while the security policy still requires account actions (two-factor setup, password change).
 * crossSite: skips the same-origin check, for posts other sites make on purpose (the SAML ACS). Such a route must
 * authenticate the request itself and must not act on the session cookie.
 */
const route = (method: string, pattern: string, handler: Handler, opts: { public?: boolean; raw?: boolean; restricted?: boolean; crossSite?: boolean } = {}) => routes.push({ method, pattern, handler, ...opts });
export type RouteRegistrar = typeof route;

const mb = (ctx: Ctx, cap: Capability) => requireMailbox(ctx.user.userId, ctx.params.mb!, cap);
const uuid = z.string().uuid();
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// ---------------------------------------------------------------- auth
route("POST", "auth/register", async ({ req, body }) => {
  const input = auth.registerSchema.parse(body);
  const r = await auth.register(input, clientInfo(req));
  const res = NextResponse.json({ ok: true, mailboxId: r.mailbox.id });
  setSessionCookie(res, r.session.token);
  return res;
}, { public: true });

route("POST", "auth/login", async ({ req, body }) => {
  const { email, password } = z.object({ email: z.string().min(3).max(320), password: z.string().min(1).max(256) }).parse(body);
  const r = await auth.login(email, password, clientInfo(req));
  const res = NextResponse.json({ status: r.status });
  setSessionCookie(res, r.token);
  return res;
}, { public: true });

route("POST", "auth/mfa", async ({ req, body }) => {
  const { code } = z.object({ code: z.string().min(6).max(8) }).parse(body);
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) throw new AppError("unauthenticated", "Sign in again");
  await auth.completeMfa(token, code);
  return { ok: true };
}, { public: true });

route("POST", "auth/logout", async ({ req }) => {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) await auth.logout(token);
  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res);
  return res;
}, { public: true });

// ---------------------------------------------------------------- recovery (public; the emailed token is the credential)
route("POST", "auth/password/forgot", async ({ req, body }) => {
  await recovery.requestPasswordReset(z.object({ email: z.string().max(320) }).parse(body).email, clientInfo(req));
  return { ok: true }; // same answer whether or not the account exists
}, { public: true });
route("GET", "auth/password/reset/:token", async ({ params }) => recovery.lookupReset(params.token!), { public: true });
route("POST", "auth/password/reset", async ({ req, body }) => {
  const v = z.object({ token: z.string().min(10).max(200), password: z.string().max(256) }).parse(body);
  return recovery.resetPassword(v.token, v.password, clientInfo(req));
}, { public: true });
route("GET", "auth/forwarding/:token", async ({ params }) => forwarding.lookupConfirmation(params.token!), { public: true });
route("POST", "auth/forwarding/confirm", async ({ body }) => forwarding.confirmForwarding(z.object({ token: z.string().min(10).max(200) }).parse(body).token), { public: true });
route("POST", "auth/verify-email", async ({ body }) => recovery.verifyRecoveryEmail(z.object({ token: z.string().min(10).max(200) }).parse(body).token), { public: true });

route("GET", "me", async ({ user }) => ({
  user: { id: user.userId, email: user.email, displayName: user.displayName },
  requiredActions: user.requiredActions ?? [],
  passwordRules: passwordRules((user.security ?? DEFAULT_SECURITY).password),
  orgRole: (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId) }))?.role ?? "user",
  adminAccess: await adminContext(user.userId).then(() => true, () => false),
  // Each mailbox carries its verified Send-mail-as addresses for the composer's From list.
  mailboxes: await Promise.all((await listAccessibleMailboxes(user.userId)).map(async (m) => ({ ...m, sendAs: (await sendAs.verifiedSendAs(m.id)).map((s) => s.address) }))),
  preferences: await getPreferences(user.userId),
}), { restricted: true });
route("PATCH", "me/preferences", async ({ user, body }) => updatePreferences(user.userId, body));
route("GET", "me/sessions", async ({ user }) => ({ current: user.sessionId, sessions: await auth.listSessions(user.userId) }));
route("DELETE", "me/sessions/:id", async ({ user, params }) => { await auth.revokeSession(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("GET", "me/login-history", async ({ user }) => auth.loginHistory(user.userId));
route("POST", "me/password", async ({ user, body }) => {
  const { current, next } = z.object({ current: z.string(), next: z.string() }).parse(body);
  await auth.changePassword(user.userId, current, next, user.sessionId);
  return { ok: true };
}, { restricted: true });
route("GET", "me/recovery-email", async ({ user }) => recovery.recoveryStatus(user.userId), { restricted: true });
route("PUT", "me/recovery-email", async ({ user, body }) => {
  const v = z.object({ email: z.string().max(320), password: z.string().max(256) }).parse(body);
  return recovery.setRecoveryEmail(user.userId, v.email, v.password);
}, { restricted: true });
route("POST", "me/recovery-email/resend", async ({ user }) => { await recovery.resendVerification(user.userId); return { ok: true }; }, { restricted: true });
route("DELETE", "me/recovery-email", async ({ user, body }) => { await recovery.removeRecoveryEmail(user.userId, z.object({ password: z.string().max(256) }).parse(body).password); return { ok: true }; });
// ---------------------------------------------------------------- mail apps (IMAP / POP / SMTP) and app passwords
route("GET", "me/mail-apps", async ({ user }) => mailApps.clientSettings(user.userId));
route("PATCH", "me/mail-apps", async ({ user, body }) => {
  await mailApps.updateClientSettings(user.userId, z.object({ imapEnabled: z.boolean(), popEnabled: z.boolean(), popDeleteAction: z.enum(["keep", "read", "trash"]) }).partial().parse(body));
  return { ok: true };
});
route("POST", "me/app-passwords", async ({ user, body }) => mailApps.createAppPassword(user.userId, z.object({ name: z.string().max(60) }).parse(body).name));
route("DELETE", "me/app-passwords/:id", async ({ user, params }) => { await mailApps.revokeAppPassword(user.userId, uuid.parse(params.id)); return { ok: true }; });
route("POST", "me/mfa/setup", async ({ user }) => auth.beginTotpSetup(user.userId), { restricted: true });
route("POST", "me/mfa/confirm", async ({ user, body }) => { await auth.confirmTotpSetup(user.userId, z.object({ code: z.string() }).parse(body).code); return { ok: true }; }, { restricted: true });
route("POST", "me/mfa/disable", async ({ user, body }) => { await auth.disableTotp(user.userId, z.object({ password: z.string() }).parse(body).password); return { ok: true }; });

// ---------------------------------------------------------------- folders & tags
route("GET", "mailboxes/:mb/folders", async (c) => { const x = await mb(c, "read"); return { folders: await mail.listFolders(x.mailboxId), tags: await mail.listTags(x.mailboxId) }; });
route("POST", "mailboxes/:mb/folders", async (c) => {
  const x = await mb(c, "write");
  const { name, parentId } = z.object({ name: z.string(), parentId: uuid.nullable().default(null) }).parse(c.body);
  return mail.createFolder(x.mailboxId, name, parentId);
});
route("PATCH", "mailboxes/:mb/folders/:id", async (c) => {
  const x = await mb(c, "write");
  const patch = z.object({ name: z.string().optional(), parentId: uuid.nullable().optional(), color: z.string().max(20).nullable().optional(), position: z.number().int().optional() }).parse(c.body);
  await mail.updateFolder(x.mailboxId, uuid.parse(c.params.id), patch);
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/folders/:id", async (c) => { const x = await mb(c, "write"); await mail.deleteFolder(x.mailboxId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/folders/:id/empty", async (c) => { const x = await mb(c, "write"); await mail.emptyFolder(x.mailboxId, uuid.parse(c.params.id), c.user); return { ok: true }; });
route("POST", "mailboxes/:mb/folders/:id/mark-read", async (c) => { const x = await mb(c, "write"); await mail.markFolderRead(x.mailboxId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/tags", async (c) => { const x = await mb(c, "write"); return mail.createTag(x.mailboxId, z.object({ name: z.string(), color: z.string() }).parse(c.body)); });
route("PATCH", "mailboxes/:mb/tags/:id", async (c) => { const x = await mb(c, "write"); await mail.updateTag(x.mailboxId, uuid.parse(c.params.id), c.body as never); return { ok: true }; });
route("DELETE", "mailboxes/:mb/tags/:id", async (c) => { const x = await mb(c, "write"); await mail.deleteTag(x.mailboxId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- external accounts (owner only: they bring outside credentials)
route("GET", "mailboxes/:mb/external-accounts", async (c) => external.listAccounts((await mb(c, "admin")).mailboxId));
route("POST", "mailboxes/:mb/external-accounts/test", async (c) => external.testAccount((await mb(c, "admin")).mailboxId, c.body));
route("POST", "mailboxes/:mb/external-accounts", async (c) => external.addAccount(await mb(c, "admin"), c.user.userId, c.body));
route("PATCH", "mailboxes/:mb/external-accounts/:id", async (c) => { await external.updateAccount(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id), c.body); return { ok: true }; });
route("DELETE", "mailboxes/:mb/external-accounts/:id", async (c) => { await external.removeAccount(await mb(c, "admin"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/external-accounts/:id/sync", async (c) => { await external.syncNow((await mb(c, "admin")).mailboxId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- account forwarding (changing it needs "send": it sends mail out of the mailbox)
route("GET", "mailboxes/:mb/forwarding", async (c) => forwarding.forwardingOverview(await mb(c, "read")));
route("PUT", "mailboxes/:mb/forwarding", async (c) => { await forwarding.updateForwarding(await mb(c, "send"), c.user.userId, c.body); return { ok: true }; });
route("POST", "mailboxes/:mb/forwarding/addresses", async (c) => forwarding.addForwardingAddress(await mb(c, "send"), c.user.userId, z.object({ address: z.string().max(320) }).parse(c.body).address));
route("POST", "mailboxes/:mb/forwarding/addresses/:id/resend", async (c) => { await forwarding.resendConfirmation(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("DELETE", "mailboxes/:mb/forwarding/addresses/:id", async (c) => { await forwarding.removeForwardingAddress(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });

// ---------------------------------------------------------------- send mail as (needs "send": it adds From addresses)
route("GET", "mailboxes/:mb/send-as", async (c) => sendAs.listSendAs((await mb(c, "read")).mailboxId));
route("POST", "mailboxes/:mb/send-as", async (c) => sendAs.addSendAs(await mb(c, "send"), c.user.userId, c.body));
route("PATCH", "mailboxes/:mb/send-as/:id", async (c) => sendAs.updateSendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id), c.body));
route("DELETE", "mailboxes/:mb/send-as/:id", async (c) => { await sendAs.removeSendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send-as/:id/resend", async (c) => { await sendAs.resendCode(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send-as/:id/verify", async (c) => sendAs.verifySendAs(await mb(c, "send"), c.user.userId, uuid.parse(c.params.id), z.object({ code: z.string().max(20) }).parse(c.body).code));

// ---------------------------------------------------------------- storage view
route("GET", "mailboxes/:mb/storage", async (c) => storage.storageOverview((await mb(c, "read")).mailboxId));

// ---------------------------------------------------------------- messages
route("GET", "mailboxes/:mb/messages", async (c) => {
  const x = await mb(c, "read");
  return mail.listMessages(x.mailboxId, mail.listQuerySchema.parse(Object.fromEntries(c.query)));
});
route("GET", "mailboxes/:mb/messages/:id", async (c) => { const x = await mb(c, "read"); return mail.getMessage(x.mailboxId, uuid.parse(c.params.id)); });
route("GET", "mailboxes/:mb/conversations/:id", async (c) => { const x = await mb(c, "read"); return mail.getConversation(x.mailboxId, uuid.parse(c.params.id)); });
route("POST", "mailboxes/:mb/messages/actions", async (c) => {
  const x = await mb(c, "write");
  const { ids, action } = z.object({ ids: z.array(uuid).min(1).max(1000), action: mail.actionSchema }).parse(c.body);
  return mail.applyAction(x.mailboxId, ids, action, c.user);
});
/** View original (RFC 5322 source) — served as text/plain, never rendered. */
route("GET", "mailboxes/:mb/messages/:id/original", async (c) => {
  const x = await mb(c, "read");
  const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(c.params.id)), eq(schema.messages.mailboxId, x.mailboxId)) });
  if (!msg?.rawBlobKey) throw notFound("Original message");
  const raw = await blobStore().get(msg.rawBlobKey);
  const download = c.query.get("download") === "1";
  return new NextResponse(new Uint8Array(raw), { headers: {
    "Content-Type": download ? "message/rfc822" : "text/plain; charset=utf-8",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="message-${msg.id}.eml"`,
    "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
  } });
}, { raw: true });

// ---------------------------------------------------------------- attachments
route("POST", "mailboxes/:mb/attachments", async (c) => {
  const x = await mb(c, "write");
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
  if (file.size > MAX_UPLOAD_BYTES) throw new AppError("quota_exceeded", `Attachments are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const buf = Buffer.from(await file.arrayBuffer());
  const { key } = await blobStore().put(buf);
  const inline = form.get("inline") === "1";
  const [row] = await getDb().insert(schema.attachments).values({
    mailboxId: x.mailboxId, filename: (file.name || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 255),
    contentType: file.type || "application/octet-stream", sizeBytes: buf.length, blobKey: key,
    isInline: inline, contentId: inline ? `${crypto.randomUUID()}@relaymail` : null,
  }).returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentType: schema.attachments.contentType, contentId: schema.attachments.contentId });
  return row;
}, { raw: false });
route("GET", "mailboxes/:mb/attachments/:id", async (c) => {
  const x = await mb(c, "read");
  const att = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, uuid.parse(c.params.id)), eq(schema.attachments.mailboxId, x.mailboxId)) });
  if (!att) throw notFound("Attachment");
  const data = await blobStore().get(att.blobKey);
  // Only images may render inline (needed for cid: images); everything else downloads. Never serve active content inline.
  const safeInline = /^image\/(png|jpe?g|gif|webp)$/i.test(att.contentType) && c.query.get("download") !== "1";
  return new NextResponse(new Uint8Array(data), { headers: {
    "Content-Type": safeInline ? att.contentType : "application/octet-stream",
    "Content-Disposition": `${safeInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=3600",
  } });
}, { raw: true });
route("GET", "mailboxes/:mb/attachments", async (c) => {
  const x = await mb(c, "read");
  const q = c.query.get("q") ?? "";
  return getDb().select({
    id: schema.attachments.id, filename: schema.attachments.filename, contentType: schema.attachments.contentType, sizeBytes: schema.attachments.sizeBytes,
    messageId: schema.attachments.messageId, createdAt: schema.attachments.createdAt, subject: schema.messages.subject, fromAddress: schema.messages.fromAddress,
  }).from(schema.attachments).innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .where(and(eq(schema.attachments.mailboxId, x.mailboxId), eq(schema.attachments.isInline, false), q ? ilike(schema.attachments.filename, `%${q}%`) : undefined))
    .orderBy(desc(schema.attachments.createdAt)).limit(200);
});

// ---------------------------------------------------------------- compose
route("POST", "mailboxes/:mb/drafts", async (c) => compose.saveDraft(await mb(c, "write"), compose.composeSchema.parse(c.body)));
route("DELETE", "mailboxes/:mb/drafts/:id", async (c) => { await compose.discardDraft(await mb(c, "write"), uuid.parse(c.params.id)); return { ok: true }; });
route("POST", "mailboxes/:mb/send", async (c) => {
  const x = await mb(c, "send");
  const body = z.object({ message: compose.composeSchema, scheduledAt: z.coerce.date().optional() }).parse(c.body);
  const prefs = await getPreferences(c.user.userId);
  return compose.sendMessage(x, body.message, { undoSeconds: body.scheduledAt ? 0 : prefs.compose.undoSendSeconds, scheduledAt: body.scheduledAt });
});
route("POST", "mailboxes/:mb/send/:id/cancel", async (c) => { await compose.cancelSend(await mb(c, "send"), uuid.parse(c.params.id)); return { ok: true }; });
route("GET", "mailboxes/:mb/prepare/:id", async (c) => {
  const mode = z.enum(["reply", "reply_all", "forward"]).parse(c.query.get("mode"));
  return compose.prepareReply(await mb(c, "read"), uuid.parse(c.params.id), mode, c.user.userId);
});

// ---------------------------------------------------------------- filters, sender lists, vacation
route("GET", "mailboxes/:mb/filters", async (c) => {
  const x = await mb(c, "read");
  return getDb().select().from(schema.filters).where(eq(schema.filters.mailboxId, x.mailboxId)).orderBy(schema.filters.direction, schema.filters.position);
});
// Filters and the vacation reply can forward or send mail as the mailbox, so changing them needs "send" (matters for shared mailboxes).
route("POST", "mailboxes/:mb/filters", async (c) => {
  const x = await mb(c, "send");
  const f = filterInputSchema.parse(c.body);
  const [{ max }] = (await getDb().execute<{ max: number }>(sql`select coalesce(max(position), -1)::int as max from filters where mailbox_id = ${x.mailboxId} and direction = ${f.direction}`)).rows as [{ max: number }];
  const [row] = await getDb().insert(schema.filters).values({ mailboxId: x.mailboxId, ...f, position: max + 1 }).returning();
  return row;
});
route("PUT", "mailboxes/:mb/filters/:id", async (c) => {
  const x = await mb(c, "send");
  const f = filterInputSchema.parse(c.body);
  const res = await getDb().update(schema.filters).set(f).where(and(eq(schema.filters.id, uuid.parse(c.params.id)), eq(schema.filters.mailboxId, x.mailboxId))).returning();
  if (!res.length) throw notFound("Filter");
  return res[0];
});
route("POST", "mailboxes/:mb/filters/reorder", async (c) => {
  const x = await mb(c, "send");
  const { ids } = z.object({ ids: z.array(uuid).max(500) }).parse(c.body);
  await getDb().transaction(async (tx) => {
    for (const [i, id] of ids.entries()) await tx.update(schema.filters).set({ position: i }).where(and(eq(schema.filters.id, id), eq(schema.filters.mailboxId, x.mailboxId)));
  });
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/filters/:id", async (c) => {
  const x = await mb(c, "send");
  await getDb().delete(schema.filters).where(and(eq(schema.filters.id, uuid.parse(c.params.id)), eq(schema.filters.mailboxId, x.mailboxId)));
  return { ok: true };
});
route("GET", "mailboxes/:mb/sender-lists", async (c) => {
  const x = await mb(c, "read");
  return getDb().select().from(schema.senderLists).where(eq(schema.senderLists.mailboxId, x.mailboxId)).orderBy(schema.senderLists.listType, schema.senderLists.value);
});
route("POST", "mailboxes/:mb/sender-lists", async (c) => {
  const x = await mb(c, "write");
  const v = z.object({ listType: z.enum(["allow", "block", "trusted", "reject"]), value: z.string().trim().toLowerCase().regex(/^(@[a-z0-9.-]+\.[a-z]{2,}|[^\s@]+@[a-z0-9.-]+\.[a-z]{2,})$/, "Enter an email address or @domain") }).parse(c.body);
  await getDb().insert(schema.senderLists).values({ mailboxId: x.mailboxId, ...v }).onConflictDoNothing();
  return { ok: true };
});
route("DELETE", "mailboxes/:mb/sender-lists/:id", async (c) => {
  const x = await mb(c, "write");
  await getDb().delete(schema.senderLists).where(and(eq(schema.senderLists.id, uuid.parse(c.params.id)), eq(schema.senderLists.mailboxId, x.mailboxId)));
  return { ok: true };
});
const vacationSchema = z.object({
  enabled: z.boolean(), startsAt: z.coerce.date().nullable(), endsAt: z.coerce.date().nullable(),
  subject: z.string().max(998), body: z.string().max(50000), externalBody: z.string().max(50000).nullable(),
  replyToOrg: z.boolean(), replyToExternal: z.boolean(), externalScope: z.enum(["all", "contacts", "non_contacts"]),
  intervalDays: z.number().int().min(0).max(30), directOnly: z.boolean(),
}).refine((v) => !v.startsAt || !v.endsAt || v.startsAt < v.endsAt, "End must be after start");
route("GET", "mailboxes/:mb/vacation", async (c) => {
  const x = await mb(c, "read");
  return (await getDb().query.vacationResponders.findFirst({ where: eq(schema.vacationResponders.mailboxId, x.mailboxId) })) ?? null;
});
route("PUT", "mailboxes/:mb/vacation", async (c) => {
  const x = await mb(c, "send");
  const v = vacationSchema.parse(c.body);
  await getDb().insert(schema.vacationResponders).values({ mailboxId: x.mailboxId, ...v })
    .onConflictDoUpdate({ target: schema.vacationResponders.mailboxId, set: { ...v, updatedAt: new Date() } });
  return { ok: true };
});

// ---------------------------------------------------------------- signatures
route("GET", "signatures", async ({ user }) => getDb().select().from(schema.signatures).where(eq(schema.signatures.userId, user.userId)));
const sigSchema = z.object({ name: z.string().trim().min(1).max(100), html: z.string().max(100_000), defaultForNew: z.array(z.string().email()).max(50), defaultForReply: z.array(z.string().email()).max(50) });
route("POST", "signatures", async ({ user, body }) => {
  const v = sigSchema.parse(body);
  const [row] = await getDb().insert(schema.signatures).values({ userId: user.userId, ...v, html: (await import("../mail/sanitize")).sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html }).returning();
  return row;
});
route("PUT", "signatures/:id", async ({ user, body, params }) => {
  const v = sigSchema.parse(body);
  const html = (await import("../mail/sanitize")).sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html;
  await getDb().update(schema.signatures).set({ ...v, html }).where(and(eq(schema.signatures.id, uuid.parse(params.id)), eq(schema.signatures.userId, user.userId)));
  return { ok: true };
});
route("DELETE", "signatures/:id", async ({ user, params }) => {
  await getDb().delete(schema.signatures).where(and(eq(schema.signatures.id, uuid.parse(params.id)), eq(schema.signatures.userId, user.userId)));
  return { ok: true };
});

// ---------------------------------------------------------------- recipient autocomplete
route("GET", "contacts/suggest", async ({ user, query }) => {
  const q = (query.get("q") ?? "").trim().toLowerCase();
  if (q.length < 1) return [];
  const like = `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;
  const db = getDb();
  const [frequent, contacts] = await Promise.all([
    db.select({ address: schema.recipientStats.address, name: schema.recipientStats.name, score: schema.recipientStats.useCount }).from(schema.recipientStats)
      .where(and(eq(schema.recipientStats.userId, user.userId), or(ilike(schema.recipientStats.address, like), ilike(sql`coalesce(${schema.recipientStats.name}, '')`, like))))
      .orderBy(desc(schema.recipientStats.useCount)).limit(8),
    db.execute<{ address: string; name: string }>(sql`
      select e.value #>> '{}' as address, c.display_name as name from contacts c, jsonb_array_elements(c.emails) e
      where (c.owner_user_id = ${user.userId} or (c.owner_user_id is null and c.org_id in (select org_id from org_members where user_id = ${user.userId})))
        and ((e.value #>> '{}') ilike ${like} or c.display_name ilike ${like}) limit 8`),
  ]);
  const seen = new Set<string>();
  return [...frequent, ...contacts.rows].filter((r) => (seen.has(r.address) ? false : (seen.add(r.address), true))).slice(0, 10);
});

// ---------------------------------------------------------------- productivity apps (calendar, todo, notes, contacts, bookmarks)
registerAppRoutes(route);
registerStreamRoutes(route);
registerAdminRoutes(route);

// ---------------------------------------------------------------- dispatcher
function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/"), s = path.split("/");
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i]!.startsWith(":")) params[p[i]!.slice(1)] = decodeURIComponent(s[i]!);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

export async function dispatch(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const { errorResponse } = await import("./http");
  try {
    const path = segments.join("/");
    let found: { r: Route; params: Record<string, string> } | null = null;
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const params = match(r.pattern, path);
      if (params) { found = { r, params }; break; }
    }
    if (!found) throw new AppError("not_found", "Unknown API endpoint");
    if (!found.r.crossSite) assertSameOrigin(req);
    const user = found.r.public ? (undefined as unknown as SessionUser) : await sessionUser(req, { allowRestricted: found.r.restricted });
    const isJson = req.headers.get("content-type")?.includes("application/json");
    const body = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && isJson ? await req.json().catch(() => { throw new AppError("invalid_input", "Malformed JSON"); }) : undefined;
    const result = await found.r.handler({ req, params: found.params, user, body, query: req.nextUrl.searchParams });
    if (result instanceof NextResponse) return result;
    return NextResponse.json(result ?? { ok: true }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}

