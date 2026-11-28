/**
 * Spam detection engine. Combines sender lists, email authentication results
 * (SPF/DKIM/DMARC via mailauth) and content heuristics into a score, then
 * applies the organization's spam control settings (sensitivity, actions for
 * authentication failures and very high scores, organization allow list).
 * The Classifier interface allows plugging in rspamd/SpamAssassin later without
 * changing the ingest pipeline.
 */

export interface SpamInput {
  from: string;
  subject: string;
  text: string;
  html: string | null;
  headers: Map<string, string>;
  auth: { spf?: string; dkim?: string; dmarc?: string };
  recipientCount: number;
  lists: { allow: string[]; block: string[]; trusted: string[]; reject: string[] };
  /** Organization spam control settings (defaults: threshold 5, score-only authentication checks). */
  policy?: Partial<SpamPolicy>;
  /** Sender is on the organization's allow list: skip spam filtering. */
  orgAllowed?: boolean;
}

export type SpamAction = "deliver" | "spam" | "quarantine" | "reject";
export type AuthFailAction = "score" | "spam" | "quarantine" | "reject";
export interface SpamPolicy {
  threshold: number;
  highScore: number;
  highScoreAction: "spam" | "quarantine" | "reject";
  spfFail: AuthFailAction;
  dkimFail: AuthFailAction;
  dmarcFail: AuthFailAction;
}

export type SpamVerdict = {
  action: SpamAction;
  score: number;
  reasons: string[];
  skipped?: "trusted" | "allowlisted";
};

export interface Classifier {
  classify(input: SpamInput): Promise<SpamVerdict> | SpamVerdict;
}

export const SPAM_THRESHOLD = 5;
const DEFAULT_POLICY: SpamPolicy = { threshold: SPAM_THRESHOLD, highScore: 15, highScoreAction: "spam", spfFail: "score", dkimFail: "score", dmarcFail: "score" };
const SEVERITY: Record<SpamAction, number> = { deliver: 0, spam: 1, quarantine: 2, reject: 3 };
const worst = (a: SpamAction, b: SpamAction) => (SEVERITY[b] > SEVERITY[a] ? b : a);

function listHit(list: string[], from: string): boolean {
  const addr = from.toLowerCase();
  const domain = addr.slice(addr.lastIndexOf("@"));
  return list.some((entry) => {
    const e = entry.toLowerCase();
    return e === addr || e === domain || (e.startsWith("@") && addr.endsWith(e)) || (e.startsWith("@.") && domain.endsWith(e.slice(2)));
  });
}

export class HeuristicClassifier implements Classifier {
  classify(input: SpamInput): SpamVerdict {
    const p = { ...DEFAULT_POLICY, ...input.policy };
    if (listHit(input.lists.reject, input.from)) return { action: "reject", score: 100, reasons: ["sender on rejected list"] };
    if (input.orgAllowed) return { action: "deliver", score: 0, reasons: [], skipped: "allowlisted" };

    // Authentication failures the organization acts on directly. These win over
    // personal allow / trusted lists, because a failed check means the From
    // address may be forged.
    let enforced: SpamAction = "deliver";
    const enforcedReasons: string[] = [];
    const enforce = (failed: boolean, action: AuthFailAction, what: string) => {
      if (!failed || action === "score") return;
      enforced = worst(enforced, action);
      enforcedReasons.push(`${what} fail (organization policy: ${action})`);
    };
    enforce(input.auth.spf === "fail", p.spfFail, "SPF");
    enforce(input.auth.dkim === "fail", p.dkimFail, "DKIM");
    enforce(input.auth.dmarc === "fail", p.dmarcFail, "DMARC");
    if (enforced !== "deliver") return { action: enforced, score: 100, reasons: enforcedReasons };

    if (listHit(input.lists.trusted, input.from)) return { action: "deliver", score: 0, reasons: [], skipped: "trusted" };
    if (listHit(input.lists.block, input.from)) return { action: "spam", score: 100, reasons: ["sender on blocklist"] };

    const reasons: string[] = [];
    let score = 0;
    const add = (n: number, why: string) => {
      score += n;
      reasons.push(`${why} (+${n})`);
    };

    if (input.auth.spf === "fail") add(3, "SPF fail");
    else if (input.auth.spf === "softfail") add(1.5, "SPF softfail");
    if (input.auth.dkim === "fail") add(2, "DKIM fail");
    if (input.auth.dmarc === "fail") add(4, "DMARC fail");
    if (!input.headers.has("message-id")) add(1, "missing Message-ID");
    if (!input.headers.has("date")) add(1, "missing Date");

    const subj = input.subject.trim();
    if (subj.length >= 8 && subj === subj.toUpperCase() && /[A-Z]/.test(subj)) add(1.5, "all-caps subject");
    if (/(viagra|casino|lottery|wire transfer|bitcoin investment|you have won|claim your prize)/i.test(`${subj} ${input.text}`)) add(3, "spam phrases");
    if (/!{3,}/.test(subj)) add(1, "excessive punctuation");
    if (input.html && !input.text.trim()) add(1, "HTML-only body");
    if (input.recipientCount > 50) add(1, "many recipients");
    const linkCount = (input.html?.match(/<a\s/gi) ?? []).length;
    if (linkCount > 30) add(1, "many links");

    // Allowlisted senders keep their score for diagnostics but are always delivered.
    if (listHit(input.lists.allow, input.from)) return { action: "deliver", score, reasons, skipped: "allowlisted" };
    const action: SpamAction = score >= p.highScore ? p.highScoreAction : score >= p.threshold ? "spam" : "deliver";
    return { action, score, reasons };
  }
}
