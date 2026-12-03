/**
 * Email filtering and rules engine (pure, side-effect free).
 *
 * Semantics follow the reference product's public filter documentation:
 *  - filters run top-to-bottom by position; disabled filters are skipped
 *  - match: "all" (AND), "any" (OR), "always" (no conditions, every email)
 *  - "stopProcessing" halts evaluation of later filters once this one matches
 *  - one-time actions (move, delete, mark read/unread, flag, forward, spam) — first filter to set one wins
 *  - tags accumulate across filters
 *  - "move to spam" and "delete" are not allowed with an OR ("any") condition set
 * The caller (ingest/compose pipeline) applies the returned plan transactionally.
 */
import { z } from "zod";
import { wallOf } from "../../lib/time";

export const conditionFields = [
  "from", "to", "cc", "to_cc", "bcc", "delivered_to", "subject", "content",
  "priority", "has_attachment", "attachment_name", "attachment_type", "sender_domain",
  /** When the message arrived: value [from, to], both "HH:MM" (time of day, may wrap past midnight) or both "YYYY-MM-DD" (dates, inclusive). */
  "received_at",
] as const;

export const conditionOps = [
  "contains", "not_contains", "begins_with", "ends_with", "is", "is_not", "in", "not_in",
  "is_empty", "only_me", "is_lower_than", "is_higher_than", "is_true", "is_false", "between", "not_between",
] as const;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/, DATE = /^\d{4}-\d{2}-\d{2}$/;
export const conditionSchema = z.object({
  field: z.enum(conditionFields),
  op: z.enum(conditionOps),
  value: z.union([z.string().max(1000), z.array(z.string().max(320)).max(200)]).optional(),
}).superRefine((c, ctx) => {
  const range = c.op === "between" || c.op === "not_between";
  if (c.field !== "received_at" && range) ctx.addIssue({ code: "custom", message: "\"between\" only works with the time a message arrived" });
  if (c.field === "received_at") {
    const v = Array.isArray(c.value) ? c.value : [];
    if (!range || v.length !== 2 || !((TIME.test(v[0]!) && TIME.test(v[1]!)) || (DATE.test(v[0]!) && DATE.test(v[1]!) && v[0]! <= v[1]!))) {
      ctx.addIssue({ code: "custom", message: "Give two times (HH:MM) or a start and end date for when mail arrives" });
    }
  }
});
export type Condition = z.infer<typeof conditionSchema>;

export const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("move"), folderId: z.string().uuid() }),
  z.object({ type: z.literal("tag"), tagId: z.string().uuid() }),
  z.object({ type: z.literal("flag"), flag: z.enum(["info", "important", "followup"]) }),
  z.object({ type: z.literal("mark_read") }),
  z.object({ type: z.literal("mark_unread") }),
  z.object({ type: z.literal("archive") }),
  z.object({ type: z.literal("snooze"), minutes: z.number().int().min(1).max(60 * 24 * 365) }),
  z.object({ type: z.literal("auto_reply"), subject: z.string().max(998), body: z.string().max(20000) }),
  z.object({ type: z.literal("delete") }),
  z.object({ type: z.literal("delete_after"), days: z.number().int().min(1).max(3650) }),
  z.object({ type: z.literal("forward"), to: z.string().email() }),
  z.object({ type: z.literal("spam") }),
  /** Make a ToDo task from the message (optionally due / with a reminder), or save it as a note. */
  z.object({ type: z.literal("add_task"), dueInDays: z.number().int().min(0).max(365).optional(), remindInHours: z.number().int().min(1).max(24 * 365).optional() }),
  z.object({ type: z.literal("add_note") }),
  // outgoing-only
  z.object({ type: z.literal("auto_cc"), address: z.string().email() }),
  z.object({ type: z.literal("auto_bcc"), address: z.string().email() }),
  z.object({ type: z.literal("ask_receipt") }),
  z.object({ type: z.literal("set_priority"), priority: z.enum(["high", "normal", "low"]) }),
  /** Append one of the sender's signatures / a template's text to the message. */
  z.object({ type: z.literal("add_signature"), signatureId: z.string().uuid() }),
  z.object({ type: z.literal("add_template"), templateId: z.string().uuid() }),
]);
export type Action = z.infer<typeof actionSchema>;

