"use client";
/**
 * The Important smart view (server: mail/important.ts): unread mail ranked by who it's from and how it was sent,
 * without AI. When AI help is on, "Sort with AI" asks the organization's AI service which of the top messages need
 * attention first (only senders, subjects and previews go) and moves those to the top.
 */
import { useState } from "react";
import { Sparkles } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { useToast } from "./ui";
import type { ListItem } from "./types";

/** The chosen messages first, in the AI's order, then the rest as they were. */
export function reorderImportant<T extends { id: string }>(items: T[], chosen: string[]): T[] {
  const picked = chosen.map((id) => items.find((i) => i.id === id)).filter((i): i is T => Boolean(i));
  return [...picked, ...items.filter((i) => !chosen.includes(i.id))];
}

export function ImportantBanner({ mailboxId, items, ai, onOrder }: { mailboxId: string; items: ListItem[]; ai: boolean; onOrder: (items: ListItem[]) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const sortWithAi = async () => {
    setBusy(true);
    try {
      const r = await api<{ ids: string[] }>(`mailboxes/${mailboxId}/ai/important`, { body: { ids: items.slice(0, 30).map((i) => i.id) } });
      onOrder(reorderImportant(items, r.ids));
      toast({ text: r.ids.length ? t("{n} messages moved to the top by AI", { n: r.ids.length }) : t("AI found nothing more urgent here") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <div className="banner" role="note" style={{ margin: "8px 24px", display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
      <span className="muted" style={{ flex: 1, minWidth: 200 }}>{t("Unread mail from people you write to, favourite contacts and colleagues, and mail sent to you directly. Most important first.")}</span>
      {ai && items.length > 1 && (
        <button type="button" className="btn" disabled={busy} aria-busy={busy} onClick={() => void sortWithAi()} title={t("Sends the senders, subjects and previews of these messages to your organization's AI service")}>
          <Sparkles size={15} strokeWidth={1.6} aria-hidden />{busy ? t("Sorting…") : t("Sort with AI")}
        </button>
      )}
    </div>
  );
}
