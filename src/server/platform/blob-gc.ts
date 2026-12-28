/**
 * Blob garbage collection.
 *
 * Blobs are content-addressed and shared: one raw message backs the Sent copy
 * and every local recipient's copy, one attachment may sit in many mailboxes,
 * preserved (deleted) mail and held group messages point at the same raw
 * bytes. So a blob is deleted only when no row references it any more.
 *
 * References are found from the database itself rather than from a fixed
 * list, so a new table that stores blob keys is covered without changes here:
 * every text column whose name contains "key" or "blob" (raw_blob_key,
 * blob_key, zip_blob_key, photo_key ...) and every JSON column (organization
 * branding logoKey, domains' BIMI logoKey, pending job payloads ...), except a
 * few large message columns that only ever hold addresses and headers.
 *
 *  - releaseBlobs(keys): after rows are permanently deleted (retention, the
 *    preserved-mail purge), delete those of their blobs nothing else uses.
 *  - sweepBlobs(): the daily job; deletes every stored blob that nothing
 *    references, which also covers deletions made elsewhere (Trash cleanup,
 *    removed accounts and mailboxes, expired exports).
 *
 * Recently written blobs are never deleted (put() refreshes the time of an
 * existing blob), so a blob stored just before the row that will reference it
 * is inserted is safe.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { numEnv } from "../env";
import { blobStore } from "./storage";

const KEY_RE = /^[a-f0-9]{64}$/;
const IDENT = /^[a-z_][a-z0-9_]*$/;
/** JSON columns that never hold blob keys and are expensive to scan. */
const SKIP_JSON = new Set(["messages.to_list", "messages.cc_list", "messages.bcc_list", "messages.reply_to", "messages.references", "messages.headers", "messages.auth_results", "messages.recall_result", "audit_logs.meta"]);

type RefColumn = { table: string; column: string; json: boolean };
let cached: { at: number; cols: RefColumn[] } | null = null;

async function referenceColumns(): Promise<RefColumn[]> {
  if (cached && Date.now() - cached.at < 3600_000) return cached.cols;
  const { rows } = await getDb().execute<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(sql`
    select c.table_name, c.column_name, c.data_type, c.udt_name
    from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = current_schema() and t.table_type = 'BASE TABLE'
      and ((c.data_type in ('text', 'character varying') or c.udt_name = 'citext') and (c.column_name like '%key%' or c.column_name like '%blob%')
        or c.data_type in ('json', 'jsonb'))`);
  const cols = rows
    .filter((r) => IDENT.test(r.table_name) && IDENT.test(r.column_name))
    .map((r) => ({ table: r.table_name, column: r.column_name, json: r.data_type === "json" || r.data_type === "jsonb" }))
    .filter((c) => !(c.json && SKIP_JSON.has(`${c.table}.${c.column}`)));
  cached = { at: Date.now(), cols };
  return cols;
}

const ident = (c: RefColumn) => sql.raw(`"${c.table}"."${c.column}"`);
const table = (c: RefColumn) => sql.raw(`"${c.table}"`);

/** Which of `keys` are still referenced by some row. */
export async function referencedAmong(keys: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const list = [...new Set(keys.filter((k) => KEY_RE.test(k)))];
  if (!list.length) return out;
  const arr = sql`${`{${list.join(",")}}`}::text[]`;
  for (const c of await referenceColumns()) {
    const q = c.json
      ? sql`select distinct k from ${table(c)}, unnest(${arr}) k where strpos(${ident(c)}::text, k) > 0`
      : sql`select distinct ${ident(c)}::text as k from ${table(c)} where ${ident(c)}::text = any(${arr})`;
    const { rows } = await getDb().execute<{ k: string }>(q);
    for (const r of rows) out.add(r.k);
    if (out.size === list.length) break;
  }
  return out;
}

/** Every blob key referenced anywhere. */
export async function allReferencedKeys(): Promise<Set<string>> {
  const out = new Set<string>();
  for (const c of await referenceColumns()) {
    const q = c.json
      ? sql`select distinct m[1] as k from ${table(c)}, regexp_matches(${ident(c)}::text, '[a-f0-9]{64}', 'g') m where ${ident(c)}::text ~ '[a-f0-9]{64}'`
      : sql`select distinct ${ident(c)}::text as k from ${table(c)} where ${ident(c)}::text ~ '^[a-f0-9]{64}$'`;
    const { rows } = await getDb().execute<{ k: string }>(q);
    for (const r of rows) out.add(r.k);
  }
  return out;
}

const RELEASE_GRACE_MS = 10 * 60_000;

/**
 * Deletes those of `keys` that no row references any more (and that weren't written in the last
 * few minutes). Never throws: a blob left behind is collected by the daily sweep. Returns how many were deleted.
 */
export async function releaseBlobs(keys: (string | null | undefined)[]): Promise<number> {
  const list = [...new Set(keys.filter((k): k is string => typeof k === "string" && KEY_RE.test(k)))];
  if (!list.length) return 0;
  try {
    const store = blobStore();
    const used = await referencedAmong(list);
    let n = 0;
    for (const key of list) {
      if (used.has(key)) continue;
      const at = store.modifiedAt ? await store.modifiedAt(key) : null;
      if (at && Date.now() - at.getTime() < RELEASE_GRACE_MS) continue;
      await store.delete(key);
      n++;
    }
    return n;
  } catch (e) {
    console.error("[blobs] release failed (the daily sweep will retry)", e);
    return 0;
  }
}

/**
 * Deletes every stored blob nothing references and that is older than the grace period
 * (BLOB_GC_GRACE_HOURS, default 24). Off with BLOB_GC=off.
 */
export async function sweepBlobs(opts: { graceMs?: number } = {}): Promise<{ scanned: number; deleted: number }> {
  if (process.env.BLOB_GC === "off") return { scanned: 0, deleted: 0 };
  const store = blobStore();
  if (!store.list) return { scanned: 0, deleted: 0 };
  const graceMs = opts.graceMs ?? numEnv("BLOB_GC_GRACE_HOURS", 24, { min: 1 }) * 3600_000;
  const startedAt = Date.now();
  // References are read first: a blob written after this point is younger than the grace period anyway.
  const used = await allReferencedKeys();
  let scanned = 0, deleted = 0;
  let batch: string[] = [];
  const flush = async () => {
    // Re-check just before deleting (a key may have been referenced since the scan), a batch at a time.
    const now = await referencedAmong(batch);
    for (const key of batch) {
      if (now.has(key)) continue;
      const at = store.modifiedAt ? await store.modifiedAt(key) : null;
      if (at && Date.now() - at.getTime() < graceMs) continue;
      await store.delete(key);
      deleted++;
    }
    batch = [];
  };
  for await (const b of store.list()) {
    scanned++;
    if (used.has(b.key) || startedAt - b.modifiedAt.getTime() < graceMs) continue;
    batch.push(b.key);
    if (batch.length >= 500) await flush();
  }
  if (batch.length) await flush();
  return { scanned, deleted };
}
