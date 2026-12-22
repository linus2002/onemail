"use client";
/** A small reply box at the end of an open message: write, send, or carry on in the full composer. */
import { useEffect, useRef, useState } from "react";
import { Expand, Send, Smile, X } from "lucide-react";
import { api, ApiError, registerUnsavedWork } from "../api";
import { askConfirm, errText } from "../apps/dialogs";
import { t as tr } from "../i18n";
import { queueOfflineSend } from "../pwa";
import { announceSend, htmlToPlain, loadReplySignature } from "../mail/Composer";
import type { MessageDetail, Preferences } from "../mail/types";
import { useToast } from "../mail/ui";
import { EmojiPicker } from "./EmojiPicker";
import { firstName, getQuickDraft, hasQuickDrafts, quickReplyHtml, quickReplyPlain, setQuickDraft } from "./quick-reply";

type Mode = "reply" | "reply_all";
type Prepared = { from: string; to: string; cc: string; subject: string; html: string; inReplyToMessageId?: string };

// Leaving the page (or the session expiring) asks first while a quick reply has text that wasn't sent.
let guarded = false;
function guardUnsent() {
  if (guarded || typeof window === "undefined") return;
  guarded = true;
  registerUnsavedWork(hasQuickDrafts, "mail");
  window.addEventListener("beforeunload", (e) => { if (hasQuickDrafts()) { e.preventDefault(); e.returnValue = ""; } });
}

