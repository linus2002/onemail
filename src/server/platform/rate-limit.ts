/**
 * Sliding-window counters kept in this process's memory (one per limit). Each key holds the times of its recent hits.
 *
 * They are per process: several app instances each allow the limit, so set limits with that in mind. A full table
 * forgets its least recently used key, one at a time, rather than being emptied, so flooding it with new keys can't
 * reset everyone else's count.
 */
export class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs: number, private readonly maxKeys = 10_000) {}

  /** Counts a hit for `key`; false (and not counted) when `limit` hits are already inside the window. */
  take(key: string, limit: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.delete(key); // re-inserted below: Map order is least recently used first
    if (recent.length >= limit) { this.hits.set(key, recent); return false; }
    recent.push(now);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value!);
    return true;
  }
}
