/**
 * Unsubscribe from mailing lists (RFC 2369 List-Unsubscribe, RFC 8058 one-click).
 *
 * The reader offers "Unsubscribe" on inbound mail that carries a List-Unsubscribe header,
 * except in Spam (answering spam only confirms the address is live). The best method wins:
 *   1. one-click: the server POSTs "List-Unsubscribe=One-Click" to the https address, only
 *      when the message passed DKIM (RFC 8058 requires a signature over the headers), from a
 *      public address only, port 443, no redirects followed, 10 seconds at most;
 *   2. mailto: an email is sent from the mailbox to the list's address (it lands in Sent);
 *   3. link: the sender's page is returned for the person to open in a new tab.
 * Each list is remembered per mailbox (by List-Id, else the sender's address), so every
 * message from it shows "You unsubscribed". Optionally the sender is blocked as well.
 */
import https from "node:https";
import { isIP } from "node:net";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { vetHost } from "../migration/source";
import type { MailboxContext } from "../auth/authz";
import { sendMessage } from "./compose-service";
import { folderByKind } from "../org/provisioning";

export type UnsubscribeMethod = "one_click" | "mailto" | "link";
export interface UnsubscribeInfo {
  method: UnsubscribeMethod;
  /** What the method uses: the https address or the email address. */
  target: string;
  /** List-Id, else the sender's address. */
  listKey: string;
  /** When this mailbox unsubscribed from the list, if it did. */
  doneAt: string | null;
}

type HeaderPairs = Array<[string, string]> | null | undefined;

/** A header's value from stored [name, raw line] pairs: name removed, folding undone. */
export function headerValue(headers: HeaderPairs, name: string): string | null {
  const hit = (headers ?? []).find(([k]) => k.toLowerCase() === name);
  if (!hit) return null;
  return hit[1].replace(/^[^:]*:\s*/, "").replace(/\r?\n[ \t]+/g, " ").trim();
}

/** The https and mailto addresses in a List-Unsubscribe value (each inside angle brackets). */
export function parseListUnsubscribe(value: string): { https?: string; mailto?: { address: string; subject?: string; body?: string } } {
  const out: ReturnType<typeof parseListUnsubscribe> = {};
  for (const [, uri] of value.matchAll(/<\s*([^>\s]+)\s*>/g)) {
    if (!uri) continue;
    if (!out.https && /^https:\/\//i.test(uri)) {
      try { const u = new URL(uri); if (u.protocol === "https:" && !u.username && !u.password) out.https = u.toString(); } catch { /* not a URL */ }
    } else if (!out.mailto && /^mailto:/i.test(uri)) {
      try {
        const u = new URL(uri);
        const address = decodeURIComponent(u.pathname).trim();
        if (/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address)) {
          out.mailto = { address, subject: u.searchParams.get("subject") ?? undefined, body: u.searchParams.get("body") ?? undefined };
        }
      } catch { /* not a URL */ }
    }
  }
  return out;
}

type MessageForUnsubscribe = { direction: string; headers: HeaderPairs; authResults: Record<string, string> | null; fromAddress: string | null };

/** How this message can be unsubscribed from, without the "done" state. */
export function unsubscribeOptions(msg: MessageForUnsubscribe): Omit<UnsubscribeInfo, "doneAt"> | null {
  if (msg.direction !== "inbound") return null;
  const value = headerValue(msg.headers, "list-unsubscribe");
  if (!value) return null;
  const parsed = parseListUnsubscribe(value);
  const listId = headerValue(msg.headers, "list-id")?.match(/<([^>]+)>/)?.[1] ?? headerValue(msg.headers, "list-id");
  const listKey = (listId || msg.fromAddress || "").toLowerCase().slice(0, 500);
  if (!listKey) return null;
  const oneClick = /list-unsubscribe\s*=\s*one-click/i.test(headerValue(msg.headers, "list-unsubscribe-post") ?? "") && msg.authResults?.dkim === "pass";
  if (parsed.https && oneClick) return { method: "one_click", target: parsed.https, listKey };
  if (parsed.mailto) return { method: "mailto", target: parsed.mailto.address, listKey };
  if (parsed.https) return { method: "link", target: parsed.https, listKey };
  return null;
}

