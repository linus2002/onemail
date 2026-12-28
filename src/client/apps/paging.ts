import { api } from "../api";

/**
 * A list the server sends a page at a time (?offset=): pages are read until one comes back short, up to `maxPages`.
 * `truncated` says more were left unread (the app then says only the first ones are shown). `counted` picks the rows
 * that make up a page (the notes list adds notes shared with the person to its first page).
 *
 * The list can change while it's read (a note edited moves to the top, a contact is added or deleted), which shifts
 * every later row by one: a plain offset would then skip a row or show one twice. So each page after the first starts
 * one row early: when that row isn't the last one already read, the list moved and reading starts over (a few times at
 * most); rows are kept once per id whatever happens.
 */
export async function fetchPages<T extends { id: string }>(path: string, pageSize: number, maxPages: number, counted: (row: T) => boolean = () => true, tries = 3): Promise<{ items: T[]; truncated: boolean }> {
  const sep = path.includes("?") ? "&" : "?";
  for (let attempt = 1; ; attempt++) {
    const items = new Map<string, T>();
    let read = 0; // counted rows read so far: where the next page starts
    let lastId: string | null = null;
    let shifted = false;
    for (let page = 0; page < maxPages; page++) {
      const rows = await api<T[]>(page ? `${path}${sep}offset=${read - 1}` : path);
      let own = rows.filter(counted);
      if (page) {
        // The overlap row: the last one of the page before, unless the list moved under us (then start over;
        // the last try reads on, the ids keeping each row once).
        if (own[0]?.id === lastId) own = own.slice(1);
        else if (attempt < tries) { shifted = true; break; }
      }
      for (const r of rows) if (!items.has(r.id)) items.set(r.id, r);
      read += own.length;
      lastId = own.at(-1)?.id ?? lastId;
      // A full page has pageSize counted rows, the overlap row included.
      if (rows.filter(counted).length < pageSize) return { items: [...items.values()], truncated: false };
    }
    if (!shifted) return { items: [...items.values()], truncated: true };
  }
}
