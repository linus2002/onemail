import { api } from "../api";

/**
 * A list the server sends a page at a time (?offset=): pages are read until one comes back short, up to `maxPages`.
 * `truncated` says more were left unread (the app then says only the first ones are shown). `counted` picks the rows
 * that make up a page (the notes list adds notes shared with the person to its first page).
 */
export async function fetchPages<T>(path: string, pageSize: number, maxPages: number, counted: (row: T) => boolean = () => true): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 0; page < maxPages; page++) {
    const rows = await api<T[]>(page ? `${path}${sep}offset=${page * pageSize}` : path);
    items.push(...rows);
    if (rows.filter(counted).length < pageSize) return { items, truncated: false };
  }
  return { items, truncated: true };
}