/** Who the reply goes to, as shown: names (or addresses) from a To/Cc field. */
const shownRecipients = (field: string) => (field.match(/(?:"[^"]*"|[^,;])+/g) ?? []).map((s) => s.trim()).filter(Boolean)
  .map((s) => (/^"?([^"<]+?)"?\s*</.exec(s)?.[1] ?? s.replace(/[<>]/g, "")).trim());

export function QuickReply({ mailboxId, m, prefs, onOpenFull }: {
  mailboxId: string; m: MessageDetail; prefs: Preferences;
  /** Moves the text into the normal composer as a reply. */
  onOpenFull: (mode: Mode, text: string) => void;
}) {
  const toast = useToast();
  const saved = getQuickDraft(mailboxId, m.id);
  const [open, setOpen] = useState(Boolean(saved));
  const [text, setText] = useState(saved?.text ?? "");
  const [all, setAll] = useState(saved?.all ?? false);
  const [prepared, setPrepared] = useState<Partial<Record<Mode, Prepared>>>({});
  const [busy, setBusy] = useState(false);
  const [emoji, setEmoji] = useState<{ anchor: HTMLElement; start: number; end: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const mode: Mode = all ? "reply_all" : "reply";
  const prep = prepared[mode];

  // Kept per message while the app is open: opening another message and coming back finds it again.
  useEffect(() => { setQuickDraft(mailboxId, m.id, { text, all }); if (text.trim()) guardUnsent(); }, [mailboxId, m.id, text, all]);

  // The recipients, subject and quoted message, as the server prepares a reply (once per mode).
  useEffect(() => {
    if (!open || prep) return;
    let live = true;
    api<Prepared>(`mailboxes/${mailboxId}/prepare/${m.id}?mode=${mode}`).then(
      (r) => { if (live) setPrepared((p) => ({ ...p, [mode]: r })); },
      (e: unknown) => { if (live) toast({ text: errText(e), kind: "error" }); },
    );
    return () => { live = false; };
  }, [open, prep, mailboxId, m.id, mode, toast]);

  const who = m.direction === "inbound" ? (m.replyTo[0] ?? { name: m.fromName ?? undefined, address: m.fromAddress ?? "" }) : (m.toList[0] ?? { address: m.fromAddress ?? "" });
  /** Reply all only means something with more than one other person on the message. */
  const many = m.toList.length + m.ccList.length > 1;

  const discard = async () => {
    if (text.trim() && !(await askConfirm(tr("Discard this reply?"), { ok: "Discard", danger: true }))) return;
    setText("");
    setOpen(false);
  };

  const send = async () => {
    if (busy || !text.trim()) return;
    if (!prep) { toast({ text: tr("The reply is still being prepared. Try again in a moment."), kind: "error" }); return; }
    setBusy(true);
    let sendBody: Record<string, unknown> | null = null;
    try {
      // The same signature, quote and threading the composer would use.
      const sig = await loadReplySignature(mailboxId, prep.from).catch(() => undefined);
      const plain = prefs.compose.editor === "plain";
      const below = prefs.compose.signaturePlacement === "below_quote";
      const html = plain
        ? quickReplyPlain({ text, quote: htmlToPlain(prep.html), signature: sig ? htmlToPlain(sig.html).trim() : null, signatureBelowQuote: below })
        : quickReplyHtml({ text, quote: prep.html, signature: sig?.html, signatureBelowQuote: below });
      sendBody = { message: { from: prep.from, to: prep.to, cc: prep.cc, bcc: "", subject: prep.subject, html, plainText: plain, inReplyToMessageId: prep.inReplyToMessageId ?? m.id, replyMode: mode } };
      const r = await api<{ messageId: string; sendAt: string }>(`mailboxes/${mailboxId}/send`, { body: sendBody });
      setText(""); setOpen(false); setQuickDraft(mailboxId, m.id, null);
      announceSend(mailboxId, r, toast);
    } catch (e) {
      if (e instanceof ApiError && e.code === "offline" && sendBody && queueOfflineSend(mailboxId, sendBody, prep.subject)) {
        setText(""); setOpen(false); setQuickDraft(mailboxId, m.id, null);
        toast({ text: tr("You're offline. It will be sent when you're back online.") });
        return;
      }
      toast({ text: e instanceof ApiError ? errText(e) : tr("Could not send"), kind: "error" });
    } finally { setBusy(false); }
  };

  const insertEmoji = (e: string) => {
    const el = box.current;
    const at = emoji;
    setEmoji(null);
    if (!el) return;
    el.focus();
    if (at) el.setSelectionRange(at.start, at.end);
    // insertText keeps the browser's undo history; where it isn't supported the text is put in directly.
    if (!document.execCommand("insertText", false, e)) {
      const s = el.selectionStart, en = el.selectionEnd;
      setText(el.value.slice(0, s) + e + el.value.slice(en));
      requestAnimationFrame(() => el.setSelectionRange(s + e.length, s + e.length));
    }
  };

  if (!open) {
    return (
      <div className="quick-reply">
        <button type="button" className="quick-reply-start" onClick={() => setOpen(true)}>
          {tr("Reply to {name}…", { name: firstName(who.name, who.address) })}
        </button>
      </div>
    );
  }
  const recipients = prep ? [...shownRecipients(prep.to), ...shownRecipients(prep.cc)] : [];
  return (
    <div className="quick-reply open" role="group" aria-label={tr("Quick reply")}>
      <div className="quick-reply-to muted">
        {tr("To:")} {prep ? recipients.join(", ") || "—" : tr("Loading…")}
      </div>
      <textarea ref={box} className="quick-reply-text" value={text} autoFocus rows={4} aria-label={tr("Reply")}
        placeholder={tr("Write your reply…")} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); }
          else if (e.key === "Escape" && !text.trim()) { e.preventDefault(); setOpen(false); }
        }} />
      <div className="quick-reply-bar">
        <button type="button" className="btn btn-primary" disabled={busy || !text.trim() || !prep} onClick={() => void send()} title={tr("Send (Ctrl+Enter)")}>
          <Send size={15} strokeWidth={1.7} />{busy ? tr("Sending…") : tr("Send")}
        </button>
        {many && (
          <label className="row quick-reply-all">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {tr("Reply all")}
          </label>
        )}
        <button type="button" className="icon-btn" title={tr("Insert emoji")} aria-label={tr("Insert emoji")} aria-haspopup="dialog" aria-expanded={Boolean(emoji)}
          onClick={(e) => { const anchor = e.currentTarget, el = box.current; setEmoji((cur) => (cur ? null : { anchor, start: el?.selectionStart ?? text.length, end: el?.selectionEnd ?? text.length })); }}>
          <Smile size={18} strokeWidth={1.6} />
        </button>
        <span className="tb-spacer" />
        <button type="button" className="btn btn-ghost" onClick={() => { const tx = text; setQuickDraft(mailboxId, m.id, null); setText(""); setOpen(false); onOpenFull(mode, tx); }}>
          <Expand size={15} strokeWidth={1.7} />{tr("Open full editor")}
        </button>
        <button type="button" className="icon-btn" title={tr("Discard")} aria-label={tr("Discard")} onClick={() => void discard()}><X size={18} strokeWidth={1.6} /></button>
      </div>
      {emoji && <EmojiPicker anchor={emoji.anchor} onPick={insertEmoji} onClose={() => setEmoji(null)} />}
    </div>
  );
}
