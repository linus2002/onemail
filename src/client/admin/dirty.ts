"use client";
/**
 * Unsaved changes in the admin console. A section (or a form inside it) calls useAdminDirty(isDirty);
 * switching sections, going back from a detail view or leaving the page first asks before those edits are lost.
 */
import { useEffect, useId } from "react";
import { askConfirm } from "../apps/dialogs";
import { t } from "../i18n";

const dirty = new Set<string>();

/** Registers this component's unsaved state for as long as it is mounted. */
export function useAdminDirty(isDirty: boolean) {
  const id = useId();
  useEffect(() => {
    if (isDirty) dirty.add(id); else dirty.delete(id);
    return () => { dirty.delete(id); };
  }, [id, isDirty]);
}

export const hasUnsavedAdminChanges = () => dirty.size > 0;

/** Resolves true when it's fine to move on: nothing unsaved, or the admin chose to discard it. */
export async function confirmLeave(): Promise<boolean> {
  if (!dirty.size) return true;
  const ok = await askConfirm(t("You have unsaved changes on this page. Leave without saving them?"), { title: t("Discard changes?"), ok: "Discard changes", danger: true });
  if (ok) dirty.clear();
  return ok;
}

/** A form's values as text, for telling whether they changed since it opened (Sets compare by their items). */
export const snapshot = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x instanceof Set ? [...x].sort() : x));
