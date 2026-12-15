/**
 * Conversation threading engine (pure helpers). Primary signal: RFC 5322
 * Message-ID / In-Reply-To / References. Subject-based grouping is an opt-in
 * preference (off by default, matching the reference product's documented default).
 */

const PREFIX_RE = /^\s*((re|fw|fwd|aw|wg|sv|vs|antw|rif|r|tr|odp)\s*(\[\d+\])?\s*:\s*)+/i;

export function normalizeSubject(subject: string | null | undefined): string {
  let s = (subject ?? "").trim();
  let prev: string;
  do {
    prev = s;
    s = s.replace(PREFIX_RE, "").trim();
  } while (s !== prev);
  return s.replace(/\s+/g, " ").toLowerCase();
}

export function normalizeMessageId(id: string | null | undefined): string | null {
  if (!id) return null;
  const t = id.trim();
  if (!t) return null;
  return t.startsWith("<") ? t : `<${t}>`;
}

/** All ids a new message may thread onto, nearest parent first. */
export function threadCandidateIds(inReplyTo: string | null | undefined, references: string[] | null | undefined): string[] {
  const ids: string[] = [];
  const add = (v: string | null) => {
    if (v && !ids.includes(v)) ids.push(v);
  };
  add(normalizeMessageId(inReplyTo));
  for (const r of [...(references ?? [])].reverse()) add(normalizeMessageId(r));
  return ids;
}

export function parseReferencesHeader(value: string | string[] | undefined | null): string[] {
  if (!value) return [];
  const raw = Array.isArray(value) ? value.join(" ") : value;
  const ids = raw.match(/<[^<>\s]{1,998}>/g) ?? [];
  // A huge References list (each id is a query parameter when threading, and stored on the message) is cut down
  // the way RFC 5322 suggests: the thread's first message plus the most recent ones.
  return ids.length > MAX_REFERENCES ? [ids[0]!, ...ids.slice(-(MAX_REFERENCES - 1))] : ids;
}

/** References kept per message. */
export const MAX_REFERENCES = 100;
