"use client";
/**
 * Stopgap: notebooks, To-do lists and bookmark collections exist on the server
 * only while something is in them. Names made here but still empty are kept in
 * localStorage per user, so they survive a reload. (A server endpoint for empty
 * containers would make them follow the person across devices.)
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";

let meId: Promise<string> | null = null;
const userId = () => (meId ??= api<{ user: { id: string } }>("me").then((r) => r.user.id).catch(() => { meId = null; return "anon"; }));

function read(key: string): string[] {
  try { const v = JSON.parse(localStorage.getItem(key) ?? "[]"); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
}

/** Returns the saved empty names plus a setter that also writes them to localStorage. */
export function useEmptyNames(kind: "notebooks" | "todo-lists" | "bookmark-collections") {
  const [key, setKey] = useState<string | null>(null);
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void userId().then((id) => { if (!live) return; const k = `relaymail:empty-${kind}:${id}`; setKey(k); setNames(read(k)); });
    return () => { live = false; };
  }, [kind]);
  const update = useCallback((fn: (cur: string[]) => string[]) => {
    setNames((cur) => {
      const next = [...new Set(fn(cur))];
      if (key) { try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage full or blocked */ } }
      return next;
    });
  }, [key]);
  return [names, update] as const;
}
