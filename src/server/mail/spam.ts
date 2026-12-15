/**
 * Spam detection engine. Combines sender lists, email authentication results
 * (SPF/DKIM/DMARC via mailauth) and content heuristics into a score, then
 * applies the organization's spam control settings (sensitivity, actions for
 * authentication failures and very high scores, organization allow list).
 * The Classifier interface allows plugging in rspamd/SpamAssassin later without
 * changing the ingest pipeline.
 */

import { arcVouch, type ArcInfo } from "./arc";

export interface SpamInput {
  from: string;
  subject: string;
  text: string;
  html: string | null;
  headers: Map<string, string>;
  /**
   * `dmarcPolicy` is the policy the From domain publishes for mail that fails
   * DMARC, after sp=/np= and t=y are applied (mailauth `dmarc.policy`);
   * `dmarcDomain` is where that record was found.
   */
  auth: { spf?: string; dkim?: string; dmarc?: string; dmarcPolicy?: string; dmarcDomain?: string; arc?: ArcInfo };
  recipientCount: number;
  lists: { allow: string[]; block: string[]; trusted: string[]; reject: string[] };
  /** Organization spam control settings (defaults: threshold 5, score-only authentication checks). */
  policy?: Partial<SpamPolicy>;
  /**
   * The sender's address or domain is on the organization's allow list: no spam scoring. Failed authentication is
   * still enforced (the From may be forged: anyone can write From: ceo@partner.com).
   */
  orgAllowed?: boolean;
  /** The connecting server's IP is on the organization's allow list: trusted outright, authentication failures too. */
  orgAllowedByIp?: boolean;
  /** What the organization's learned filter (spam-learning.ts) adds to the score, when it has learned enough. */
  learned?: { points: number; reason?: string };
}

export type SpamAction = "deliver" | "spam" | "quarantine" | "reject";
export type AuthFailAction = "score" | "spam" | "quarantine" | "reject";
/** "policy": do what the sender's domain asks in its DMARC record (p=reject → reject, p=quarantine → Spam, p=none → score). */
export type DmarcFailAction = AuthFailAction | "policy";
export interface SpamPolicy {
  threshold: number;
  highScore: number;
  highScoreAction: "spam" | "quarantine" | "reject";
  spfFail: AuthFailAction;
  dkimFail: AuthFailAction;
  dmarcFail: DmarcFailAction;
  /** Forwarders whose ARC seal is trusted to vouch for the original authentication (see arc.ts). */
  trustedArcSealers: string[];
}

export type SpamVerdict = {
  action: SpamAction;
  score: number;
  reasons: string[];
  skipped?: "trusted" | "allowlisted";
  /** SMTP reply for a rejection, when something more specific than "rejected as spam" applies. */
  smtpReason?: string;
  /** Trusted ARC sealer whose chain overrode SPF/DKIM/DMARC failures. */
  arcOverride?: string;
};

/** What following the sender's published DMARC policy means here. RFC 7489 6.3: quarantine = treat as suspicious (Spam folder). */
const DMARC_POLICY_ACTION: Record<string, AuthFailAction> = { reject: "reject", quarantine: "spam", none: "score" };

export interface Classifier {
  classify(input: SpamInput): Promise<SpamVerdict> | SpamVerdict;
}

export const SPAM_THRESHOLD = 5;
const DEFAULT_POLICY: SpamPolicy = { threshold: SPAM_THRESHOLD, highScore: 15, highScoreAction: "spam", spfFail: "score", dkimFail: "score", dmarcFail: "policy", trustedArcSealers: [] };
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
    if (input.orgAllowedByIp) return { action: "deliver", score: 0, reasons: [], skipped: "allowlisted" };

    // Authentication failures the organization acts on directly. These win over
    // personal allow / trusted lists, because a failed check means the From
    // address may be forged.
    // A trusted forwarder vouching (ARC) that the original passed DMARC: the failures here come from
    // the forwarding, not from forgery, so none of them count.
    const arcOverride = input.auth.dmarc === "fail" ? arcVouch(input.auth.arc, input.from.slice(input.from.lastIndexOf("@") + 1), p.trustedArcSealers) ?? undefined : undefined;
    const failed = (k: "spf" | "dkim" | "dmarc") => !arcOverride && input.auth[k] === "fail";
    const withArc = (v: SpamVerdict): SpamVerdict => (arcOverride
      ? { ...v, arcOverride, reasons: [...v.reasons, `authentication failures ignored: trusted forwarder ${arcOverride} (ARC) saw DMARC pass`] }
      : v);

    let enforced: SpamAction = "deliver";
    let smtpReason: string | undefined;
    const enforcedReasons: string[] = [];
    const enforce = (failed: boolean, action: AuthFailAction, reason: string) => {
      if (!failed || action === "score") return;
      enforced = worst(enforced, action);
      enforcedReasons.push(reason);
    };
    enforce(failed("spf"), p.spfFail, `SPF fail (organization policy: ${p.spfFail})`);
    enforce(failed("dkim"), p.dkimFail, `DKIM fail (organization policy: ${p.dkimFail})`);
    if (p.dmarcFail === "policy") {
      // The sender's own instruction; an unknown policy (no record, temperror) only adds to the score.
      const published = input.auth.dmarcPolicy?.toLowerCase();
      const action = published && Object.hasOwn(DMARC_POLICY_ACTION, published) ? DMARC_POLICY_ACTION[published] : undefined;
      // Shown in an SMTP reply: keep it to domain characters.
      const domain = (input.auth.dmarcDomain ?? input.from.slice(input.from.lastIndexOf("@") + 1)).toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 253) || "the sender's domain";
      if (failed("dmarc") && action && action !== "score") {
        enforce(true, action, `DMARC fail (${domain} publishes p=${published})`);
        if (action === "reject") smtpReason = `550 5.7.1 Unauthenticated email from ${domain} is not accepted due to the domain's DMARC policy`;
      }
    } else {
      enforce(failed("dmarc"), p.dmarcFail, `DMARC fail (organization policy: ${p.dmarcFail})`);
    }
    if (enforced !== "deliver") return { action: enforced, score: 100, reasons: enforcedReasons, ...(enforced === "reject" && smtpReason ? { smtpReason } : {}) };
    if (input.orgAllowed) return withArc({ action: "deliver", score: 0, reasons: [], skipped: "allowlisted" });

    if (listHit(input.lists.trusted, input.from)) return withArc({ action: "deliver", score: 0, reasons: [], skipped: "trusted" });
    if (listHit(input.lists.block, input.from)) return withArc({ action: "spam", score: 100, reasons: ["sender on blocklist"] });

    const reasons: string[] = [];
    let score = 0;
    const add = (n: number, why: string) => {
      score += n;
      reasons.push(`${why} (+${n})`);
    };

    if (failed("spf")) add(3, "SPF fail");
    else if (!arcOverride && input.auth.spf === "softfail") add(1.5, "SPF softfail");
    if (failed("dkim")) add(2, "DKIM fail");
    if (failed("dmarc")) add(4, "DMARC fail");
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
    if (input.learned?.points) {
      score += input.learned.points;
      reasons.push(`${input.learned.reason ?? "learned filter"} (${input.learned.points > 0 ? "+" : ""}${input.learned.points})`);
    }

    // Allowlisted senders keep their score for diagnostics but are always delivered.
    if (listHit(input.lists.allow, input.from)) return withArc({ action: "deliver", score, reasons, skipped: "allowlisted" });
    const action: SpamAction = score >= p.highScore ? p.highScoreAction : score >= p.threshold ? "spam" : "deliver";
    return withArc({ action, score, reasons });
  }
}
