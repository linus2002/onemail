/**
 * The marker on a group's copy relayed to its outside members (delivery.ts groupRelayRaw), so the copy coming back
 * (an outside member forwarding to the group, or a list that contains it) isn't relayed again, round and round.
 * It is bound to the group and the message's Message-ID with the server's key: a bare header anyone can add would
 * let an outside sender stop a group from relaying their message to its outside members.
 */
import { timingSafeEqual } from "node:crypto";
import { keyedHash } from "../security/crypto";

export const RELAY_HEADER = "X-Relaymail-Relayed";

export function relayTag(groupAddress: string, messageId: string | null): string {
  return keyedHash("group-relay", `${groupAddress.trim().toLowerCase()}|${(messageId ?? "").trim().toLowerCase()}`).slice(0, 32);
}

/** The header line for a relayed copy. */
export function relayHeader(groupAddress: string, messageId: string | null): string {
  return `${RELAY_HEADER}: ${groupAddress.replace(/[\r\n<>,;]/g, "")}; t=${relayTag(groupAddress, messageId)}`;
}

/** Whether these headers carry this group's genuine marker for this message. */
export function relayedBy(headerLines: readonly { key: string; line: string }[], groupAddress: string, messageId: string | null): boolean {
  const want = Buffer.from(relayTag(groupAddress, messageId));
  const group = groupAddress.trim().toLowerCase();
  return headerLines.some((h) => {
    if (h.key.toLowerCase() !== RELAY_HEADER.toLowerCase()) return false;
    const m = /^[^:]*:\s*([^;\s]+)\s*;\s*t=([0-9a-f]{32})\s*$/i.exec(h.line.replace(/\r?\n[ \t]+/g, " "));
    if (!m || m[1]!.toLowerCase() !== group) return false;
    const got = Buffer.from(m[2]!.toLowerCase());
    return got.length === want.length && timingSafeEqual(got, want);
  });
}
