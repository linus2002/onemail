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

export const conditionFields = [
  "from", "to", "cc", "to_cc", "bcc", "delivered_to", "subject", "content",
  "priority", "has_attachment", "attachment_name", "attachment_type", "sender_domain",
] as const;

export const conditionOps = [
  "contains", "not_contains", "begins_with", "ends_with", "is", "is_not", "in", "not_in",
  "is_empty", "only_me", "is_lower_than", "is_higher_than", "is_true", "is_false",
] as const;

export const conditionSchema = z.object({
  field: z.enum(conditionFields),
  op: z.enum(conditionOps),
  value: z.union([z.string().max(1000), z.array(z.string().max(320)).max(200)]).optional(),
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
  // outgoing-only
  z.object({ type: z.literal("auto_cc"), address: z.string().email() }),
  z.object({ type: z.literal("auto_bcc"), address: z.string().email() }),
  z.object({ type: z.literal("ask_receipt") }),
  z.object({ type: z.literal("set_priority"), priority: z.enum(["high", "normal", "low"]) }),
]);
export type Action = z.infer<typeof actionSchema>;

const INCOMING_ACTIONS = new Set(["move", "tag", "flag", "mark_read", "mark_unread", "archive", "snooze", "auto_reply", "delete", "delete_after", "forward", "spam"]);
const OUTGOING_ACTIONS = new Set(["move", "tag", "flag", "archive", "auto_cc", "auto_bcc", "ask_receipt", "set_priority"]);

export const filterInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  direction: z.enum(["incoming", "outgoing"]),
  match: z.enum(["all", "any", "always"]),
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
});
export type FilterInput = z.infer<typeof filterInputSchema>;

export interface RuleFilter {
  id: string;
  enabled: boolean;
  position: number;
  match: "all" | "any" | "always";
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
  }
}

export function filterMatches(f: RuleFilter, m: RuleMessage): boolean {
  if (f.match === "always") return true;
  if (f.conditions.length === 0) return false;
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
      }
    }
    if (f.stopProcessing) break;
  }
  return plan;
}

export function emptyPlan(): RulePlan {
  return { forwardTo: [], autoReplies: [], tagIds: [], autoCc: [], autoBcc: [], matched: [] };
}