const INCOMING_ACTIONS = new Set(["move", "tag", "flag", "mark_read", "mark_unread", "archive", "snooze", "auto_reply", "delete", "delete_after", "forward", "spam", "add_task", "add_note"]);
const OUTGOING_ACTIONS = new Set(["move", "tag", "flag", "archive", "auto_cc", "auto_bcc", "ask_receipt", "set_priority", "add_signature", "add_template"]);

export const filterInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  direction: z.enum(["incoming", "outgoing"]),
  match: z.enum(["all", "any", "always", "pattern"]),
  pattern: z.string().trim().max(200).nullable().optional(),
  conditions: z.array(conditionSchema).max(50),
  actions: z.array(actionSchema).min(1).max(20),
  stopProcessing: z.boolean().default(false),
  enabled: z.boolean().default(true),
}).superRefine((f, ctx) => {
  if (f.match !== "always" && f.conditions.length === 0) ctx.addIssue({ code: "custom", message: "At least one condition is required" });
  const allowed = f.direction === "incoming" ? INCOMING_ACTIONS : OUTGOING_ACTIONS;
  for (const a of f.actions) if (!allowed.has(a.type)) ctx.addIssue({ code: "custom", message: `Action "${a.type}" is not available for ${f.direction} filters` });
  if (f.match === "any" && f.actions.some((a) => a.type === "spam" || a.type === "delete")) {
    ctx.addIssue({ code: "custom", message: "Move to Spam and Delete cannot be used with an 'any' condition set" });
  }
  if (f.match === "pattern") {
    const err = patternError(f.pattern ?? "", f.conditions.length);
    if (err) ctx.addIssue({ code: "custom", message: err });
    else if (/\bor\b|\|\|/i.test(f.pattern ?? "") && f.actions.some((a) => a.type === "spam" || a.type === "delete")) {
      ctx.addIssue({ code: "custom", message: "Move to Spam and Delete cannot be used with a pattern that contains 'or'" });
    }
  }
});

// ---------------------------------------------------------------- advanced pattern
type PatternNode = { k: "n"; i: number } | { k: "not"; a: PatternNode } | { k: "and" | "or"; a: PatternNode; b: PatternNode };

/**
 * Parses "(1 or 2) and not 3": condition numbers (1-based), and / or / not (also &&, ||, !),
 * parentheses. "and" binds tighter than "or". Throws with a readable message.
 */
export function parsePattern(src: string, conditionCount: number): PatternNode {
  const tokens = src.toLowerCase().match(/\d+|and|or|not|&&|\|\||!|\(|\)|\S/g) ?? [];
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  const or = (): PatternNode => { let a = and(); while (peek() === "or" || peek() === "||") { take(); a = { k: "or", a, b: and() }; } return a; };
  const and = (): PatternNode => { let a = unary(); while (peek() === "and" || peek() === "&&") { take(); a = { k: "and", a, b: unary() }; } return a; };
  const unary = (): PatternNode => {
    const t = take();
    if (t === "not" || t === "!") return { k: "not", a: unary() };
    if (t === "(") { const e = or(); if (take() !== ")") throw new Error("A bracket isn't closed"); return e; }
    if (t && /^\d+$/.test(t)) {
      const i = Number(t);
      if (i < 1 || i > conditionCount) throw new Error(`There is no condition ${i}`);
      return { k: "n", i };
    }
    throw new Error(t ? `Unexpected "${t}" in the pattern` : "The pattern ends too early");
  };
  if (!tokens.length) throw new Error("Write a pattern such as (1 or 2) and 3");
  const node = or();
  if (pos < tokens.length) throw new Error(`Unexpected "${tokens[pos]}" in the pattern`);
  return node;
}

export function patternError(src: string, conditionCount: number): string | null {
  try { parsePattern(src, conditionCount); return null; } catch (e) { return (e as Error).message; }
}

function evalPattern(n: PatternNode, results: (i: number) => boolean): boolean {
  switch (n.k) {
    case "n": return results(n.i);
    case "not": return !evalPattern(n.a, results);
    case "and": return evalPattern(n.a, results) && evalPattern(n.b, results);
    case "or": return evalPattern(n.a, results) || evalPattern(n.b, results);
  }
}
export type FilterInput = z.infer<typeof filterInputSchema>;

