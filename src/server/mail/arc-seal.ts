/**
 * ARC sealing (RFC 8617) for mail Relaymail passes on: account forwarding and group mail to outside members.
 * The receiving server sees our IP, not the original sender's, so SPF (and possibly DKIM) fails for the
 * original From. An ARC set, signed with the forwarding domain's DKIM key, records what we saw when the mail
 * arrived (SPF, DKIM, DMARC and the earlier ARC chain), so receivers that trust us (Gmail, Outlook…) accept it.
 * Only with a domain whose DKIM key is published; otherwise the mail goes as before.
 */
import { sealMessage } from "mailauth";
import { env } from "../env";

export type Verdict = { spf?: string; dkim?: string; dmarc?: string; arc?: string };
export type Signer = { domainName: string; keySelector: string; privateKey: string } | undefined;

/** The ARC-Authentication-Results text from the verdict recorded when the mail arrived. */
export function authResultsFor(v: Verdict, mailFrom: string | null, headerFrom: string | null): string {
  const dom = (a: string | null) => (a && a.includes("@") ? a.slice(a.lastIndexOf("@") + 1).toLowerCase() : null);
  const parts = [env().SMTP_HOSTNAME];
  if (v.spf) parts.push(`spf=${v.spf}${dom(mailFrom) ? ` smtp.mailfrom=${dom(mailFrom)}` : ""}`);
  if (v.dkim) parts.push(`dkim=${v.dkim}${dom(headerFrom) ? ` header.d=${dom(headerFrom)}` : ""}`);
  if (v.dmarc) parts.push(`dmarc=${v.dmarc}${dom(headerFrom) ? ` header.from=${dom(headerFrom)}` : ""}`);
  if (v.arc) parts.push(`arc=${v.arc}`);
  return parts.join(";\r\n\t");
}

/** The message with an ARC set on top, or unchanged when there is no key or it can't be sealed. */
export async function sealForwarded(raw: Buffer, signer: Signer, v: Verdict, mailFrom: string | null, headerFrom: string | null): Promise<Buffer> {
  if (!signer) return raw;
  try {
    const cv = v.arc === "pass" ? "pass" : v.arc === "fail" ? "fail" : "none";
    const headers = await sealMessage(raw, { signingDomain: signer.domainName, selector: signer.keySelector, privateKey: signer.privateKey, authResults: authResultsFor(v, mailFrom, headerFrom), cv });
    return headers?.length ? Buffer.concat([Buffer.isBuffer(headers) ? headers : Buffer.from(headers), raw]) : raw;
  } catch (e) {
    console.warn("[arc] couldn't seal a forwarded message", e);
    return raw;
  }
}
