/**
 * Sieve (RFC 5228) for mail apps that manage server-side rules over ManageSieve (access/managesieve.ts):
 * Thunderbird's Sieve add-on, Roundcube, K-9 / FairEmail and others.
 *
 * Bishnoi has one rules engine (mail/rules.ts). A script is kept exactly as uploaded; the active one is
 * translated into filters marked as coming from it (filters.sieve_script_id), which run with the person's
 * other filters and show in Settings → Filters. Filters made on the web are never touched.
 *
 * Supported: `require`; `if` blocks (no elsif / else: use separate `if` blocks with `stop`) and top-level
 * actions; tests `header`, `address` (:all, :domain), `true`, `not`, `allof`, `anyof` with :is, :contains
 * and simple :matches patterns (*text*, text*, *text) on From, To, Cc and Subject; actions `fileinto`
 * ("Junk" / "Spam" mean the Spam folder; missing folders are created), `discard` (to Trash), `redirect`
 * (forwards, keeping a copy), `addflag` / `setflag` (\\Seen, \\Flagged), `keep`, `stop`. Anything else is
 * refused when the script is uploaded, with the reason, so nothing is silently ignored.
 */
import { and, asc, eq, isNull, max, ne, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { publish } from "../platform/realtime";
import { filterInputSchema, type Action, type Condition } from "./rules";
import { folderByKind } from "../org/provisioning";

export class SieveError extends Error {
  constructor(message: string, readonly line?: number) { super(line ? `line ${line}: ${message}` : message); }
}
export const MAX_SCRIPT_BYTES = 64 * 1024;
/** Most scripts one mailbox may keep (ManageSieve PUTSCRIPT). */
export const MAX_SIEVE_SCRIPTS = 20;
/** "fileinto" creates missing folders only while the mailbox has fewer folders than this. */
export const MAX_SIEVE_FOLDERS = 1000;
/** AppError details of the folder-cap refusal, told apart from the scripts cap (both are "quota_exceeded"). */
export const SIEVE_FOLDER_CAP = "sieve_folder_cap";
export const SIEVE_EXTENSIONS = ["fileinto", "imap4flags"];

// ---------------------------------------------------------------- lexer

type Tok = { t: "id" | "tag" | "str" | "num" | "p"; v: string; line: number };

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0, line = 1;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new SieveError("unterminated comment", line);
      line += (src.slice(i, end).match(/\n/g) ?? []).length;
      i = end + 2; continue;
    }
    if ("[](){},;".includes(c)) { out.push({ t: "p", v: c, line }); i++; continue; }
    if (c === "\"") {
      let v = "";
      i++;
      while (i < src.length && src[i] !== "\"") {
        if (src[i] === "\\" && i + 1 < src.length) { v += src[i + 1]; i += 2; continue; }
        if (src[i] === "\n") line++;
        v += src[i++];
      }
      if (src[i] !== "\"") throw new SieveError("unterminated string", line);
      i++;
      out.push({ t: "str", v, line });
      continue;
    }
    if (c === ":") {
      const m = /^:[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      if (!m) throw new SieveError("bad tag", line);
      out.push({ t: "tag", v: m[0].toLowerCase(), line }); i += m[0].length; continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^[0-9]+[KMG]?/i.exec(src.slice(i))!;
      out.push({ t: "num", v: m[0], line }); i += m[0].length; continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (!m) throw new SieveError(`unexpected "${c}"`, line);
    // Multi-line string: text: ... CRLF "." CRLF (with dot-stuffing).
    if (m[0].toLowerCase() === "text" && src[i + 4] === ":") {
      const nl = src.indexOf("\n", i);
      const rest = src.slice(nl + 1);
      const end = rest.search(/^\.\r?$/m);
      if (nl < 0 || end < 0) throw new SieveError("unterminated text: block", line);
      const body = rest.slice(0, end).replace(/^\.\./gm, ".");
      out.push({ t: "str", v: body, line });
      line += (src.slice(i, nl + 1 + end).match(/\n/g) ?? []).length + 1;
      i = nl + 1 + end + rest.slice(end).indexOf("\n") + 1;
      continue;
    }
    out.push({ t: "id", v: m[0].toLowerCase(), line }); i += m[0].length;
  }
  return out;
}

