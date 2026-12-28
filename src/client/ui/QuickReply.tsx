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
import { checkBeforeSend } from "../mail/SendWarnings";
import { EmojiPicker } from "./EmojiPicker";
import { firstName, hasQuickDrafts, isProtectedMessage, QUICK_REPLY_HANDOFF, quickReplyHtml, quickReplyPlain, quickReplyTarget, replyAllUseful, setQuickDraft, takeQuickDraft } from "./quick-reply";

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

/** A message's time (ms), as the reader orders them. */
const timeOf = (m: MessageDetail) => Date.parse(m.sentAt ?? m.receivedAt);

/** Who the reply goes to, as shown: names (or addresses) from a To/Cc field. */
const shownRecipients = (field: string) => (field.match(/(?:"[^"]*"|[^,;])+/g) ?? []).map((s) => s.trim()).filter(Boolean)
  .map((s) => (/^"?([^"<]+?)"?\s*</.exec(s)?.[1] ?? s.replace(/[<>]/g, "")).trim());

export function QuickReply({ mailboxId, m, prefs, draftKey, ownAddresses = [], onOpenFull }: {
  mailboxId: string; m: MessageDetail; prefs: Preferences;
  /** What the unsent text is kept under: the conversation in conversation view (so a newer message arriving keeps it), else the message. */
  draftKey: string;
  /** The mailbox's own addresses (primary and aliases): never counted as other people for Reply all. */
  ownAddresses?: string[];
  /** Moves the text into the normal composer as a reply to `messageId`; false when the composer couldn't be opened. */
  onOpenFull: (mode: Mode, text: string, messageId: string) => Promise<boolean> | boolean | void;
}) {
  const toast = useToast();
  const [saved] = useState(() => takeQuickDraft(mailboxId, draftKey, [m.id]));
  const [open, setOpen] = useState(Boolean(saved));
  /** Focus goes into the box only when the person opens it (a restored draft leaves focus and scrolling alone). */
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  const [text, setText] = useState(saved?.text ?? "");
  const [all, setAll] = useState(saved?.all ?? false);
  /** The message the text was started as an answer to, and its time (a newer one may have arrived since). */
  const [startedOn, setStartedOn] = useState<{ id: string; at?: number }>(() => saved?.messageId && saved.messageId !== m.id ? { id: saved.messageId, at: saved.messageAt } : { id: m.id, at: timeOf(m) });
  /** The message the reply answers: a newer one than the text was begun on takes over; otherwise the one it was begun on. */
  const target = quickReplyTarget(startedOn, { id: m.id, at: timeOf(m) }, Boolean(text.trim()));
  const [prepared, setPrepared] = useState<Record<string, Prepared>>({});
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [emoji, setEmoji] = useState<{ anchor: HTMLElement; start: number; end: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const startBtn = useRef<HTMLButtonElement>(null);
  /** Closing the box (Escape, Discard, sent, moved to the composer) puts focus back on "Reply to …", not on the page, where keys are shortcuts. */
  const refocus = useRef(false);
  /** Reply all only means something when it reaches someone besides the sender and me. */
  const many = replyAllUseful(m, ownAddresses);
  const mode: Mode = all && many ? "reply_all" : "reply";
  // Prepared per message and mode: when a newer message arrives the reply answers that one.
  const prep = prepared[`${target.id}:${mode}`];
  const protectedMsg = isProtectedMessage(m);

  // Kept per conversation while the app is open: opening another message and coming back finds it again.
  useEffect(() => { setQuickDraft(mailboxId, draftKey, { text, all, messageId: startedOn.id, messageAt: startedOn.at }); if (text.trim()) guardUnsent(); }, [mailboxId, draftKey, text, all, startedOn]);

  // The recipients, subject and quoted message, as the server prepares a reply (once per message and mode).
  useEffect(() => {
    if (!open || prep || protectedMsg) return;
    let live = true;
    const id = target.id, k = `${id}:${mode}`;
    api<Prepared>(`mailboxes/${mailboxId}/prepare/${id}?mode=${mode}`).then(
      (r) => { if (live) setPrepared((p) => ({ ...p, [k]: r })); },
      (e: unknown) => {
        if (!live) return;
        // The message the text was begun on is gone (deleted, moved): the reply answers the one shown instead.
        if (id !== m.id) setStartedOn({ id: m.id, at: timeOf(m) });
        else toast({ text: errText(e), kind: "error" });
      },
    );
    return () => { live = false; };
  }, [open, prep, protectedMsg, mailboxId, m, target.id, mode, toast]);

  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    const id = requestAnimationFrame(() => {
      // Only when focus went nowhere (the box it was in is gone); the composer it moved to keeps it.
      const act = document.activeElement;
      if (!act || act === document.body || !act.isConnected) startBtn.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  const who = m.direction === "inbound" ? (m.replyTo[0] ?? { name: m.fromName ?? undefined, address: m.fromAddress ?? "" }) : (m.toList[0] ?? { address: m.fromAddress ?? "" });
  const newer = target.newer;

  /**
   * One send key per reply text: pressing Send again after an error (an answer lost on the way back) repeats the same
   * send, which the server answers as already sent instead of sending it twice. A changed text (or reply mode) is a new send.
   */
  const sendKey = useRef<{ text: string; key: string } | null>(null);
  const close = () => { refocus.current = true; setOpen(false); };
  const clear = () => { setText(""); close(); setStartedOn({ id: m.id, at: timeOf(m) }); setQuickDraft(mailboxId, draftKey, null); };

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
    try { ok = (await onOpenFull(md, tx, target.id)) !== false; } catch { ok = false; }
    finally { setOpening(false); }
    if (ok) clear();
  };

  const send = async () => {
    if (busy || !text.trim()) return;
    if (!prep) { toast({ text: tr("The reply is still being prepared. Try again in a moment."), kind: "error" }); return; }
    setBusy(true);
    // The same checks as the composer (Settings → Compose): a mentioned attachment can't be added here.
    if (!(await checkBeforeSend({ to: prep.to, cc: prep.cc, bcc: "", subject: prep.subject, text, attachments: 0, replyAll: mode === "reply_all" }, prefs))) { setBusy(false); return; }
    let sendBody: Record<string, unknown> | null = null;
    try {
      // The same signature, quote and threading the composer would use.
      const sig = await loadReplySignature(mailboxId, prep.from).catch(() => undefined);
      const plain = prefs.compose.editor === "plain";
      const below = prefs.compose.signaturePlacement === "below_quote";
      const html = plain
        ? quickReplyPlain({ text, quote: htmlToPlain(prep.html), signature: sig ? htmlToPlain(sig.html).trim() : null, signatureBelowQuote: below })
        : quickReplyHtml({ text, quote: prep.html, signature: sig?.html, signatureBelowQuote: below });
      const what = `${mode}\n${target.id}\n${text}`;
      if (sendKey.current?.text !== what) sendKey.current = { text: what, key: crypto.randomUUID() };
      sendBody = { message: { from: prep.from, to: prep.to, cc: prep.cc, bcc: "", subject: prep.subject, html, plainText: plain, inReplyToMessageId: prep.inReplyToMessageId ?? target.id, replyMode: mode }, sendKey: sendKey.current.key };
      const r = await api<{ messageId: string; sendAt: string }>(`mailboxes/${mailboxId}/send`, { body: sendBody });
      sendKey.current = null;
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

  // r / a pressed in the mail app while this box has text: the text goes to the full composer (one reply, not two).
  const handOff = useRef<(md: Mode) => boolean>(() => false);
  useEffect(() => { handOff.current = (md) => { if (!text.trim() || protectedMsg) return false; void openFull(md); return true; }; });
  useEffect(() => {
    const on = (e: Event) => { if (handOff.current((e as CustomEvent<{ mode: Mode }>).detail.mode)) e.preventDefault(); };
    window.addEventListener(QUICK_REPLY_HANDOFF, on);
    return () => window.removeEventListener(QUICK_REPLY_HANDOFF, on);
  }, []);

  if (protectedMsg) {
    // Signed or encrypted: written in the full composer, which can sign and encrypt the reply too.
    return (
      <div className="quick-reply">
        <button ref={startBtn} type="button" className="quick-reply-start" disabled={opening} onClick={() => void openFull("reply")}>
          {tr("Reply in full editor")}
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <div className="quick-reply">
        <button ref={startBtn} type="button" className="quick-reply-start" onClick={() => { setFocusOnOpen(true); setOpen(true); }}>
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
      <textarea ref={box} className="quick-reply-text" dir="auto" value={text} autoFocus={focusOnOpen} rows={4} aria-label={tr("Reply")}
        placeholder={tr("Write your reply…")} onChange={(e) => { if (!text.trim()) setStartedOn({ id: m.id, at: timeOf(m) }); setText(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); }
          else if (e.key === "Escape" && !text.trim()) { e.preventDefault(); close(); }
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
