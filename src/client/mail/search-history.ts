/**
 * Recent searches, kept in this browser only: per person and per mailbox, newest first, at most 10.
 * Cleared when the person signs out. Storage can be unavailable (private windows, blocked site data),
 * so every access is guarded and the search box works without it.
 */
const PREFIX = "rm.searchHistory:";
export const MAX_HISTORY = 10;
const key = (userId: string, mailboxId: string) => `${PREFIX}${userId}:${mailboxId}`;

export function loadHistory(userId: string, mailboxId: string): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key(userId, mailboxId)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, MAX_HISTORY) : [];
  } catch { return []; }
}

function save(userId: string, mailboxId: string, list: string[]) {
  try {
    if (list.length) localStorage.setItem(key(userId, mailboxId), JSON.stringify(list));
    else localStorage.removeItem(key(userId, mailboxId));
  } catch { /* storage unavailable */ }
  return list;
}

/** Moves the query to the top (a repeated search isn't listed twice). */
export function addToHistory(userId: string, mailboxId: string, query: string): string[] {
  const q = query.trim().slice(0, 1000);
  if (!q) return loadHistory(userId, mailboxId);
  return save(userId, mailboxId, [q, ...loadHistory(userId, mailboxId).filter((x) => x !== q)].slice(0, MAX_HISTORY));
}

export function removeFromHistory(userId: string, mailboxId: string, query: string): string[] {
  return save(userId, mailboxId, loadHistory(userId, mailboxId).filter((x) => x !== query));
}

export function clearHistory(userId: string, mailboxId: string): string[] {
  return save(userId, mailboxId, []);
}

/** On sign-out: forget every mailbox's searches in this browser, or only one person's (other accounts stay signed in). */
export function clearAllHistory(userId?: string) {
  const prefix = userId ? `${PREFIX}${userId}:` : PREFIX;
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(prefix)) localStorage.removeItem(k);
    }
  } catch { /* storage unavailable */ }
}
