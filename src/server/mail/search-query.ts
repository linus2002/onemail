/**
 * Search query language parser (pure). Supports free text plus operators:
 *   from: to: cc: bcc: subject: attachment:<words inside text attachments> in:<folder> tag:<name> is:unread|read|flagged|answered|archived
 *   flag:info|important|followup  has:attachment  filename:<text>  priority:high|normal|low
 *   before:YYYY-MM-DD after:YYYY-MM-DD  larger:<n>[k|m]  smaller:<n>[k|m]
 * Quoted values ("quarterly report") and negation (-from:x, -word) are supported.
 * The advanced-search form produces the same string, so there is one search path.
 */

export type SearchTerm =
  | { kind: "text"; value: string; negate: boolean }
  | { kind: "field"; field: "from" | "to" | "cc" | "bcc" | "subject" | "filename" | "attachment"; value: string; negate: boolean }
  | { kind: "in"; folder: string }
  | { kind: "tag"; tag: string; negate: boolean }
  | { kind: "is"; state: "unread" | "read" | "flagged" | "answered" | "archived"; negate: boolean }
  | { kind: "flag"; flag: "info" | "important" | "followup" }
  | { kind: "has_attachment"; negate: boolean }
  | { kind: "priority"; priority: "high" | "normal" | "low" }
  | { kind: "date"; op: "before" | "after"; date: Date }
  | { kind: "size"; op: "larger" | "smaller"; bytes: number };

/** Most terms a mailbox search may have (mailbox-service listMessages refuses more). */
export const MAX_SEARCH_TERMS = 10;

/**
 * The query without the given operators (e.g. "tag", "label"), for searches where those refer to someone else's
 * private state (a folder shared with you: the owner's tags aren't shown, so they can't be searched either).
 */
export function withoutOperators(q: string, keys: string[]): string {
  const re = new RegExp(`^-?(?:${keys.join("|")}):`, "i");
  return tokenize(q.trim()).filter((t) => !re.test(t)).join(" ");
}

export interface ParsedQuery {
  terms: SearchTerm[];
  errors: string[];
}

function tokenize(q: string): string[] {
  const tokens: string[] = [];
  const re = /(-?[a-z]+:"[^"]*"|-?"[^"]*"|\S+)/gi;
  for (const m of q.matchAll(re)) tokens.push(m[0]);
  return tokens;
}

const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? s.slice(1, -1) : s);

function parseSize(v: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(v);
  if (!m) return null;
  const mult = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase() as "" | "k" | "m" | "g"];
  return Math.round(Number(m[1]) * mult);
}

export function parseSearchQuery(q: string): ParsedQuery {
  const terms: SearchTerm[] = [];
  const errors: string[] = [];
  for (const raw of tokenize(q.trim())) {
    const negate = raw.startsWith("-") && raw.length > 1;
    const tok = negate ? raw.slice(1) : raw;
    const m = /^([a-z]+):(.*)$/i.exec(tok);
    if (!m || m[2] === "") {
      const value = unquote(tok).trim();
      if (value) terms.push({ kind: "text", value, negate });
      continue;
    }
    const key = m[1]!.toLowerCase();
    const value = unquote(m[2]!).trim();
    switch (key) {
      case "from": case "to": case "cc": case "bcc": case "subject": case "filename": case "attachment":
        terms.push({ kind: "field", field: key, value, negate });
        break;
      case "in": terms.push({ kind: "in", folder: value.toLowerCase() }); break;
      case "tag": case "label": terms.push({ kind: "tag", tag: value, negate }); break;
      case "is": {
        const s = value.toLowerCase();
        if (s === "unread" || s === "read" || s === "flagged" || s === "answered" || s === "archived") terms.push({ kind: "is", state: s, negate });
        else errors.push(`Unknown is: value "${value}"`);
        break;
      }
      case "flag": {
        const f = value.toLowerCase().replace("-", "");
        if (f === "info" || f === "important" || f === "followup") terms.push({ kind: "flag", flag: f });
        else errors.push(`Unknown flag "${value}"`);
        break;
      }
      case "has":
        if (/^attachments?$/i.test(value)) terms.push({ kind: "has_attachment", negate });
        else errors.push(`Unknown has: value "${value}"`);
        break;
      case "priority": {
        const p = value.toLowerCase();
        if (p === "high" || p === "normal" || p === "low") terms.push({ kind: "priority", priority: p });
        else errors.push(`Unknown priority "${value}"`);
        break;
      }
      case "before": case "after": {
        const d = new Date(`${value}T00:00:00Z`);
        if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(d.getTime())) terms.push({ kind: "date", op: key, date: d });
        else errors.push(`Invalid date "${value}" (use YYYY-MM-DD)`);
        break;
      }
      case "larger": case "smaller": {
        const bytes = parseSize(value);
        if (bytes !== null) terms.push({ kind: "size", op: key, bytes });
        else errors.push(`Invalid size "${value}"`);
        break;
      }
      default:
        terms.push({ kind: "text", value: unquote(tok), negate });
    }
  }
  return { terms, errors };
}

/** What a search matched, for highlighting results. Negated terms are left out (they matched nothing). */
export interface SearchHighlight {
  /** Whole words, as the full-text index matches them (the 'simple' configuration: no stemming). */
  words: string[];
  /** Substrings of the subject (free text and subject: also match the subject by substring). */
  phrases: string[];
  /** Substrings of the sender's name or address (from:). */
  from: string[];
  /** Substrings of attachment names (filename:). */
  filename: string[];
}

const MAX_HIGHLIGHT_TERMS = 20;
const MAX_HIGHLIGHT_LENGTH = 100;

export function highlightTerms(terms: SearchTerm[]): SearchHighlight {
  const words = new Set<string>(), phrases = new Set<string>(), from = new Set<string>(), filename = new Set<string>();
  const add = (set: Set<string>, v: string) => {
    const s = v.trim().slice(0, MAX_HIGHLIGHT_LENGTH);
    if (s && set.size < MAX_HIGHLIGHT_TERMS) set.add(s.toLowerCase());
  };
  for (const t of terms) {
    if (t.kind === "text" && !t.negate) {
      add(phrases, t.value);
      for (const w of t.value.split(/[^\p{L}\p{N}]+/u)) add(words, w);
    } else if (t.kind === "field" && !t.negate) {
      if (t.field === "subject") add(phrases, t.value);
      else if (t.field === "from") add(from, t.value);
      else if (t.field === "filename") add(filename, t.value);
    }
  }
  return { words: [...words], phrases: [...phrases], from: [...from], filename: [...filename] };
}