export interface RuleFilter {
  id: string;
  enabled: boolean;
  position: number;
  match: "all" | "any" | "always" | "pattern";
  pattern?: string | null;
  conditions: Condition[];
  actions: Action[];
  stopProcessing: boolean;
}

export interface RuleMessage {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  deliveredTo: string;
  subject: string;
  content: string;
  priority: "high" | "normal" | "low";
  attachments: { filename: string; contentType: string }[];
  mailboxAddresses: string[]; // the recipient mailbox's own addresses (for "only me")
  /** For "received_at": when it arrived, and the mailbox owner's time zone. */
  receivedAt?: Date;
  timeZone?: string;
}

export interface RulePlan {
  moveToFolderId?: string;
  flag?: "info" | "important" | "followup";
  read?: boolean;
  archive?: boolean;
  spam?: boolean;
  delete?: boolean;
  deleteAfterDays?: number;
  snoozeMinutes?: number;
  forwardTo: string[];
  autoReplies: { subject: string; body: string }[];
  tagIds: string[];
  autoCc: string[];
  autoBcc: string[];
  askReceipt?: boolean;
  priority?: "high" | "normal" | "low";
  /** Outgoing: text appended to the message, in order (templates first, then signatures). */
  appendSignatureIds: string[];
  appendTemplateIds: string[];
  /** Incoming: ToDo tasks to create, and whether to save a note. */
  tasks: { dueInDays?: number; remindInHours?: number }[];
  note?: boolean;
  matched: { filterId: string; actions: Action[] }[];
}

const PRIORITY_RANK = { low: 0, normal: 1, high: 2 } as const;

function textOp(op: Condition["op"], hay: string, value: Condition["value"]): boolean {
  const h = hay.toLowerCase();
  const values = (Array.isArray(value) ? value : value !== undefined ? [value] : []).map((v) => v.toLowerCase().trim()).filter(Boolean);
  const v = values[0] ?? "";
  switch (op) {
    case "contains": return values.some((x) => h.includes(x));
    case "not_contains": return values.every((x) => !h.includes(x));
    case "begins_with": return h.startsWith(v);
    case "ends_with": return h.endsWith(v);
    case "is": return h === v;
    case "is_not": return h !== v;
    case "in": return values.includes(h);
    case "not_in": return !values.includes(h);
    case "is_empty": return h.trim() === "";
    default: return false;
  }
}

function anyOf(op: Condition["op"], list: string[], value: Condition["value"]): boolean {
  // Negative operators must hold for every address; positive ones for at least one.
  if (op === "not_contains" || op === "is_not" || op === "not_in") return list.every((x) => textOp(op, x, value));
  if (list.length === 0) return op === "is_empty";
  return list.some((x) => textOp(op, x, value));
}

