/**
 * A spam filter that learns from people's choices. "Mark as spam" and "Not spam" teach a statistical
 * (naive Bayes) model for the whole organization: which words, sender domains and link hosts appear in
 * spam and which in wanted mail. Once it has seen at least MIN_EACH of both, every new message gets a
 * probability that adds to (or takes from) its spam score (spam.ts).
 *
 * Each message is learned once; marking it the other way unlearns it first. Only token counts are stored
 * (never the text), per organization. Admins see the numbers and can start over (Spam control).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { enqueue } from "../platform/jobs";

export const MIN_EACH = 20;
const MAX_TOKENS = 400;
export const TRAIN_QUEUE = "spam.train";

/** The features of a message: words of subject and body, the sender's domain, the hosts of its links. */
export function tokenize(m: { subject: string; text: string; html?: string | null; from?: string | null }): string[] {
  const out = new Set<string>();
  const words = (s: string, prefix = "") => {
    for (const w of s.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}$€£'-]+/u)) {
      const t = w.replace(/^['-]+|['-]+$/g, "");
      if (t.length < 3 || t.length > 24 || /^\d+$/.test(t)) continue;
      out.add(prefix + t);
      if (out.size >= MAX_TOKENS) return;
    }
  };
  if (m.from && m.from.includes("@")) out.add(`from:${m.from.toLowerCase().slice(m.from.lastIndexOf("@") + 1)}`);
  for (const host of (`${m.text} ${m.html ?? ""}`.match(/https?:\/\/([a-z0-9.-]+)/gi) ?? []).slice(0, 30)) out.add(`url:${host.replace(/^https?:\/\//i, "").toLowerCase()}`);
  words(m.subject, "subject:");
  words(m.text);
  return [...out].slice(0, MAX_TOKENS);
}

/** Learns (or, with sign -1, unlearns) one message's tokens. */
async function adjust(orgId: string, tokens: string[], label: "spam" | "ham", sign: 1 | -1, tx: ReturnType<typeof getDb>) {
  if (tokens.length) {
    const spam = label === "spam" ? sign : 0, ham = label === "ham" ? sign : 0;
    await tx.execute(sql`
      insert into spam_tokens (org_id, token, spam, ham)
      select ${orgId}, t, ${Math.max(0, spam)}, ${Math.max(0, ham)} from jsonb_array_elements_text(${JSON.stringify(tokens)}::jsonb) as t
      on conflict (org_id, token) do update set spam = greatest(0, spam_tokens.spam + ${spam}), ham = greatest(0, spam_tokens.ham + ${ham})`);
  }
  await tx.execute(sql`
    insert into spam_corpus (org_id, spam_messages, ham_messages) values (${orgId}, ${label === "spam" ? Math.max(0, sign) : 0}, ${label === "ham" ? Math.max(0, sign) : 0})
    on conflict (org_id) do update set spam_messages = greatest(0, spam_corpus.spam_messages + ${label === "spam" ? sign : 0}),
      ham_messages = greatest(0, spam_corpus.ham_messages + ${label === "ham" ? sign : 0}), updated_at = now()`);
}

/** Teaches the model with messages someone marked (a job, so marking stays quick). */
export async function queueTraining(mailboxId: string, messageIds: string[], label: "spam" | "ham", tx?: DBOrTx) {
  if (messageIds.length) await enqueue(TRAIN_QUEUE, { mailboxId, messageIds: messageIds.slice(0, 500), label }, { tx });
}

export async function trainJob(p: Record<string, unknown>) {
  const db = getDb();
  const label = p.label === "spam" ? "spam" : "ham";
  const mailboxId = String(p.mailboxId ?? "");
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  if (!mailbox) return;
  const ids = (Array.isArray(p.messageIds) ? p.messageIds : []).map(String);
  if (!ids.length) return;
  const m = schema.messages;
  const rows = await db.select({ id: m.id, subject: m.subject, text: m.textBody, html: m.htmlBody, from: m.fromAddress, direction: m.direction })
    .from(m).where(and(eq(m.mailboxId, mailboxId), inArray(m.id, ids)));
  for (const r of rows) {
    if (r.direction !== "inbound") continue; // only mail received from others says anything about spam
    const tokens = tokenize({ subject: r.subject, text: r.text ?? "", html: r.html, from: r.from });
    await db.transaction(async (tx) => {
      // "for update" locks nothing while the message has no spam_trained row yet, so two quick jobs (spam, then
      // not spam) could both count it. A transaction-level advisory lock on the message id serializes them.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`spam-train:${r.id}`}, 0))`);
      const [prev] = await tx.select().from(schema.spamTrained).where(eq(schema.spamTrained.messageId, r.id)).for("update");
      if (prev?.label === label) return;
      if (prev) await adjust(mailbox.orgId, tokens, prev.label as "spam" | "ham", -1, tx as unknown as ReturnType<typeof getDb>);
      await adjust(mailbox.orgId, tokens, label, 1, tx as unknown as ReturnType<typeof getDb>);
      await tx.insert(schema.spamTrained).values({ messageId: r.id, orgId: mailbox.orgId, label })
        .onConflictDoUpdate({ target: schema.spamTrained.messageId, set: { label, trainedAt: new Date() } });
    });
  }
}

