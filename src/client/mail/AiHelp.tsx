"use client";
/**
 * AI help (server: src/server/mail/ai.ts), shown only when the server has a provider and the organization
 * allows it: a summary and suggested replies in the reader, writing help in the composer.
 * Nothing goes to the AI service until the person presses one of these.
 */
import { useState } from "react";
import { Sparkles, X } from "lucide-react";
import { api } from "../api";
import { t as tr } from "../i18n";
import { askPrompt } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;

export function AiReaderPanel({ mailboxId, messageId, onReply }: { mailboxId: string; messageId: string; onReply: (text: string) => void }) {
  const [busy, setBusy] = useState<"summary" | "replies" | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [replies, setReplies] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (what: "summary" | "replies") => {
    setBusy(what); setError(null);
    try {
      if (what === "summary") setSummary((await api<{ summary: string }>(`mailboxes/${mailboxId}/messages/${messageId}/ai/summary`, { method: "POST" })).summary);
      else setReplies((await api<{ replies: string[] }>(`mailboxes/${mailboxId}/messages/${messageId}/ai/replies`, { method: "POST" })).replies);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  return (
    <div className="ai-panel">
      <div className="ai-actions">
        <Sparkles {...I} aria-hidden />
        <button className="btn" disabled={busy !== null} onClick={() => void run("summary")} title={tr("Sends this conversation to your organization's AI service")}>
          {busy === "summary" ? tr("Summarizing…") : tr("Summarize")}
        </button>
        <button className="btn" disabled={busy !== null} onClick={() => void run("replies")} title={tr("Sends this conversation to your organization's AI service")}>
          {busy === "replies" ? tr("Thinking…") : tr("Suggest replies")}
        </button>
      </div>
      {error && <div className="ai-error" role="alert">{error}</div>}
      {summary && (
        <div className="ai-summary" aria-live="polite">
          <div className="ai-head"><strong>{tr("Summary")}</strong><span className="muted">{tr("Written by AI. Check important details.")}</span>
            <button className="icon-btn" aria-label={tr("Close")} onClick={() => setSummary(null)}><X size={14} /></button></div>
          <div className="ai-text">{summary}</div>
        </div>
      )}
      {replies && (
        <div className="ai-replies" aria-live="polite">
          {replies.map((r, i) => <button key={i} className="ai-reply" onClick={() => onReply(r)} title={tr("Reply with this text (you can edit it first)")}>{r}</button>)}
          <button className="icon-btn" aria-label={tr("Close")} onClick={() => setReplies(null)}><X size={14} /></button>
        </div>
      )}
    </div>
  );
}

export type WriteAction = "improve" | "shorter" | "longer" | "formal" | "friendly" | "proofread" | "draft";

/** Writing help for the composer. `getText` reads the draft (without the quoted message); `apply` puts the result back. */
export function AiWriteButton({ getText, apply, mailboxId, replyToMessageId, onError }: {
  getText: () => string; apply: (text: string) => void; mailboxId: string; replyToMessageId?: string; onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (action: WriteAction) => {
    let instructions: string | undefined;
    if (action === "draft") {
      instructions = (await askPrompt("What should the email say?", "", { title: "Write with AI", ok: "Write" }))?.trim();
      if (!instructions) return;
    } else if (!getText().trim()) { onError(tr("Write something first.")); return; }
    setBusy(true);
    try {
      const r = await api<{ text: string }>("ai/write", { body: { action, text: getText(), instructions, mailboxId, replyToMessageId } });
      apply(r.text);
    } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <select className="btn" value="" disabled={busy} aria-label={tr("Write with AI")} title={tr("Writing help from your organization's AI service")}
      onChange={(e) => { const v = e.target.value as WriteAction; e.target.value = ""; if (v) void run(v); }}>
      <option value="">{busy ? tr("Writing…") : `✨ ${tr("Write with AI")}`}</option>
      <option value="draft">{tr("Write a draft for me…")}</option>
      <option value="improve">{tr("Improve writing")}</option>
      <option value="proofread">{tr("Fix spelling and grammar")}</option>
      <option value="shorter">{tr("Make shorter")}</option>
      <option value="longer">{tr("Make longer")}</option>
      <option value="formal">{tr("More formal")}</option>
      <option value="friendly">{tr("Friendlier")}</option>
    </select>
  );
}

/** Plain language to a search query ("invoices from Acme last month" → from:acme invoice after:…). */
export async function aiSearchQuery(question: string): Promise<string> {
  return (await api<{ query: string }>("ai/search", { body: { question } })).query;
}
