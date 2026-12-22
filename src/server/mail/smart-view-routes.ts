/**
 * API routes for smart views (smart-views.ts) and the attachments browser (attachment-files.ts).
 * Every route checks the mailbox with requireMailbox first.
 */
import { z } from "zod";
import type { RouteRegistrar } from "../api/router";
import { requireMailbox } from "../auth/authz";
import { attachmentFilesQuery, listAttachmentFiles } from "./attachment-files";
import { listExcludedSenders, notCategory, removeExcludedSender, senderInput } from "./smart-views";

const uuid = z.string().uuid();

export function registerSmartViewRoutes(route: RouteRegistrar) {
  // The attachments browser: a page of the mailbox's files.
  route("GET", "mailboxes/:mb/attachment-files", async ({ user, params, query }) => {
    const x = await requireMailbox(user.userId, params.mb!, "read");
    return listAttachmentFiles(x.mailboxId, attachmentFilesQuery.parse(Object.fromEntries(query)));
  });
  // "Not a newsletter" / "Not a notification" in the reader.
  route("POST", "mailboxes/:mb/messages/:id/not-category", async ({ user, params }) => {
    const x = await requireMailbox(user.userId, params.mb!, "write");
    return notCategory(x, user.userId, uuid.parse(params.id));
  });
  // Senders kept out of the smart views (Settings → Folders).
  route("GET", "mailboxes/:mb/smart-view-senders", async ({ user, params }) => listExcludedSenders((await requireMailbox(user.userId, params.mb!, "read")).mailboxId));
  route("DELETE", "mailboxes/:mb/smart-view-senders", async ({ user, params, query }) => {
    const x = await requireMailbox(user.userId, params.mb!, "write");
    await removeExcludedSender(x.mailboxId, senderInput.parse({ address: query.get("address") ?? "" }).address);
    return { ok: true };
  });
}