// ---------------------------------------------------------------- parser

type Arg = { kind: "strings"; values: string[] } | { kind: "num"; value: number } | { kind: "tag"; value: string };
export type Test = { name: string; args: Arg[]; tests: Test[]; line: number };
export type Command = { name: string; args: Arg[]; tests: Test[]; block: Command[] | null; line: number; comment?: string };

export function parseSieve(src: string): Command[] {
  if (Buffer.byteLength(src) > MAX_SCRIPT_BYTES) throw new SieveError("the script is too large");
  const toks = lex(src);
  // "# rule:[Name]" comments (Roundcube, Thunderbird) name the rule that follows.
  const ruleNames = new Map<number, string>();
  src.split("\n").forEach((l, idx) => { const m = /^\s*#\s*rule:\s*\[(.*)\]/.exec(l); if (m) ruleNames.set(idx + 2, m[1]!.trim()); });
  let p = 0;
  const peek = () => toks[p];
  const expect = (v: string) => { const t = toks[p++]; if (!t || t.v !== v) throw new SieveError(`expected "${v}"`, t?.line ?? toks.at(-1)?.line); };
  const args = (): Arg[] => {
    const out: Arg[] = [];
    for (;;) {
      const t = peek();
      if (!t) break;
      if (t.t === "str") { p++; out.push({ kind: "strings", values: [t.v] }); continue; }
      if (t.t === "num") { p++; const mult = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[t.v.slice(-1).toLowerCase()] ?? 1; out.push({ kind: "num", value: parseInt(t.v, 10) * mult }); continue; }
      if (t.t === "tag") { p++; out.push({ kind: "tag", value: t.v }); continue; }
      if (t.t === "p" && t.v === "[") {
        p++;
        const values: string[] = [];
        for (;;) {
          const s = toks[p++];
          if (s?.t !== "str") throw new SieveError("expected a string in the list", s?.line);
          values.push(s.v);
          const sep = toks[p++];
          if (sep?.v === "]") break;
          if (sep?.v !== ",") throw new SieveError("expected , or ]", sep?.line);
        }
        out.push({ kind: "strings", values });
        continue;
      }
      break;
    }
    return out;
  };
  const test = (): Test => {
    const t = toks[p++];
    if (t?.t !== "id") throw new SieveError("expected a test", t?.line);
    const a = args();
    let tests: Test[] = [];
    if (peek()?.v === "(") {
      p++;
      tests.push(test());
      while (peek()?.v === ",") { p++; tests.push(test()); }
      expect(")");
    } else if (peek()?.t === "id") tests = [test()];
    return { name: t.v, args: a, tests, line: t.line };
  };
  const commands = (inBlock: boolean): Command[] => {
    const out: Command[] = [];
    while (p < toks.length) {
      if (inBlock && peek()?.v === "}") break;
      const t = toks[p++]!;
      if (t.t !== "id") throw new SieveError(`expected a command, found "${t.v}"`, t.line);
      const a = args();
      const tests: Test[] = [];
      if (t.v === "if" || t.v === "elsif") tests.push(test());
      let block: Command[] | null = null;
      if (peek()?.v === "{") { p++; block = commands(true); expect("}"); }
      else expect(";");
      out.push({ name: t.v, args: a, tests, block, line: t.line, comment: ruleNames.get(t.line) });
    }
    return out;
  };
  return commands(false);
}

// ---------------------------------------------------------------- translation to filters

/** A rule ready to become a filter; fileinto keeps the folder name until the folder is resolved. */
export type SieveRule = { name: string; match: "all" | "any" | "always"; conditions: Condition[]; actions: (Action | { type: "fileinto"; folder: string })[]; stop: boolean };

const FIELDS: Record<string, Condition["field"]> = { subject: "subject", from: "from", to: "to", cc: "cc" };

function strings(a: Arg | undefined, what: string, line: number): string[] {
  if (a?.kind !== "strings") throw new SieveError(`${what}: expected a string or a list of strings`, line);
  return a.values;
}

/** A Sieve key with its match type, as a condition operator and value. */
function keyOp(match: string, key: string, line: number): { op: Condition["op"]; value: string } {
  if (match === ":is") return { op: "is", value: key };
  if (match === ":contains") return { op: "contains", value: key };
  if (match === ":matches") {
    if (/[?\\]/.test(key)) throw new SieveError(`:matches "${key}" uses ? or \\, which isn't supported`, line);
    const inner = key.replace(/^\*+|\*+$/g, "");
    if (inner.includes("*")) throw new SieveError(`:matches "${key}" has * in the middle, which isn't supported`, line);
    if (key === "*" || key === "") return { op: "contains", value: "" };
    const lead = key.startsWith("*"), trail = key.endsWith("*");
    return lead && trail ? { op: "contains", value: inner } : trail ? { op: "begins_with", value: inner } : lead ? { op: "ends_with", value: inner } : { op: "is", value: inner };
  }
  throw new SieveError(`match type ${match} isn't supported (use :is, :contains or :matches)`, line);
}

/** One test as OR-alternatives of conditions (a single condition when there's one header and one key). */
function testToConditions(t: Test): Condition[] {
  if (t.name === "header" || t.name === "address") {
    let match = ":is", part = ":all";
    const positional: Arg[] = [];
    let comparatorNext = false;
    for (const a of t.args) {
      if (comparatorNext) { comparatorNext = false; continue; } // its name; case-insensitive matching is what Bishnoi does anyway
      if (a.kind === "tag") {
        if ([":is", ":contains", ":matches"].includes(a.value)) match = a.value;
        else if ([":all", ":domain", ":localpart"].includes(a.value)) part = a.value;
        else if (a.value === ":comparator") comparatorNext = true;
        else throw new SieveError(`${a.value} isn't supported`, t.line);
      } else positional.push(a);
    }
    const headers = strings(positional[0], t.name, t.line).map((h) => h.toLowerCase());
    const keys = strings(positional[1], t.name, t.line);
    if (part === ":localpart") throw new SieveError(":localpart isn't supported", t.line);
    const out: Condition[] = [];
    // To and Cc together: one "to or cc" condition per key.
    const fields: Condition["field"][] = headers.length === 2 && headers.includes("to") && headers.includes("cc") ? ["to_cc"] : headers.map((h) => {
      const f = FIELDS[h];
      if (!f || (t.name === "address" && h === "subject")) throw new SieveError(`the "${h}" header isn't supported (From, To, Cc and Subject are)`, t.line);
      return f;
    });
    for (const field of fields) {
      for (const key of keys) {
        if (part === ":domain") {
          if (field === "from" && match === ":is") out.push({ field: "sender_domain", op: "is", value: key.toLowerCase() });
          else out.push({ field, op: "ends_with", value: `@${key.toLowerCase()}` });
        } else out.push({ field, ...keyOp(match, key, t.line) });
      }
    }
    return out;
  }
  throw new SieveError(`the "${t.name}" test isn't supported`, t.line);
}

const NEGATE: Partial<Record<Condition["op"], Condition["op"]>> = { contains: "not_contains", is: "is_not", not_contains: "contains", is_not: "is" };

function compileTest(t: Test): Pick<SieveRule, "match" | "conditions"> {
  if (t.name === "true") return { match: "always", conditions: [] };
  if (t.name === "not") {
    const inner = t.tests[0] ? testToConditions(t.tests[0]) : [];
    if (inner.length !== 1 || !NEGATE[inner[0]!.op]) throw new SieveError("not: only a single :is or :contains test can be negated", t.line);
    return { match: "all", conditions: [{ ...inner[0]!, op: NEGATE[inner[0]!.op]! }] };
  }
  if (t.name === "allof" || t.name === "anyof") {
    const parts = t.tests.map((x) => (x.name === "not" ? compileTest(x).conditions : testToConditions(x)));
    if (t.name === "allof" && parts.some((p) => p.length !== 1)) throw new SieveError("allof: each test must have one header and one key", t.line);
    return { match: t.name === "allof" ? "all" : "any", conditions: parts.flat() };
  }
  const c = testToConditions(t);
  return { match: c.length > 1 ? "any" : "all", conditions: c };
}

function compileActions(block: Command[]): { actions: SieveRule["actions"]; stop: boolean } {
  const actions: SieveRule["actions"] = [];
  let stop = false;
  for (const c of block) {
    const str = () => strings(c.args.find((a) => a.kind === "strings"), c.name, c.line);
    if (c.args.some((a) => a.kind === "tag" && a.value === ":copy")) throw new SieveError(`${c.name} :copy isn't supported`, c.line);
    switch (c.name) {
      case "fileinto": {
        const folder = str()[0]!;
        if (/^inbox$/i.test(folder)) break;
        actions.push(/^(junk|spam)$/i.test(folder) ? { type: "spam" } : { type: "fileinto", folder });
        break;
      }
      case "discard": actions.push({ type: "delete" }); break;
      case "redirect": actions.push({ type: "forward", to: str()[0]!.toLowerCase() }); break;
      case "addflag": case "setflag":
        for (const f of str().flatMap((x) => x.split(/\s+/)).map((x) => x.toLowerCase())) {
          if (f === "\\seen") actions.push({ type: "mark_read" });
          else if (f === "\\flagged") actions.push({ type: "flag", flag: "important" });
        }
        break;
      case "keep": break;
      case "stop": stop = true; break;
      case "if": case "elsif": case "else": throw new SieveError("nested if blocks aren't supported", c.line);
      case "reject": case "ereject": throw new SieveError("reject isn't supported: use a filter that moves to Spam or deletes", c.line);
      case "vacation": throw new SieveError("vacation isn't supported here: set your vacation reply in Bishnoi's settings", c.line);
      default: throw new SieveError(`the "${c.name}" action isn't supported`, c.line);
    }
  }
  return { actions, stop };
}

/** Parses and translates a script. Throws SieveError with the line of the first problem. */
export function compileSieve(src: string): SieveRule[] {
  const rules: SieveRule[] = [];
  const cmds = parseSieve(src);
  let loose: Command[] = [];
  const flushLoose = () => {
    const { actions, stop } = compileActions(loose);
    if (actions.length) rules.push({ name: `Sieve rule ${rules.length + 1}`, match: "always", conditions: [], actions, stop });
    loose = [];
  };
  for (const [i, c] of cmds.entries()) {
    if (c.name === "require") {
      for (const ext of strings(c.args[0], "require", c.line)) if (!SIEVE_EXTENSIONS.includes(ext.toLowerCase())) throw new SieveError(`the "${ext}" extension isn't supported (supported: ${SIEVE_EXTENSIONS.join(", ")})`, c.line);
      continue;
    }
    if (c.name === "elsif" || c.name === "else") throw new SieveError(`${c.name} isn't supported: write separate if blocks, each ending with stop`, c.line);
    if (c.name === "if") {
      flushLoose();
      if (cmds[i + 1] && (cmds[i + 1]!.name === "elsif" || cmds[i + 1]!.name === "else")) throw new SieveError(`${cmds[i + 1]!.name} isn't supported: write separate if blocks, each ending with stop`, cmds[i + 1]!.line);
      const { match, conditions } = compileTest(c.tests[0]!);
      const { actions, stop } = compileActions(c.block ?? []);
      if (actions.length || stop) rules.push({ name: (c.comment || `Sieve rule ${rules.length + 1}`).slice(0, 100), match, conditions, actions, stop });
      continue;
    }
    loose.push(c);
  }
  flushLoose();
  return rules;
}

// ---------------------------------------------------------------- scripts of a mailbox

const S = schema.sieveScripts;
const validName = (n: string) => { if (!n || n.length > 128 || /[\u0000-\u001f\u007f/]/.test(n)) throw new AppError("invalid_input", "Invalid script name"); return n; };

export async function listScripts(mailboxId: string) {
  return getDb().select({ name: S.name, active: S.active, size: sql<number>`octet_length(${S.content})::int` }).from(S).where(eq(S.mailboxId, mailboxId)).orderBy(asc(S.name));
}
export async function getScript(mailboxId: string, name: string) {
  return getDb().query.sieveScripts.findFirst({ where: and(eq(S.mailboxId, mailboxId), eq(S.name, name)) });
}

/** Stores a script (after checking it translates); an active script's filters are rebuilt. */
export async function putScript(mailboxId: string, name: string, content: string) {
  validName(name);
  compileSieve(content); // throws SieveError for anything unsupported
  const rules = compileSieve(content);
  const db = getDb();
  const existing = await getScript(mailboxId, name);
  if (!existing) {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(S).where(eq(S.mailboxId, mailboxId)) as [{ n: number }];
    if (n >= MAX_SIEVE_SCRIPTS) throw new AppError("quota_exceeded", `A mailbox can keep at most ${MAX_SIEVE_SCRIPTS} scripts. Delete one you no longer use.`);
  }
  // Replacing the active script: the folders it needs are checked before anything is saved or created, so a refusal
  // leaves the old script, its filters and the folders as they were.
  if (existing?.active) await checkFolderRoom(mailboxId, rules);
  const [row] = await db.insert(S).values({ mailboxId, name, content }).onConflictDoUpdate({ target: [S.mailboxId, S.name], set: { content, updatedAt: new Date() } }).returning();
  if (row!.active) {
    try { await materialize(mailboxId, row!); } catch (e) {
      // Folders filled up meanwhile (another script or app): put the previous script back, its filters still match it.
      if (existing && e instanceof AppError && e.code === "quota_exceeded") await db.update(S).set({ content: existing.content, updatedAt: existing.updatedAt }).where(eq(S.id, existing.id));
      throw e;
    }
  }
  return row!;
}

/** Makes this script the active one ("" turns Sieve off): its rules replace the previous script's filters. */
export async function setActive(mailboxId: string, name: string) {
  const db = getDb();
  const target = name ? await getScript(mailboxId, name) : null;
  if (name && !target) throw new AppError("not_found", "There is no script with that name");
  // Refused before the previous script is turned off, so a script that can't be applied changes nothing.
  if (target) await checkFolderRoom(mailboxId, compileSieve(target.content));
  await db.transaction(async (tx) => {
    await tx.update(S).set({ active: false }).where(and(eq(S.mailboxId, mailboxId), target ? ne(S.id, target.id) : undefined));
    await tx.delete(schema.filters).where(and(eq(schema.filters.mailboxId, mailboxId), sql`${schema.filters.sieveScriptId} is not null`, target ? ne(schema.filters.sieveScriptId, target.id) : undefined));
    if (target) await tx.update(S).set({ active: true }).where(eq(S.id, target.id));
  });
  if (target) await materialize(mailboxId, target);
}

export async function deleteScript(mailboxId: string, name: string) {
  const s = await getScript(mailboxId, name);
  if (!s) throw new AppError("not_found", "There is no script with that name");
  if (s.active) throw new AppError("conflict", "The active script can't be deleted; activate another one (or none) first");
  await getDb().delete(S).where(eq(S.id, s.id));
}

export async function renameScript(mailboxId: string, from: string, to: string) {
  validName(to);
  if (await getScript(mailboxId, to)) throw new AppError("conflict", "A script with the new name already exists");
  const res = await getDb().update(S).set({ name: to, updatedAt: new Date() }).where(and(eq(S.mailboxId, mailboxId), eq(S.name, from))).returning();
  if (!res.length) throw new AppError("not_found", "There is no script with that name");
}

const pathParts = (path: string) => path.split(/[/.]/).map((p) => p.trim()).filter(Boolean);
const folderCapError = (existing: number, missing: number) => new AppError("quota_exceeded",
  `The script files mail into ${missing === 1 ? "a folder that doesn't" : `${missing} folders that don't`} exist, and this mailbox already has ${existing} folders (at most ${MAX_SIEVE_FOLDERS}). Create the folders first or use existing ones.`,
  SIEVE_FOLDER_CAP);

/**
 * Counts the folders the rules' fileinto targets would create and refuses (nothing written yet) when the mailbox
 * would pass MAX_SIEVE_FOLDERS: checked before a script is stored or activated, so a refusal never leaves a script
 * saved without its filters or only some of its folders created.
 */
async function checkFolderRoom(mailboxId: string, rules: SieveRule[]) {
  const paths = [...new Set(rules.flatMap((r) => r.actions.flatMap((a) => (a.type === "fileinto" ? [a.folder] : []))))];
  if (!paths.length) return;
  const rows = await getDb().select({ id: schema.folders.id, parentId: schema.folders.parentId, name: schema.folders.name }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
  const byName = new Map(rows.map((f) => [`${f.parentId ?? ""}\0${f.name.toLowerCase()}`, f.id]));
  const toCreate = new Set<string>();
  for (const path of paths) {
    let parent = "", missing: string | null = null;
    for (const part of pathParts(path)) {
      if (missing === null) {
        const id = byName.get(`${parent}\0${part.toLowerCase()}`);
        if (id) { parent = id; continue; }
        missing = parent;
      }
      missing += `\0${part.toLowerCase()}`;
      toCreate.add(missing);
    }
  }
  if (toCreate.size && rows.length + toCreate.size > MAX_SIEVE_FOLDERS) throw folderCapError(rows.length, toCreate.size);
}

/** Folder for "fileinto": an existing folder by name or path (A/B or A.B), else created under the top level. */
async function folderFor(mailboxId: string, path: string): Promise<string> {
  const db = getDb();
  let parent: string | null = null;
  for (const part of pathParts(path)) {
    const found: { id: string } | undefined = await db.query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), parent ? eq(schema.folders.parentId, parent) : isNull(schema.folders.parentId), sql`lower(${schema.folders.name}) = lower(${part})`), columns: { id: true } });
    if (!found) {
      const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId)) as [{ n: number }];
      if (n >= MAX_SIEVE_FOLDERS) throw folderCapError(n, 1);
    }
    parent = found ? found.id : (await db.insert(schema.folders).values({ mailboxId, parentId: parent, name: part.slice(0, 200), kind: "custom", position: 1000 }).returning({ id: schema.folders.id }))[0]!.id;
  }
  return parent ?? (await folderByKind(db, mailboxId, "inbox")).id;
}