export async function unsubscribeInfo(mailboxId: string, msg: MessageForUnsubscribe): Promise<UnsubscribeInfo | null> {
  const opts = unsubscribeOptions(msg);
  if (!opts) return null;
  const done = await getDb().query.mailUnsubscribes.findFirst({
    where: and(eq(schema.mailUnsubscribes.mailboxId, mailboxId), eq(schema.mailUnsubscribes.listKey, opts.listKey)),
  });
  return { ...opts, doneAt: done?.createdAt.toISOString() ?? null };
}

/** POSTs the RFC 8058 body; resolves with the HTTP status. Replaced in tests. */
export type OneClickPost = (url: string) => Promise<number>;

export const oneClickPost: OneClickPost = async (url) => {
  const u = new URL(url);
  if (u.protocol !== "https:" || (u.port && u.port !== "443")) throw new AppError("invalid_input", "This list's unsubscribe address isn't a standard https address");
  let address: string;
  try { address = await vetHost(u.hostname, false); }
  catch { throw new AppError("invalid_input", "The list's unsubscribe server can't be reached or is on a private network"); }
  const body = "List-Unsubscribe=One-Click";
  return new Promise<number>((resolve, reject) => {
    const req = https.request({
      method: "POST", host: address, servername: isIP(u.hostname) ? undefined : u.hostname, port: 443, path: `${u.pathname}${u.search}`,
      headers: { Host: u.host, "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), "User-Agent": "Relaymail-Unsubscribe/1" },
      timeout: 10_000,
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => reject(new AppError("unavailable", `The list's server didn't answer (${e.message})`)));
    req.end(body);
  });
};

export async function unsubscribe(
  ctx: MailboxContext, actorUserId: string, messageId: string, opts: { block?: boolean; post?: OneClickPost } = {},
): Promise<{ method: UnsubscribeMethod; url?: string; blocked: boolean }> {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  const spam = await folderByKind(db, ctx.mailboxId, "spam");
  if (msg.folderId === spam.id) throw new AppError("invalid_input", "Unsubscribing from spam only confirms your address. Delete it or leave it in Spam instead");
  const how = unsubscribeOptions(msg);
  if (!how) throw new AppError("invalid_input", "This message doesn't offer a way to unsubscribe");

  let url: string | undefined;
  if (how.method === "one_click") {
    const status = await (opts.post ?? oneClickPost)(how.target);
    if (status < 200 || status >= 400) throw new AppError("unavailable", `The list's server refused the request (HTTP ${status}). Try again later`);
  } else if (how.method === "mailto") {
    if (ctx.permission !== "owner" && ctx.permission !== "delegate") throw new AppError("forbidden", "Unsubscribing sends an email, and you can't send from this mailbox");
    const m = parseListUnsubscribe(headerValue(msg.headers, "list-unsubscribe") ?? "").mailto!;
    const text = (m.body || "unsubscribe").slice(0, 2000).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    await sendMessage(ctx, { from: ctx.address, to: m.address, cc: "", bcc: "", subject: (m.subject || "unsubscribe").slice(0, 200), html: text, plainText: true, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false },
      { undoSeconds: 0, actorUserId });
  } else url = how.target;

  await db.insert(schema.mailUnsubscribes).values({ mailboxId: ctx.mailboxId, listKey: how.listKey, method: how.method })
    .onConflictDoUpdate({ target: [schema.mailUnsubscribes.mailboxId, schema.mailUnsubscribes.listKey], set: { method: how.method, createdAt: new Date() } });
  let blocked = false;
  if (opts.block && msg.fromAddress) {
    await db.insert(schema.senderLists).values({ mailboxId: ctx.mailboxId, listType: "block", value: msg.fromAddress.toLowerCase() }).onConflictDoNothing();
    blocked = true;
  }
  return { method: how.method, url, blocked };
}
