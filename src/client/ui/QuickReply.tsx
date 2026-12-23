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
import { firstName, hasQuickDrafts, isProtectedMessage, quickReplyHtml, quickReplyPlain, replyAllUseful, setQuickDraft, takeQuickDraft } from "./quick-reply";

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

export function QuickReply({ mailboxId, m, prefs, draftKey, ownAddresses = [], onOpenFull }: {
  mailboxId: string; m: MessageDetail; prefs: Preferences;
  /** What the unsent text is kept under: the conversation (a message on its own: the message), so a newer message arriving keeps it. */
  draftKey: string;
  /** The mailbox's own addresses (primary and aliases): never counted as other people for Reply all. */
  ownAddresses?: string[];
  /** Moves the text into the normal composer as a reply; false when the composer couldn't be opened. */
  onOpenFull: (mode: Mode, text: string) => Promise<boolean> | boolean | void;
}) {
  const toast = useToast();
  const [saved] = useState(() => takeQuickDraft(mailboxId, draftKey, [m.id]));
  const [open, setOpen] = useState(Boolean(saved));
  /** Focus goes into the box only when the person opens it (a restored draft leaves focus and scrolling alone). */
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  const [text, setText] = useState(saved?.text ?? "");
  const [all, setAll] = useState(saved?.all ?? false);
  /** The message the text was started as an answer to (a newer one may have arrived since). */
  const [startedOn, setStartedOn] = useState(saved?.messageId ?? m.id);
  const [prepared, setPrepared] = useState<Record<string, Prepared>>({});
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [emoji, setEmoji] = useState<{ anchor: HTMLElement; start: number; end: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  /** Reply all only means something when it reaches someone besides the sender and me. */
  const many = replyAllUseful(m, ownAddresses);
  const mode: Mode = all && many ? "reply_all" : "reply";
  // Prepared per message and mode: when a newer message arrives the reply answers that one.
  const prep = prepared[`${m.id}:${mode}`];
  const protectedMsg = isProtectedMessage(m);

  // Kept per conversation while the app is open: opening another message and coming back finds it again.
  useEffect(() => { setQuickDraft(mailboxId, draftKey, { text, all, messageId: startedOn }); if (text.trim()) guardUnsent(); }, [mailboxId, draftKey, text, all, startedOn]);

  // The recipients, subject and quoted message, as the server prepares a reply (once per message and mode).
  useEffect(() => {
    if (!open || prep || protectedMsg) return;
    let live = true;
    const k = `${m.id}:${mode}`;
    api<Prepared>(`mailboxes/${mailboxId}/prepare/${m.id}?mode=${mode}`).then(
      (r) => { if (live) setPrepared((p) => ({ ...p, [k]: r })); },
      (e: unknown) => { if (live) toast({ text: errText(e), kind: "error" }); },
    );
    return () => { live = false; };
  }, [open, prep, protectedMsg, mailboxId, m.id, mode, toast]);

  const who = m.direction === "inbound" ? (m.replyTo[0] ?? { name: m.fromName ?? undefined, address: m.fromAddress ?? "" }) : (m.toList[0] ?? { address: m.fromAddress ?? "" });
  const newer = Boolean(text.trim()) && startedOn !== m.id;

  const clear = () => { setText(""); setOpen(false); setStartedOn(m.id); setQuickDraft(mailboxId, draftKey, null); };

  const discard = async () => {
    if (text.trim() && !(await askConfirm(tr("Discard this reply?"), { ok: "Discard", danger: true }))) return;
    clear();
  };

  /** The text moves to the composer; it's only forgotten here once the composer has it. */
  const openFull = async (md: Mode) => {
    if (opening) return;
    setOpening(true);
    const tx = text;
    let ok = false;
    try { ok = (await onOpenFull(md, tx)) !== false; } catch { ok = false; }
    finally { setOpening(false); }
    if (ok) clear();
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
      clear();
      announceSend(mailboxId, r, toast);
    } catch (e) {
      if (e instanceof ApiError && e.code === "offline" && sendBody && queueOfflineSend(mailboxId, sendBody, prep.subject)) {
        clear();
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

  /** The picker closed without a pick (Escape, a click elsewhere): back to the text where the caret was, not to the page (where keys are shortcuts). */
  const closeEmoji = () => {
    const at = emoji;
    setEmoji(null);
    requestAnimationFrame(() => {
      const el = box.current, act = document.activeElement;
      if (!el || !at || (act && act !== document.body && act !== at.anchor)) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(at.start, at.end);
    });
  };

  if (protectedMsg) {
    // Signed or encrypted: written in the full composer, which can sign and encrypt the reply too.
    return (
      <div className="quick-reply">
        <button type="button" className="quick-reply-start" disabled={opening} onClick={() => void openFull("reply")}>
          {tr("Reply in full editor")}
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <div className="quick-reply">
        <button type="button" className="quick-reply-start" onClick={() => { setFocusOnOpen(true); setOpen(true); }}>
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
      {newer && <div className="quick-reply-note muted" role="status">{tr("A newer message arrived; your reply will answer it.")}</div>}
      <textarea ref={box} className="quick-reply-text" value={text} autoFocus={focusOnOpen} rows={4} aria-label={tr("Reply")}
        placeholder={tr("Write your reply…")} onChange={(e) => { if (!text.trim()) setStartedOn(m.id); setText(e.target.value); }}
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
        <button type="button" className="btn btn-ghost" disabled={opening} onClick={() => void openFull(mode)}>
          <Expand size={15} strokeWidth={1.7} />{tr("Open full editor")}
        </button>
        <button type="button" className="icon-btn" title={tr("Discard")} aria-label={tr("Discard")} onClick={() => void discard()}><X size={18} strokeWidth={1.6} /></button>
      </div>
      {emoji && <EmojiPicker anchor={emoji.anchor} onPick={insertEmoji} onClose={closeEmoji} />}
    </div>
  );
}