/** Rebuilds the filters of an active script, after the person's own filters. */
async function materialize(mailboxId: string, script: { id: string; content: string }) {
  const db = getDb();
  const rules = compileSieve(script.content);
  const resolved: ReturnType<typeof filterInputSchema.parse>[] = [];
  for (const r of rules) {
    const actions: Action[] = [];
    for (const a of r.actions) actions.push(a.type === "fileinto" ? { type: "move", folderId: await folderFor(mailboxId, a.folder) } : a);
    if (!actions.length && !r.stop) continue;
    // stop with no action: "keep" — a filter needs an action, so it marks nothing but stops (mark_unread keeps it as it arrived).
    const acts = actions.length ? actions : [{ type: "mark_unread" as const }];
    // Spam and Delete aren't allowed with "any" conditions (rules.ts); "any of A, B" is the same as one filter per alternative.
    const split = r.match === "any" && acts.some((a) => a.type === "spam" || a.type === "delete");
    const variants = split ? r.conditions.map((c, i) => ({ name: `${r.name} (${i + 1})`.slice(0, 100), match: "all" as const, conditions: [c] })) : [{ name: r.name, match: r.match, conditions: r.conditions }];
    for (const v of variants) resolved.push(filterInputSchema.parse({ ...v, direction: "incoming", actions: acts, stopProcessing: r.stop }));
  }
  await db.transaction(async (tx) => {
    await tx.delete(schema.filters).where(and(eq(schema.filters.mailboxId, mailboxId), eq(schema.filters.sieveScriptId, script.id)));
    const [{ m }] = await tx.select({ m: max(schema.filters.position) }).from(schema.filters).where(and(eq(schema.filters.mailboxId, mailboxId), eq(schema.filters.direction, "incoming"))) as [{ m: number | null }];
    for (const [i, f] of resolved.entries()) await tx.insert(schema.filters).values({ mailboxId, ...f, position: (m ?? -1) + 1 + i, sieveScriptId: script.id });
  });
  await publish({ type: "folders.changed", mailboxId });
}
