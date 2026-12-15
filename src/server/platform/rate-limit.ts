/**
 * Sliding-window counters kept in this process's memory (one per limit). Each key holds the times of its recent hits.
 *
 * They are per process: several app instances each allow the limit, so set limits with that in mind.
 *
 * A key is only forgotten once its window has passed, never to make room: keys are often chosen by the caller (a
 * booking page, a link), so evicting a live key to make room would let someone flood the table with new keys and
 * reset a chosen key's count. When the table is full of live keys, new keys share one overflow counter (with
 * OVERFLOW_FACTOR times the limit) until room frees up: a flood slows new visitors for a while, but can't undo
 * anyone's limit.
 */
const OVERFLOW = "\u0000overflow";
const OVERFLOW_FACTOR = 10;

export class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs: number, private readonly maxKeys = 10_000) {}

  /** Counts a hit for `key`; false (and not counted) when `limit` hits are already inside the window. */
  take(key: string, limit: number, now = Date.now()): boolean {
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) {
      this.prune(now);
      if (this.hits.size >= this.maxKeys) { key = OVERFLOW; limit *= OVERFLOW_FACTOR; }
    }
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.delete(key); // re-inserted below: Map order is least recently used first
    if (recent.length >= limit) { this.hits.set(key, recent); return false; }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  /** Forgets keys whose newest hit is outside the window, least recently used first (they come first in the Map). */
  private prune(now: number) {
    for (const [k, times] of this.hits) {
      if (now - (times[times.length - 1] ?? 0) < this.windowMs) break; // everything after this was used more recently
      this.hits.delete(k);
    }
  }

  /** Keys currently tracked (for tests). */
  get size() { return this.hits.size; }
}
