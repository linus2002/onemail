/** How the MX (services/smtp-inbound) answers DATA, from what happened to each recipient (ingest.ts). */
import type { RecipientResult } from "./ingest";

/**
 * The answer to DATA, once the message was handled for every recipient. SMTP gives one answer for the whole message:
 *  - nothing to deliver to (a group with only outside members: relayed) → accepted;
 *  - every recipient refused by policy → refused (550), so the sender's server bounces;
 *  - every address gone since RCPT TO → refused (550);
 *  - nobody got it: refused by policy for some → 550; a directly addressed mailbox full → "try again later" (452:
 *    nobody has it, so the resend is clean, and if the mailbox stays full the sender's own bounce is right for all);
 *  - someone got it: accepted. A directly addressed recipient whose mailbox was full is told to a verified sender
 *    with a delivery report (job mail.inbound_dsn), else logged; group members' outcomes are logged (the group
 *    itself was delivered, and bouncing to an unverified sender is backscatter).
 */
export function dataAnswer(results: RecipientResult[]): { code: 250 | 452 | 550 | 552; message?: string; fullDirect: RecipientResult[] } {
  const got = (r: RecipientResult) => ["delivered", "duplicate", "spam", "quarantined"].includes(r.status);
  const fullDirect = results.filter((r) => r.status === "over_quota" && !r.viaGroup);
  if (!results.length) return { code: 250, fullDirect };
  const rejected = results.filter((r) => r.status === "rejected");
  const policyCode = (r: RecipientResult | undefined): 550 | 552 => ((r?.reason ?? "").startsWith("552") ? 552 : 550);
  const policyText = (r: RecipientResult | undefined) => (r?.reason ?? "550 5.7.1 Message rejected by recipient policy").replace(/^\d{3}\s+/, "");
  if (rejected.length === results.length) return { code: policyCode(rejected[0]), message: policyText(rejected[0]), fullDirect };
  if (results.every((r) => r.status === "unknown")) return { code: 550, message: "5.1.1 Recipient address rejected: user unknown", fullDirect };
  if (!results.some(got)) {
    if (rejected.length) return { code: 550, message: policyText(rejected[0]), fullDirect };
    if (fullDirect.length) return { code: 452, message: "4.2.2 Mailbox full, try again later", fullDirect };
  }
  return { code: 250, fullDirect };
}