/**
 * The probability (0–1) that a message is spam, or null while the model hasn't seen enough of both kinds.
 * Robinson's per-token estimate, combined with Fisher's method over the most telling tokens.
 */
export async function spamProbability(orgId: string, tokens: string[]): Promise<number | null> {
  const db = getDb();
  const corpus = await db.query.spamCorpus.findFirst({ where: eq(schema.spamCorpus.orgId, orgId) });
  if (!corpus || corpus.spamMessages < MIN_EACH || corpus.hamMessages < MIN_EACH || !tokens.length) return null;
  const rows = await db.select({ token: schema.spamTokens.token, spam: schema.spamTokens.spam, ham: schema.spamTokens.ham })
    .from(schema.spamTokens).where(and(eq(schema.spamTokens.orgId, orgId), inArray(schema.spamTokens.token, tokens)));
  const ps: number[] = [];
  for (const r of rows) {
    const n = r.spam + r.ham;
    if (!n) continue;
    const sf = r.spam / corpus.spamMessages, hf = r.ham / corpus.hamMessages;
    const p = sf / (sf + hf || 1);
    // Robinson: pull rare tokens towards 0.5 (strength 1).
    ps.push((0.5 + n * p) / (1 + n));
  }
  const telling = ps.map((p) => Math.min(0.99, Math.max(0.01, p))).sort((a, b) => Math.abs(b - 0.5) - Math.abs(a - 0.5)).slice(0, 30).filter((p) => Math.abs(p - 0.5) > 0.1);
  if (!telling.length) return 0.5;
  // Fisher's method as in SpamBayes: chi2q is the chi-square survival function. Tokens close to 1 make
  // notSpam small (so spam-ness high); tokens close to 0 do the opposite.
  const chi2q = (x2: number, v: number) => {
    const m = x2 / 2;
    let term = Math.exp(-m), sum = term;
    for (let i = 1; i < v / 2; i++) { term *= m / i; sum += term; }
    return Math.min(1, sum);
  };
  const ln = (arr: number[]) => arr.reduce((s, x) => s + Math.log(x), 0);
  const notSpam = chi2q(-2 * ln(telling.map((p) => 1 - p)), 2 * telling.length);
  const notHam = chi2q(-2 * ln(telling), 2 * telling.length);
  return (1 - notSpam + notHam) / 2;
}

/** What a probability adds to the spam score (the threshold is 5 by default). */
export function scoreFor(p: number | null): { points: number; reason?: string } {
  if (p === null) return { points: 0 };
  const pct = `${Math.round(p * 100)}%`;
  if (p >= 0.99) return { points: 4.5, reason: `learned filter: ${pct} spam` };
  if (p >= 0.9) return { points: 2.5, reason: `learned filter: ${pct} spam` };
  if (p >= 0.75) return { points: 1, reason: `learned filter: ${pct} spam` };
  if (p <= 0.01) return { points: -3, reason: `learned filter: ${pct} spam` };
  if (p <= 0.1) return { points: -1.5, reason: `learned filter: ${pct} spam` };
  return { points: 0 };
}

export async function learningStats(orgId: string) {
  const corpus = await getDb().query.spamCorpus.findFirst({ where: eq(schema.spamCorpus.orgId, orgId) });
  const spam = corpus?.spamMessages ?? 0, ham = corpus?.hamMessages ?? 0;
  return { spam, ham, active: spam >= MIN_EACH && ham >= MIN_EACH, needed: MIN_EACH };
}

export async function resetLearning(orgId: string) {
  await getDb().transaction(async (tx) => {
    await tx.delete(schema.spamTokens).where(eq(schema.spamTokens.orgId, orgId));
    await tx.delete(schema.spamCorpus).where(eq(schema.spamCorpus.orgId, orgId));
    await tx.delete(schema.spamTrained).where(eq(schema.spamTrained.orgId, orgId));
  });
}
