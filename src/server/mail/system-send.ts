/**
 * Sending of system-generated messages (auto replies, forwards, calendar
 * invitations and replies). Local recipients are delivered in-process; remote
 * ones get a Sent copy (so the user can audit what was sent on their behalf)
 * plus a queued SMTP delivery.
 */
import MailComposer from "nodemailer/lib/mail-composer";
import { getDb, schema } from "../db";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { folderByKind } from "../org/provisioning";
import { ingestRaw, resolveRecipient } from "./ingest";
import { addressInScope, orgDomainNames, policyForMailbox } from "./policy";

export function composeMime(opts: ConstructorParameters<typeof MailComposer>[0]): Promise<Buffer> {
  return new Promise((resolve, reject) => new MailComposer(opts).compile().build((e, b) => (e ? reject(e) : resolve(b))));
}

export async function sendSystemMessage(mailboxId: string, raw: Buffer, from: string, toAll: string[], meta: { subject?: string; snippet?: string } = {}) {
  // Automatic mail follows the mailbox's mail policy too: recipients outside its sending scope are skipped.
  const { orgId, rules } = await policyForMailbox(mailboxId);
  const internal = rules.sending.scope === "anyone" ? new Set<string>() : await orgDomainNames(orgId);
  const to = toAll.filter((a) => addressInScope(rules.sending, a, internal));
  if (!to.length) return;
  const local: string[] = [];
  const remote: string[] = [];
  for (const r of to) ((await resolveRecipient(r, { senderOrgId: orgId })) ? local : remote).push(r);
  if (local.length) await ingestRaw(raw, { mailFrom: from, rcptTo: local }, { trustedLocal: true });
  if (remote.length) {
    await getDb().transaction(async (tx) => {
      const sent = await folderByKind(tx, mailboxId, "sent");
      const { key } = await blobStore().put(raw);
      const [row] = await tx.insert(schema.messages).values({
        mailboxId, folderId: sent.id, direction: "outbound", subject: meta.subject ?? "", fromAddress: from, toList: remote.map((address) => ({ address })),
        rawBlobKey: key, sizeBytes: raw.length, isRead: true, sentAt: new Date(), snippet: meta.snippet ?? "(automatic message)",
      }).returning({ id: schema.messages.id });
      const rows = await tx.insert(schema.deliveries).values(remote.map((recipient) => ({ messageId: row!.id, recipient }))).returning({ id: schema.deliveries.id });
      await enqueue("mail.deliver", { messageId: row!.id, deliveryIds: rows.map((r) => r.id) }, { tx, maxAttempts: 12 });
    });
  }
}
