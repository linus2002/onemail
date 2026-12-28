/**
 * The "Important" smart view: unread mail ranked by signals that need no AI, so it works on every server.
 *
 *   +3  the sender is someone this mailbox writes to often (2 or more sent messages to them in the last 180 days)
 *   +3  the sender is one of the person's favourite contacts
 *   +2  a reply in a conversation this mailbox has written in
 *   +2  sent to the mailbox directly (in To, not only Cc or Bcc)
 *   +1  the sender is a colleague (an address on one of the organization's domains)
 *   +1  sent with high priority
 *
 * A message shows with a score of IMPORTANT_MIN or more. Never: bulk mail and automatic messages (smart views'
 * Newsletters and Notifications, messages.category), no-reply senders, mail from the mailbox's own addresses, sent
 * mail. The list is ranked by score, then newest first. AI can refine the order when the person asks
 * (ai.ts refineImportant); nothing is sent to it otherwise.
 */
import { and, eq, gte, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";

export const IMPORTANT_MIN = 3;
/** The view is one ranked page (ranking by score doesn't page by date): the best this many. */
export const IMPORTANT_LIMIT = 200;
const FREQUENT_DAYS = 180;

/** `col in (…)` for a list of lowercase strings (false for an empty list). */
const inList = (col: SQL, values: string[]): SQL => (values.length ? sql`${col} in (${sql.join(values.map((v) => sql`${v}`), sql`, `)})` : sql`false`);

/** What the score needs to know about the mailbox and the person viewing it. */
export async function importantSignals(mailboxId: string, viewerUserId?: string) {
  const db = getDb();
  const box = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { address: true, orgId: true } });
  const aliases = await db.select({ address: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailboxId));
  const own = [box?.address, ...aliases.map((a) => a.address)].filter((a): a is string => Boolean(a)).map((a) => a.toLowerCase());
  const domains = box ? (await db.select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.orgId, box.orgId))).map((d) => d.name.toLowerCase()) : [];
  const since = new Date(Date.now() - FREQUENT_DAYS * 86400_000);
  const frequent = (await db.execute<{ addr: string }>(sql`
    select lower(e->>'address') as addr from messages o, jsonb_array_elements(o.to_list || o.cc_list) e
    where o.mailbox_id = ${mailboxId} and o.direction = 'outbound' and o.received_at >= ${since}
    group by 1 having count(*) >= 2 order by count(*) desc limit 500`)).rows.map((r) => r.addr).filter((a) => a && !own.includes(a));
  const favourites = viewerUserId
    ? (await db.select({ emails: schema.contacts.emails }).from(schema.contacts)
      .where(and(eq(schema.contacts.ownerUserId, viewerUserId), eq(schema.contacts.favorite, true), sql`${schema.contacts.deletedAt} is null`)).limit(1000))
      .flatMap((c) => c.emails).map((e) => e.toLowerCase())
    : [];
  return { own, domains, frequent, favourites };
}

export type ImportantSignals = Awaited<ReturnType<typeof importantSignals>>;

/** The score of a row of `messages` (unaliased, as listMessages queries it). */
export function importantScore(s: ImportantSignals): SQL {
  const from = sql`lower(messages.from_address::text)`;
  const fromDomain = sql`split_part(lower(messages.from_address::text), '@', 2)`;
  return sql`(
    (case when ${inList(from, s.frequent)} then 3 else 0 end)
    + (case when ${inList(from, s.favourites)} then 3 else 0 end)
    + (case when messages.conversation_id is not null and exists (select 1 from messages o where o.mailbox_id = messages.mailbox_id
        and o.conversation_id = messages.conversation_id and o.direction = 'outbound' and o.received_at < messages.received_at) then 2 else 0 end)
    + (case when exists (select 1 from jsonb_array_elements(messages.to_list) e where ${inList(sql`lower(e->>'address')`, s.own)}) then 2 else 0 end)
    + (case when ${inList(fromDomain, s.domains)} then 1 else 0 end)
    + (case when messages.priority = 'high' then 1 else 0 end)
  )`;
}

/** The view's conditions: unread received mail, not bulk or automatic, not from the mailbox itself, scoring enough. */
export function importantWhere(s: ImportantSignals, score: SQL): SQL {
  const m = schema.messages;
  const from = sql`lower(messages.from_address::text)`;
  return and(
    eq(m.isRead, false), eq(m.isArchived, false), eq(m.direction, "inbound"), sql`${m.category} is null`,
    sql`not ${inList(from, s.own)}`,
    sql`coalesce(messages.from_address::text, '') !~* '(^|[._+-])(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster)([._+-]|@)'`,
    gte(sql`${score}`, IMPORTANT_MIN),
  )!;
}
