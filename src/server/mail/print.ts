/**
 * Printable / downloadable HTML of a message or a whole conversation (Reader → Print,
 * Save as HTML). Bodies are the stored, already-sanitized HTML (sanitized again here);
 * remote images stay blocked; inline images are embedded as data: URIs so the page works
 * offline and needs no requests. Headers are escaped text.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { formatForUser } from "../settings/preferences";
import { sanitizeEmailHtml } from "./sanitize";
import type { AddressJson } from "../db/schema";

const m = schema.messages;
/** Inline images above this total are left out rather than bloating the page. */
const MAX_EMBED_BYTES = 10 * 1024 * 1024;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const addrs = (l: AddressJson[]) => l.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");

export async function printableHtml(mailboxId: string, userId: string, messageId: string, opts: { conversation: boolean }): Promise<{ html: string; filename: string }> {
  const db = getDb();
  const first = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, mailboxId)) });
  if (!first) throw notFound("Message");
  const msgs = opts.conversation && first.conversationId
    ? await db.select().from(m).where(and(eq(m.mailboxId, mailboxId), eq(m.conversationId, first.conversationId))).orderBy(asc(m.receivedAt))
    : [first];
  const atts = await db.select().from(schema.attachments).where(inArray(schema.attachments.messageId, msgs.map((x) => x.id)));
  let budget = MAX_EMBED_BYTES;
  const dataUri = new Map<string, string>(); // `${messageId}:${cid}` → data URI
  for (const a of atts) {
    if (!a.isInline || !a.contentId || !a.messageId || a.scanStatus === "infected" || !/^image\/(png|jpe?g|gif|webp)$/i.test(a.contentType) || a.sizeBytes > budget) continue;
    const bytes = await blobStore().get(a.blobKey).catch(() => null);
    if (!bytes) continue;
    budget -= bytes.length;
    dataUri.set(`${a.messageId}:${a.contentId}`, `data:${a.contentType.toLowerCase()};base64,${bytes.toString("base64")}`);
  }

  const parts: string[] = [];
  for (const x of msgs) {
    const files = atts.filter((a) => a.messageId === x.id && !a.isInline).map((a) => a.filename);
    const body = x.htmlBody
      ? sanitizeEmailHtml(x.htmlBody, { allowRemoteImages: false, resolveCid: (cid) => dataUri.get(`${x.id}:${cid}`) }).html
      : `<pre style="white-space:pre-wrap;font:inherit">${esc(x.textBody ?? "")}</pre>`;
    const when = await formatForUser(userId, x.sentAt ?? x.receivedAt, "dateTimeLong");
    const rows: [string, string][] = [["From", x.fromName ? `${x.fromName} <${x.fromAddress ?? ""}>` : (x.fromAddress ?? "")], ["Date", when], ["To", addrs(x.toList)]];
    if (x.ccList.length) rows.push(["Cc", addrs(x.ccList)]);
    if (files.length) rows.push(["Attachments", files.join(", ")]);
    parts.push(`<section class="msg"><h2>${esc(x.subject || "(no subject)")}</h2><table class="hdr">${rows.map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join("")}</table><div class="body">${body}</div></section>`);
  }
  const title = first.subject || "(no subject)";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#111;margin:24px;max-width:900px}
h2{font-size:18px;margin:0 0 8px}.hdr{border-collapse:collapse;margin-bottom:12px;font-size:13px}
.hdr th{text-align:left;color:#555;font-weight:600;padding:1px 12px 1px 0;vertical-align:top;white-space:nowrap}
.msg{padding-bottom:20px;margin-bottom:20px;border-bottom:1px solid #ccc}.msg:last-child{border-bottom:0}
.body img{max-width:100%;height:auto}@media print{body{margin:0}.msg{break-inside:auto}}
</style></head><body>${parts.join("")}</body></html>`;
  const safeName = title.replace(/[^\w .-]+/g, "_").slice(0, 80).trim() || "message";
  return { html, filename: `${safeName}.html` };
}
