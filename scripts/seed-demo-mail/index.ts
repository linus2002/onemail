/**
 * Seeds the Demo Company (demo.test) with work mail: every user receives 15 different messages, each from a
 * colleague in a fitting department, with generated sample attachments (PDF, Word, Excel, CSV, PNG, calendar
 * invites, text). Messages go through the app's own send pipeline (attachment upload, compose, mail.send and
 * delivery jobs), so they land in Inbox and in the sender's Sent folder exactly like mail sent from the app.
 *
 *   npx tsx --env-file=.env scripts/seed-demo-mail/index.ts
 *
 * Running it again skips messages a recipient already has (same subject from the same sender).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, getPool, schema } from "../../src/server/db";
import { requireMailbox } from "../../src/server/auth/authz";
import { sendMessage } from "../../src/server/mail/compose-service";
import { scanUpload } from "../../src/server/security/virus-scan";
import { blobStore } from "../../src/server/platform/storage";
import { attachmentText } from "../../src/server/mail/attachment-text";
import { runJob, type ClaimedJob } from "../../src/server/platform/jobs";
import { handlers } from "../../src/server/jobs/handlers";
import { makeCtx, ROLES, TOPICS, type Dept, type Person } from "./content";

const DOMAIN = "demo.test";
const PER_USER = 15;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Account = Person & { userId: string; mailboxId: string };

async function loadAccounts(): Promise<Account[]> {
  const db = getDb();
  const rows = await db.select({ userId: schema.users.id, email: schema.users.email, name: schema.users.displayName, mailboxId: schema.mailboxes.id, address: schema.mailboxes.address })
    .from(schema.mailboxAccess)
    .innerJoin(schema.users, eq(schema.users.id, schema.mailboxAccess.userId))
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.permission, "owner"), sql`${schema.mailboxes.address} ilike ${"%@" + DOMAIN}`, eq(schema.users.status, "active")));
  const seen = new Set<string>();
  const out: Account[] = [];
  for (const r of rows.sort((a, b) => a.address.localeCompare(b.address))) {
    const local = r.address.split("@")[0]!.toLowerCase();
    const role = ROLES[local];
    if (!role || seen.has(r.address)) continue;
    seen.add(r.address);
    out.push({ userId: r.userId, mailboxId: r.mailboxId, email: r.address, name: r.name, first: r.name.split(" ")[0]!, dept: role.dept, title: role.title });
  }
  return out;
}

/** The colleague who sends topic t to recipient r: someone in one of the topic's departments, never r. */
function pickSender(accounts: Account[], r: Account, depts: Dept[], salt: number): Account {
  const fit = accounts.filter((a) => a.email !== r.email && depts.includes(a.dept));
  const pool = fit.length ? fit : accounts.filter((a) => a.email !== r.email && a.dept === "Management");
  const fallback = pool.length ? pool : accounts.filter((a) => a.email !== r.email);
  return fallback[salt % fallback.length]!;
}

function body(r: Person, s: Person, paragraphs: string[]): string {
  return [
    `<p>Hi ${esc(r.first)},</p>`,
    ...paragraphs.map((p) => `<p>${esc(p)}</p>`),
    `<p>Thanks,<br>${esc(s.name)}<br><span style="color:#64748b">${esc(s.title)} &middot; ${esc(s.dept)}<br>Demo Company</span></p>`,
  ].join("\n");
}

async function upload(sender: Account, orgId: string, f: { name: string; type: string; data: Buffer }): Promise<string> {
  const scanStatus = await scanUpload(f.data, f.name, { orgId, mailboxId: sender.mailboxId, source: "upload" });
  const { key } = await blobStore().put(f.data);
  const [row] = await getDb().insert(schema.attachments).values({
    mailboxId: sender.mailboxId, filename: f.name, contentType: f.type, sizeBytes: f.data.length, blobKey: key,
    isInline: false, contentId: null, scanStatus, textContent: await attachmentText(f.data, f.type, f.name),
  }).returning({ id: schema.attachments.id });
  return row!.id;
}

