"use client";
/**
 * AI help (server: src/server/mail/ai.ts), shown only when the server has a provider and the organization
 * allows it: a summary and suggested replies in the reader, writing help in the composer.
 * Nothing goes to the AI service until the person presses one of these.
 */
import { useState } from "react";
import { ListChecks, Languages, Sparkles, X } from "lucide-react";
import { ConversationSummaryView, ProposalsView, type ConversationSummary, type Proposals } from "./AiExtras";
import { api } from "../api";
import { t as tr } from "../i18n";
import { askPrompt, errText } from "../apps/dialogs";
import { useMenu } from "./ui";
import { LANGUAGES, TRANSLATE_LANGUAGES } from "../../lib/languages";
import { language } from "../i18n";

const I = { size: 16, strokeWidth: 1.6 } as const;

type Translation = { language: string; subject: string; text: string; cut?: boolean; incomplete?: boolean };

/**
 * onReply: none where the person can't send from this mailbox (no suggested replies then, only the summary).
 * replyToId: the message the suggested replies answer (and onReply replies to), the open one when not given.
 */
export function AiReaderPanel({ mailboxId, messageId, replyToId, onReply, conversationCount = 1, subject = "" }: {
  mailboxId: string; messageId: string; replyToId?: string; onReply?: (text: string) => void;
  /** Messages shown as one conversation: with more than one, Summarize sums up the conversation and cites its messages. */
  conversationCount?: number; subject?: string;
}) {
  const [busy, setBusy] = useState<"summary" | "replies" | "translate" | "actions" | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [thread, setThread] = useState<ConversationSummary | null>(null);
  const [proposals, setProposals] = useState<Proposals | null>(null);
  const findActions = async () => {
    setBusy("actions"); setError(null);
    try { setProposals(await api<Proposals>(`mailboxes/${mailboxId}/messages/${messageId}/ai/actions`, { method: "POST" })); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(null); }
  };
  /** cut: a very long message was only translated in part; incomplete: the answer stopped before the end. */
  const [translation, setTranslation] = useState<Translation | null>(null);
  const myLanguage = LANGUAGES.find((l) => l.code === language())?.name ?? "English";
  const translateTo = async (to: string) => {
    setBusy("translate"); setError(null);
    try { setTranslation(await api<Translation>(`mailboxes/${mailboxId}/messages/${messageId}/ai/translate`, { method: "POST", body: { to } })); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(null); }
  };
  const [replies, setReplies] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (what: "summary" | "replies") => {
    setBusy(what); setError(null);
    try {
      if (what === "summary" && conversationCount > 1) setThread(await api<ConversationSummary>(`mailboxes/${mailboxId}/messages/${messageId}/ai/conversation-summary`, { method: "POST" }));
      else if (what === "summary") setSummary((await api<{ summary: string }>(`mailboxes/${mailboxId}/messages/${messageId}/ai/summary`, { method: "POST" })).summary);
      else setReplies((await api<{ replies: string[] }>(`mailboxes/${mailboxId}/messages/${replyToId ?? messageId}/ai/replies`, { method: "POST" })).replies);
    } catch (e) { setError(errText(e)); }
    finally { setBusy(null); }
  };

  return (
    <div className="ai-panel">
      <div className="ai-actions">
        <Sparkles {...I} aria-hidden />
        <button className="btn" disabled={busy !== null} onClick={() => void run("summary")} title={tr("Sends this conversation to your organization's AI service")}>
          {busy === "summary" ? tr("Summarizing…") : conversationCount > 1 ? tr("Summarize conversation") : tr("Summarize")}
        </button>
        <button className="btn" disabled={busy !== null} onClick={() => void findActions()} title={tr("Sends this message to your organization's AI service")}>
          <ListChecks size={15} strokeWidth={1.6} aria-hidden />{busy === "actions" ? tr("Looking…") : tr("Tasks and dates")}
        </button>
        <button className="btn" disabled={busy !== null} onClick={() => void translateTo(translation?.language ?? myLanguage)} title={tr("Sends this message to your organization's AI service")}>
          <Languages size={15} strokeWidth={1.6} aria-hidden />{busy === "translate" ? tr("Translating…") : tr("Translate")}
        </button>
        {onReply && <button className="btn" disabled={busy !== null} onClick={() => void run("replies")} title={tr("Sends this conversation to your organization's AI service")}>
          {busy === "replies" ? tr("Thinking…") : tr("Suggest replies")}
        </button>}
      </div>
      {error && <div className="ai-error" role="alert">{error}</div>}
      {summary && (
        <div className="ai-summary" aria-live="polite">
          <div className="ai-head"><strong>{tr("Summary")}</strong><span className="muted">{tr("Written by AI. Check important details.")}</span>
            <button className="icon-btn" aria-label={tr("Close")} onClick={() => setSummary(null)}><X size={14} /></button></div>
          <div className="ai-text">{summary}</div>
        </div>
      )}
      {thread && <ConversationSummaryView data={thread} onClose={() => setThread(null)} />}
      {proposals && <ProposalsView data={proposals} subject={subject} onClose={() => setProposals(null)} />}
      {translation && (
        <div className="ai-summary" aria-live="polite">
          <div className="ai-head"><strong>{tr("Translation")}</strong>
            <select className="input ai-lang" aria-label={tr("Translate into")} value={translation.language} disabled={busy !== null} onChange={(e) => void translateTo(e.target.value)}>
              {TRANSLATE_LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
            <span className="muted">{tr("Written by AI. Check important details.")}</span>
            <button className="icon-btn" aria-label={tr("Close")} onClick={() => setTranslation(null)}><X size={14} /></button></div>
          <div className="ai-text"><strong>{translation.subject}</strong>{"\n\n"}{translation.text}</div>
          {translation.incomplete && <div className="muted" role="note">{tr("The translation was cut short. Only the first part is shown.")}</div>}
          {translation.cut && !translation.incomplete && <div className="muted" role="note">{tr("This message is long: only its first part was translated.")}</div>}
        </div>
      )}
      {replies && onReply && (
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
  const menu = useMenu();
  const run = async (action: WriteAction) => {
    let instructions: string | undefined;
    if (action === "draft") {
      instructions = (await askPrompt(tr("What should the email say?"), "", { title: tr("Write with AI"), ok: "Write" }))?.trim();
      if (!instructions) return;
    } else if (!getText().trim()) { onError(tr("Write something first.")); return; }
    setBusy(true);
    try {
      const r = await api<{ text: string }>("ai/write", { body: { action, text: getText(), instructions, mailboxId, replyToMessageId } });
      apply(r.text);
    } catch (e) { onError(errText(e)); }
    finally { setBusy(false); }
  };
  // A menu button, not a <select>: arrowing through a select's options would run each action.
  const actions: [WriteAction, string][] = [
    ["draft", tr("Write a draft for me…")], ["improve", tr("Improve writing")], ["proofread", tr("Fix spelling and grammar")], ["shorter", tr("Make shorter")],
    ["longer", tr("Make longer")], ["formal", tr("More formal")], ["friendly", tr("Friendlier")],
  ];
  return (
    <>
      <button type="button" className="btn" disabled={busy} aria-haspopup="menu" aria-busy={busy} title={tr("Writing help from your organization's AI service")}
        onClick={(e) => menu.openAt(e.currentTarget, actions.map(([v, label]) => ({ label, onClick: () => void run(v) })))}>
        <Sparkles {...I} aria-hidden />{busy ? tr("Writing…") : tr("Write with AI")}
      </button>
      {menu.node}
    </>
  );
}

/** Plain language to a search query ("invoices from Acme last month" → from:acme invoice after:…). */
export async function aiSearchQuery(question: string): Promise<string> {
  return (await api<{ query: string }>("ai/search", { body: { question } })).query;
}