export function evaluateCondition(c: Condition, m: RuleMessage): boolean {
  switch (c.field) {
    case "from": return textOp(c.op, m.from, c.value);
    case "subject": return textOp(c.op, m.subject, c.value);
    case "content": return textOp(c.op, m.content, c.value);
    case "delivered_to": return textOp(c.op, m.deliveredTo, c.value);
    case "sender_domain": return textOp(c.op, m.from.slice(m.from.lastIndexOf("@") + 1), c.value);
    case "bcc": return anyOf(c.op, m.bcc, c.value);
    case "to":
    case "cc":
    case "to_cc": {
      const list = c.field === "to" ? m.to : c.field === "cc" ? m.cc : [...m.to, ...m.cc];
      if (c.op === "only_me") {
        const mine = new Set(m.mailboxAddresses.map((a) => a.toLowerCase()));
        return list.length > 0 && list.every((a) => mine.has(a.toLowerCase()));
      }
      return anyOf(c.op, list, c.value);
    }
    case "priority": {
      const target = (typeof c.value === "string" ? c.value : "normal") as keyof typeof PRIORITY_RANK;
      const rank = PRIORITY_RANK[m.priority];
      const want = PRIORITY_RANK[target] ?? 1;
      if (c.op === "is") return rank === want;
      if (c.op === "is_lower_than") return rank < want;
      if (c.op === "is_higher_than") return rank > want;
      return false;
    }
    case "has_attachment": {
      const has = m.attachments.length > 0;
      return c.op === "is_false" ? !has : has;
    }
    case "attachment_name": return anyOf(c.op, m.attachments.map((a) => a.filename), c.value);
    case "attachment_type": return anyOf(c.op, m.attachments.map((a) => a.contentType), c.value);
    case "received_at": {
      const [a, b] = Array.isArray(c.value) ? c.value : [];
      if (!a || !b) return false;
      const w = wallOf(m.receivedAt ?? new Date(), m.timeZone ?? "UTC");
      const pad = (n: number) => String(n).padStart(2, "0");
      let inside: boolean;
      if (a.includes(":")) {
        const t = `${pad(w.h)}:${pad(w.mi)}`;
        inside = a <= b ? t >= a && t < b : t >= a || t < b; // e.g. 18:00–08:00 wraps past midnight
      } else {
        const d = `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
        inside = d >= a && d <= b;
      }
      return c.op === "not_between" ? !inside : inside;
    }
  }
}

export function filterMatches(f: RuleFilter, m: RuleMessage): boolean {
  if (f.match === "always") return true;
  if (f.conditions.length === 0) return false;
  if (f.match === "pattern") {
    let tree: PatternNode;
    try { tree = parsePattern(f.pattern ?? "", f.conditions.length); } catch { return false; } // a broken pattern never matches
    const cache = new Map<number, boolean>();
    return evalPattern(tree, (i) => { if (!cache.has(i)) cache.set(i, evaluateCondition(f.conditions[i - 1]!, m)); return cache.get(i)!; });
  }
  return f.match === "all" ? f.conditions.every((c) => evaluateCondition(c, m)) : f.conditions.some((c) => evaluateCondition(c, m));
}

export function evaluateFilters(filters: RuleFilter[], m: RuleMessage): RulePlan {
  const plan = emptyPlan();
  const ordered = [...filters].filter((f) => f.enabled).sort((a, b) => a.position - b.position);
  for (const f of ordered) {
    if (!filterMatches(f, m)) continue;
    plan.matched.push({ filterId: f.id, actions: f.actions });
    for (const a of f.actions) {
      switch (a.type) {
        case "move": plan.moveToFolderId ??= a.folderId; break;
        case "flag": plan.flag ??= a.flag; break;
        case "mark_read": plan.read ??= true; break;
        case "mark_unread": plan.read ??= false; break;
        case "archive": plan.archive ??= true; break;
        case "spam": plan.spam ??= true; break;
        case "delete": plan.delete ??= true; break;
        case "delete_after": plan.deleteAfterDays ??= a.days; break;
        case "snooze": plan.snoozeMinutes ??= a.minutes; break;
        case "forward": if (plan.forwardTo.length === 0) plan.forwardTo.push(a.to); break;
        case "auto_reply": plan.autoReplies.push({ subject: a.subject, body: a.body }); break;
        case "tag": if (!plan.tagIds.includes(a.tagId)) plan.tagIds.push(a.tagId); break;
        case "auto_cc": plan.autoCc.push(a.address); break;
        case "auto_bcc": plan.autoBcc.push(a.address); break;
        case "ask_receipt": plan.askReceipt = true; break;
        case "set_priority": plan.priority ??= a.priority; break;
        case "add_task": if (plan.tasks.length < 5) plan.tasks.push({ dueInDays: a.dueInDays, remindInHours: a.remindInHours }); break;
        case "add_note": plan.note = true; break;
        case "add_signature": if (!plan.appendSignatureIds.includes(a.signatureId)) plan.appendSignatureIds.push(a.signatureId); break;
        case "add_template": if (!plan.appendTemplateIds.includes(a.templateId)) plan.appendTemplateIds.push(a.templateId); break;
      }
    }
    if (f.stopProcessing) break;
  }
  return plan;
}

export function emptyPlan(): RulePlan {
  return { forwardTo: [], autoReplies: [], tagIds: [], autoCc: [], autoBcc: [], appendSignatureIds: [], appendTemplateIds: [], tasks: [], matched: [] };
}