/** Runs only the jobs this script created (never older queued work), until none are left. */
async function drainOwnJobs(since: Date) {
  const db = getDb();
  const counts: Record<string, number> = {};
  for (let round = 0; round < 200; round++) {
    const res = await db.execute<ClaimedJob>(sql`
      update jobs set status = 'running', locked_at = now(), locked_by = 'seed-demo-mail', attempts = attempts + 1
      where id in (
        select id from jobs
        where status = 'pending' and run_at <= now() and created_at >= ${since.toISOString()}::timestamptz and queue <> 'maintenance'
        order by run_at for update skip locked limit 25)
      returning id, queue, payload, attempts, max_attempts, dedupe_key, locked_by`);
    if (!res.rows.length) {
      const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from jobs where status in ('pending','running') and created_at >= ${since.toISOString()}::timestamptz and queue <> 'maintenance' and run_at <= now() + interval '5 seconds'`);
      if (!left.rows[0]?.n) break;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    for (const job of res.rows) {
      const h = handlers[job.queue];
      const outcome = h ? await runJob(job, h) : "failed";
      counts[`${job.queue}:${outcome}`] = (counts[`${job.queue}:${outcome}`] ?? 0) + 1;
    }
  }
  return counts;
}

async function main() {
  const started = new Date(Date.now() - 2000);
  const db = getDb();
  const accounts = await loadAccounts();
  if (!accounts.length) throw new Error(`No ${DOMAIN} accounts found`);
  const orgId = (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, accounts[0]!.mailboxId), columns: { orgId: true } }))!.orgId;
  console.log(`${accounts.length} accounts: ${accounts.map((a) => `${a.email} (${a.dept})`).join(", ")}`);

  // Plan everything first, so the subjects can be checked for uniqueness before anything is sent.
  const plan = accounts.flatMap((r, i) => Array.from({ length: PER_USER }, (_, k) => {
    const t = (i * 2 + k * 2 + (i % 2)) % TOPICS.length; // 15 distinct topics per person, shifted per person
    const topic = TOPICS[t]!;
    const s = pickSender(accounts, r, topic.from, i + k);
    return { r, s, draft: topic.make(makeCtx(r, s, i, t)), t };
  }));
  for (const r of accounts) {
    const mine = plan.filter((p) => p.r === r);
    if (new Set(mine.map((p) => p.t)).size !== PER_USER) throw new Error(`${r.email}: topics repeat`);
  }
  const subjects = new Map<string, number>();
  for (const p of plan) subjects.set(p.draft.subject, (subjects.get(p.draft.subject) ?? 0) + 1);
  const dupes = [...subjects].filter(([, n]) => n > 1);
  if (dupes.length) throw new Error(`Duplicate subjects: ${dupes.map(([s]) => s).join(" | ")}`);
  const nonAscii = plan.filter((p) => /[^\x20-\x7e]/.test(p.draft.subject + p.draft.paragraphs.join("")));
  if (nonAscii.length) throw new Error(`Non-ASCII text in: ${nonAscii.map((p) => p.draft.subject).join(" | ")}`);

  // Skip what a recipient already has.
  const existing = await db.select({ mailboxId: schema.messages.mailboxId, subject: schema.messages.subject, from: schema.messages.fromAddress })
    .from(schema.messages).where(and(inArray(schema.messages.mailboxId, accounts.map((a) => a.mailboxId)), eq(schema.messages.direction, "inbound")));
  const have = new Set(existing.map((e) => `${e.mailboxId}|${e.subject}|${String(e.from).toLowerCase()}`));

  let sent = 0, skipped = 0, files = 0;
  for (const p of plan) {
    if (have.has(`${p.r.mailboxId}|${p.draft.subject}|${p.s.email.toLowerCase()}`)) { skipped++; continue; }
    const ctx = await requireMailbox(p.s.userId, p.s.mailboxId, "send");
    const ids: string[] = [];
    for (const f of p.draft.files) { ids.push(await upload(p.s, orgId, f)); files++; }
    await sendMessage(ctx, {
      from: p.s.email, to: `"${p.r.name}" <${p.r.email}>`, subject: p.draft.subject,
      html: body(p.r, p.s, p.draft.paragraphs), attachmentIds: ids, priority: p.draft.priority ?? "normal",
    } as never, { undoSeconds: 0, actorUserId: p.s.userId });
    sent++;
    if (sent % 20 === 0) console.log(`queued ${sent}...`);
  }
  console.log(`queued ${sent} messages with ${files} attachments, skipped ${skipped} already delivered`);

  const counts = await drainOwnJobs(started);
  console.log("jobs:", counts);

  // Report: per person, the seeded messages in Inbox and their attachments.
  const report = await db.execute<{ address: string; inbox: number; with_files: number; files: number; senders: number }>(sql`
    select mb.address,
      count(distinct m.id)::int as inbox,
      count(distinct m.id) filter (where a.id is not null)::int as with_files,
      count(a.id)::int as files,
      count(distinct m.from_address)::int as senders
    from mailboxes mb
    join messages m on m.mailbox_id = mb.id and m.direction = 'inbound'
    join folders f on f.id = m.folder_id and f.kind = 'inbox'
    left join attachments a on a.message_id = m.id and not a.is_inline
    where mb.address ilike ${"%@" + DOMAIN} and m.from_address ilike ${"%@" + DOMAIN} and m.created_at >= ${started.toISOString()}::timestamptz - interval '30 days'
    group by mb.address order by mb.address`);
  console.table(report.rows);
}

main().then(
  async () => { await getPool().end(); process.exit(0); },
  async (e: unknown) => { console.error(e); await getPool().end().catch(() => {}); process.exit(1); },
);
