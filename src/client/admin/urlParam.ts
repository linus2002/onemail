"use client";
/**
 * A sub-view of an admin section kept in the URL (?section=shared&id=…), like the section itself
 * (AdminApp's ?section=): a refresh keeps it, and Back/Forward move between the list and the detail.
 */
import { useCallback } from "react";
import { useSearchParams } from "next/navigation";

export function useUrlParam(name = "id"): [string | null, (value: string | null, opts?: { replace?: boolean }) => void] {
  const value = useSearchParams().get(name);
  const set = useCallback((next: string | null, opts: { replace?: boolean } = {}) => {
    const q = new URLSearchParams(window.location.search);
    if (next === null) q.delete(name); else q.set(name, next);
    if (q.toString() === new URLSearchParams(window.location.search).toString()) return;
    const url = `${window.location.pathname}${q.size ? `?${q}` : ""}`;
    if (opts.replace) window.history.replaceState(null, "", url); else window.history.pushState(null, "", url);
  }, [name]);
  return [value, set];
}
