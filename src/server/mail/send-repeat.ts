/**
 * Recurring scheduled send ("Send later" → Repeat). The Outbox message carries the rule;
 * when an occurrence is sent, the next one is queued as a copy (own Message-ID, own
 * attachment rows, same blobs). Cancelling the waiting copy stops the series.
 * Times follow the sender's wall clock in their time zone, so 9:00 stays 9:00 across DST.
 */
import { z } from "zod";
import { eq } from "drizzle-orm";
import { schema, type Tx } from "../db";
import { enqueue } from "../platform/jobs";
import { addWallDays, fromWall, isValidTimeZone, wallOf } from "../../lib/time";

export type SendRepeat = NonNullable<typeof schema.messages.$inferSelect["sendRepeat"]>;
export const MAX_REPEATS = 500;

export const repeatInputSchema = z.object({
  freq: z.enum(["daily", "weekdays", "weekly", "monthly"]),
  /** Last day (YYYY-MM-DD, in the sender's zone) an occurrence may go out. */
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Total number of sends, the first included. */
  count: z.number().int().min(2).max(MAX_REPEATS).optional(),
}).refine((v) => !(v.endsOn && v.count), "Choose an end date or a number of sends, not both");

export function repeatRule(input: z.infer<typeof repeatInputSchema>, first: Date, timeZone: string): SendRepeat {
  const tz = isValidTimeZone(timeZone) ? timeZone : "UTC";
  return {
    freq: input.freq, timeZone: tz, dayOfMonth: wallOf(first, tz).d,
    ...(input.endsOn ? { endsOn: input.endsOn } : {}), ...(input.count ? { remaining: input.count - 1 } : {}),
  };
}

/** The occurrence after `prev`, or null when the series is over. */
export function nextOccurrence(prev: Date, r: SendRepeat): Date | null {
  if (r.remaining !== undefined && r.remaining <= 0) return null;
  const tz = r.timeZone;
  let next: Date;
  if (r.freq === "daily") next = addWallDays(prev, 1, tz);
  else if (r.freq === "weekly") next = addWallDays(prev, 7, tz);
  else if (r.freq === "weekdays") {
    next = addWallDays(prev, 1, tz);
    while ([0, 6].includes(wallOf(next, tz).dow)) next = addWallDays(next, 1, tz);
  } else {
    // Same day of the month as the first send; short months use their last day.
    const w = wallOf(prev, tz);
    const y = w.mo === 12 ? w.y + 1 : w.y, mo = w.mo === 12 ? 1 : w.mo + 1;
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    next = fromWall(tz, y, mo, Math.min(r.dayOfMonth ?? w.d, last), w.h, w.mi, w.s);
  }
  if (r.endsOn) {
    const w = wallOf(next, tz);
    const day = `${w.y}-${String(w.mo).padStart(2, "0")}-${String(w.d).padStart(2, "0")}`;
    if (day > r.endsOn) return null;
  }
  return next;
}

/**
 * Called by the send job (inside its transaction) for a message being sent: queues the next
 * occurrence as a new Outbox message. Returns its id, or null when the series is over.
 */
export async function queueNextOccurrence(tx: Tx, msg: typeof schema.messages.$inferSelect, payload: Record<string, unknown>): Promise<string | null> {
  const rule = msg.sendRepeat;
  if (!rule || !msg.scheduledSendAt) return null;
  // Never schedule into the past (e.g. after the worker was down for days): skip missed ones. Each missed
  // occurrence uses up one of "send N times", so the series still ends when it would have.
  let r = rule;
  let next = nextOccurrence(msg.scheduledSendAt, r);
  let guard = 0;
  while (next && next.getTime() <= Date.now() && guard++ < 1000) {
    if (r.remaining !== undefined) r = { ...r, remaining: r.remaining - 1 };
    next = nextOccurrence(next, r);
  }
  if (!next) return null;
  const { id: _id, createdAt: _c, messageIdHeader: _h, rawBlobKey: _r, sentAt: _s, conversationId: _cv, ...rest } = msg;
  const [copy] = await tx.insert(schema.messages).values({
    ...rest, scheduledSendAt: next,
    sendRepeat: { ...r, ...(r.remaining !== undefined ? { remaining: r.remaining - 1 } : {}) },
  }).returning({ id: schema.messages.id });
  const atts = await tx.select().from(schema.attachments).where(eq(schema.attachments.messageId, msg.id));
  if (atts.length) await tx.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _ca, ...a }) => ({ ...a, messageId: copy!.id })));
  await enqueue("mail.send", { ...payload, messageId: copy!.id, replyMode: null, parentId: null }, { tx, runAt: next, dedupeKey: copy!.id, maxAttempts: 3 });
  return copy!.id;
}
