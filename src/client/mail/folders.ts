import type { Folder } from "./types";

/** Templates and its subfolders (template categories). */
export function templateFolderIds(folders: Pick<Folder, "id" | "parentId" | "kind">[]): Set<string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out = new Set<string>();
  for (const f of folders) {
    let cur: Pick<Folder, "id" | "parentId" | "kind"> | undefined = f;
    for (let depth = 0; cur && depth < 50; depth++) {
      if (cur.kind === "templates") { out.add(f.id); break; }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  return out;
}

/** Folders that ordinary mail can be moved into: not system-managed ones, not template categories. */
export function mailMoveTargets(folders: Folder[]): Folder[] {
  const tpl = templateFolderIds(folders);
  return folders.filter((f) => !["drafts", "outbox", "templates", "snoozed"].includes(f.kind) && !tpl.has(f.id));
}
