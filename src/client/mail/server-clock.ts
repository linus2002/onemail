/**
 * The server's clock as seen from this device: "late" (a message still in the Outbox past its send time) is judged by
 * it, not by this device's clock, which may be off. The offset comes from server answers that carry the time
 * (sending-status, a send's state); until one has arrived, the device's own clock is used.
 */
let offsetMs = 0;
const listeners = new Set<() => void>();

/** A server answer's time (ISO). Small differences (network delay) are ignored, so rows don't flicker. */
export function noteServerTime(iso: string): void {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return;
  const next = at - Date.now();
  if (Math.abs(next - offsetMs) < 5000) return;
  offsetMs = next;
  listeners.forEach((l) => l());
}

/** Now, by the server's clock (milliseconds). */
export const serverNow = (): number => Date.now() + offsetMs;

/** Told when the offset changes noticeably (late labels re-check). */
export function onServerClock(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
