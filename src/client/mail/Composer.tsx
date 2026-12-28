"use client";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t as tr } from "../i18n";
import { queueOfflineSend } from "../pwa";
import {
  AlignCenter, AlignLeft, AlignRight, Baseline, Bold, CalendarClock, FileText, Highlighter, Paintbrush, PilcrowLeft, PilcrowRight, Subscript, Superscript, Image as ImageIcon, IndentDecrease, IndentIncrease, Italic, Link2,
  List, ListOrdered, Minus, MoreHorizontal, Smile, Paperclip, Quote, Redo2, RemoveFormatting, Strikethrough, Table, Underline, Undo2, Users, X, Building2, Copy, TextQuote,
} from "lucide-react";

const I = { size: 18, strokeWidth: 1.6 } as const;
import { api, ApiError, hasUnsavedWork, registerUnsavedWork } from "../api";
import { MailMergeDialog } from "./MailMerge";
import { askConfirm, askPrompt, errText } from "../apps/dialogs";
import { formatSize, type Folder, type Preferences } from "./types";
import { useToast } from "./ui";
import { fmt as fmtDate, fromInput, toInput, zone } from "../time";
import { noteServerTime } from "./server-clock";
import { templateFolderIds } from "./folders";
import { AiWriteButton } from "./AiHelp";
import { checkBeforeSend } from "./SendWarnings";
import { loadSnippets, matchSnippets, snippetPreview, SnippetMenu, type Snippet } from "./Snippets";
import { plainQuoteOf, plainSignatureAt, plainSignatureBlock, withPlainSignature } from "./plain-signature";
import { fillPersonalSignature, loadSignatureProfile } from "./personal-signature";
import { EmojiPicker } from "../ui/EmojiPicker";

/** The organization signature for a From address: "default" can be changed, "locked" is shown read-only, "auto" is added unseen. */
type OrgSig = { templateId: string; name: string; mode: "default" | "auto" | "locked"; html: string } | null;
const fetchOrgSig = (mailboxId: string, from: string, reply: boolean) =>
  api<OrgSig>(`mailboxes/${mailboxId}/org-signature?from=${encodeURIComponent(from)}${reply ? "&reply=1" : ""}`).catch(() => null);
type SignatureItem = { id: string; name: string; html: string; defaultForNew: string[]; defaultForReply: string[] };
/**
 * The signature a message starts with: the person's own default for new messages or replies from `from` (its
 * {{fields}} filled in), otherwise the organization's changeable one. Shared with the reader's quick reply.
 */
export function defaultSignature(list: SignatureItem[], org: OrgSig, profile: Awaited<ReturnType<typeof loadSignatureProfile>>, from: string, reply: boolean): { html: string } | undefined {
  const own = list.find((s) => (reply ? s.defaultForReply : s.defaultForNew).includes(from));
  return own ? { html: fillPersonalSignature(own.html, profile, from) } : org?.mode === "default" ? { html: org.html } : undefined;
}
/** Loads what defaultSignature needs (for a reply from `from`); undefined when there's none or it can't be loaded. */
export async function loadReplySignature(mailboxId: string, from: string): Promise<{ html: string } | undefined> {
  const [list, org, profile] = await Promise.all([api<SignatureItem[]>("signatures").catch(() => [] as SignatureItem[]), fetchOrgSig(mailboxId, from, true), loadSignatureProfile()]);
  return defaultSignature(list, org, profile, from, true);
}
export type SendResult = { messageId: string; sendAt: string; undoSeconds?: number };
/** Seconds until a message just sent goes out, as the server counts them (this device's clock may be off). */
export function secondsUntilSend(r: SendResult): number {
  return r.undoSeconds ?? Math.max(0, Math.round((new Date(r.sendAt).getTime() - Date.now()) / 1000));
}
/** Follow-ups still watching a send: stopped when the mail app goes away (stopFollowingSends). */
const followers = new Set<AbortController>();
export function stopFollowingSends() {
  for (const c of followers) c.abort();
  followers.clear();
}
/**
 * After a send that goes out now: the countdown with Undo while the undo-send delay runs, then "Sending…" until it has
 * really gone ("Message sent"). Still in the Outbox well after its time, or held after it (outgoing mail paused, a
 * receiving server putting it off), the sender is told it hasn't gone. Returns a function that stops following it.
 */
export function announceSend(mailboxId: string, r: SendResult, toast: ReturnType<typeof useToast>): () => void {
  const seconds = secondsUntilSend(r);
  const ctl = new AbortController();
  followers.add(ctl);
  ctl.signal.addEventListener("abort", () => { window.clearTimeout(timer); followers.delete(ctl); });
  if (seconds > 0) {
    toast({ text: tr("Sending… ({n}s)", { n: seconds }), ttl: seconds * 1000, action: { label: tr("Undo"), run: () => {
      window.clearTimeout(timer);
      void api(`mailboxes/${mailboxId}/send/${r.messageId}/cancel`, { method: "POST" }).then(() => { ctl.abort(); toast({ text: tr("Sending cancelled — message moved to Drafts") }); }, (e: unknown) => {
        toast({ text: errText(e), kind: "error" });
        if (!ctl.signal.aborted) void followSend(mailboxId, r.messageId, toastReport(toast), ctl.signal).finally(() => followers.delete(ctl));
      });
    } } });
  } else toast({ text: tr("Sending…"), ttl: 3000 });
  const timer = window.setTimeout(() => { void followSend(mailboxId, r.messageId, toastReport(toast), ctl.signal).finally(() => followers.delete(ctl)); }, seconds * 1000);
  return () => ctl.abort();
}
export type SendState = { state: "waiting" | "held" | "sent" | "draft" | "gone"; overdue: boolean; paused?: boolean; deferred?: boolean; serverTime?: string };
/**
 * What followSend found. queued: a passing note (still going); sent, late, held, draft, unknown: where it ended up.
 * draft: back in Drafts (cancelled, or it failed: a notification says why); gone: deleted; unknown: it couldn't be checked.
 */
export type SendOutcome = { kind: "queued" | "sent" | "late" | "held" | "draft" | "gone" | "unknown"; text: string; error?: boolean };
/** The main window's report: toasts, and nothing for "back in Drafts" (the notification says why) or deleted. */
const toastReport = (toast: ReturnType<typeof useToast>) => (o: SendOutcome) => {
  if (o.kind === "draft" || o.kind === "gone") return;
  toast({ text: o.text, kind: o.error ? "error" : undefined, ttl: o.kind === "queued" ? 8000 : undefined });
};
const transient = (e: unknown) => !(e instanceof ApiError) || e.code === "offline" || e.status === 0 || e.status === 429 || e.status >= 500;
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
});
/**
 * Watches a message after its send time until it has gone or is known to be held (a few minutes at most). A failed
 * check (network, server busy) is tried again a few times before giving up. Stops when `signal` is aborted.
 */
export async function followSend(mailboxId: string, messageId: string, report: (o: SendOutcome) => void, signal?: AbortSignal): Promise<void> {
  const started = Date.now();
  let queued = false, failures = 0;
  while (Date.now() - started < 4 * 60_000) {
    if (signal?.aborted) return;
    let s: SendState;
    try {
      s = await api<SendState>(`mailboxes/${mailboxId}/send/${messageId}/state`);
      failures = 0;
    } catch (e) {
      if (signal?.aborted) return;
      if (!transient(e) || ++failures > 3) { report({ kind: "unknown", text: tr("Couldn't check whether it was sent. Look in Sent or the Outbox.") }); return; }
      await pause(2000 * failures, signal);
      continue;
    }
    if (signal?.aborted) return;
    if (s.serverTime) noteServerTime(s.serverTime);
    if (s.state === "sent") { report({ kind: "sent", text: tr("Message sent") }); return; }
    if (s.state === "draft") { report({ kind: "draft", text: tr("Couldn't send it. It is back in Drafts."), error: true }); return; }
    if (s.state === "gone") { report({ kind: "gone", text: tr("This message is no longer in the Outbox.") }); return; }
    if (s.state === "held" && s.paused) { report({ kind: "held", text: tr("Waiting to be sent: outgoing mail is paused by the server."), error: true }); return; }
    if (s.state === "held" && s.deferred) { report({ kind: "held", text: tr("Not delivered yet: the receiving server put it off. It is retried automatically.") }); return; }
    if (s.overdue) { report({ kind: "late", text: tr("Not sent yet. The server's sending service may be stopped."), error: true }); return; }
    if (!queued && Date.now() - started > 4000) { queued = true; report({ kind: "queued", text: tr("Queued to send") }); }
    await pause(Date.now() - started < 30_000 ? 1500 : 5000, signal);
  }
  if (!signal?.aborted) report({ kind: "held", text: tr("Waiting to be sent…") });
}
/** Images of an organization signature are referenced by cid; show them from the server while editing. */
const showSigAssets = (html: string) => html.replace(/src="cid:(sigasset-([0-9a-f-]{36})@relaymail)"/gi, (_m, cid: string, id: string) => `src="/api/signature-assets/${id}" data-cid="${cid}"`);

export interface ComposeInit {
  key: string;
  draftId?: string;
  from: string;
  to?: string; cc?: string; bcc?: string; subject?: string; html?: string;
  inReplyToMessageId?: string; forwardOfMessageId?: string; replyMode?: "reply" | "reply_all" | "forward";
  attachments?: { id: string; filename: string; sizeBytes: number; contentId?: string | null; isInline?: boolean }[];
  plainText?: boolean;
}

interface Props {
  init: ComposeInit;
  mailboxId: string;
  fromAddresses: string[];
  prefs: Preferences;
  onClose: () => void;
  onTitle: (t: string) => void;
  /** Off in the pop-out window itself. */
  canPopOut?: boolean;
  /** Bumped by the parent to close the composer the same way as its Close button (saving the draft first). */
  closeSignal?: number;
  /** AI writing help is available (server set up, organization allows it). */
  ai?: boolean;
  /** After each draft save: the message as saved (with its draft id), to start from should the composer be mounted again. */
  onSaved?: (init: ComposeInit) => void;
  /**
   * Instead of closing at once and offering Undo in a toast: the pop-out window, which would close with its toast, shows
   * the Undo itself. Called for a message that goes out later (undo send delay or a scheduled time).
   */
  onSent?: (r: { messageId: string; sendAt: string; scheduled: boolean; /** When it goes, on this device's clock (counted from the server's answer). */ deadline: number }) => void;
  /**
   * Access to its mailbox was taken away while it was being written: it stays open so the text can be copied, but it
   * can't be saved or sent any more (and isn't moved to another mailbox).
   */
  lost?: boolean;
}

type Upload = {
  id?: string; filename: string; sizeBytes: number; progress: number; error?: string; /** Sent as a download link (large file id), not attached. */ linkId?: string;
  /** Stops an upload still in progress (removing it from the list). */ cancel?: () => void;
  /** Inline images: the cid the message refers to them by. */ contentId?: string | null;
};
/** Toolbar buttons that show whether their formatting is on at the caret. */
const FORMAT_STATES = ["bold", "italic", "underline", "strikeThrough", "subscript", "superscript", "insertUnorderedList", "insertOrderedList", "justifyLeft", "justifyCenter", "justifyRight"] as const;
const ATTACH_LIMIT = 25 * 1024 * 1024;
const LINK_CHUNK = 8 * 1024 * 1024;
const LINK_DAYS = 14;

/** The addresses in a To/Cc/Bcc field (commas inside a quoted name don't split). */
const splitAddresses = (v: string) => (v.match(/(?:"[^"]*"|[^,;])+/g) ?? []).map((s) => s.trim()).filter(Boolean);
/**
 * Entries that aren't a usable address, as typed. The domain may be a single name (user@intranet on an internal
 * mail system); empty labels (user@, user@.com, user@host.) and spaces or brackets are still refused.
 */
export const invalidAddresses = (v: string) => splitAddresses(v).filter((s) => !/^[^\s@<>"]+@[^\s@<>".]+(?:\.[^\s@<>".]+)*$/.test((/<([^>]*)>\s*$/.exec(s)?.[1] ?? s).trim()));

/** An address offered while typing: written to before, a contact, or a colleague or group in the organization. */
export type Suggestion = { address: string; name: string | null; kind?: "recent" | "contact" | "person" | "group" };
/**
 * How a suggestion goes into an address field: the name quoted, without what would end the quotes or the line
 * (as the server's formatAddress does) nor angle brackets, which the fields' own parsing reads as the address.
 */
export const formatRecipient = (s: Suggestion) => {
  const name = (s.name ?? "").replace(/["\\<>\r\n]/g, "").trim();
  return name ? `"${name}" <${s.address}>` : s.address;
};
/** Keys pressed while an input method (Chinese, Japanese, Korean…) is composing belong to it, not to the lists. */
const imeKey = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;
/**
 * The floating suggestion lists and their card sit above the composer and its menus but below dialogs
 * (.modal-back is 60), so a dialog opened while one is showing covers it.
 */
const FLOAT_Z = 59;

/** Initials of a name ("Erica Mari Lopez" → "EL"), or the address's first letter. */
const initialsOf = (s: Suggestion) => {
  const words = (s.name ?? "").replace(/\(.*?\)/g, "").trim().split(/\s+/).filter((w) => /\p{L}|\d/u.test(w));
  return (words.length > 1 ? words[0]!.charAt(0) + words[words.length - 1]!.charAt(0) : (words[0] ?? s.address).charAt(0)).toUpperCase();
};
/** A soft colour per person, the same every time. */
const AVATAR_COLOURS = ["#fbd99f", "#f3e6a2", "#f6b8c9", "#a9c6ef", "#b8e0c2", "#d6c3f2", "#f7c4a5", "#a8dcdc"];
const avatarColour = (key: string) => AVATAR_COLOURS[[...key.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % AVATAR_COLOURS.length]!;
const Avatar = ({ s, big }: { s: Suggestion; big?: boolean }) => (
  <span className={`sug-avatar${big ? " big" : ""}`} aria-hidden style={{ background: avatarColour(s.address) }}>{s.kind === "group" ? <Users size={big ? 40 : 18} /> : initialsOf(s)}</span>
);

/** One row of suggestions: initials, name over address, and a mark for colleagues and groups in the organization. */
function SuggestionRow({ s }: { s: Suggestion }) {
  return (
    <>
      <Avatar s={s} />
      <span className="sug-text">
        {s.name ? <><strong>{s.name}</strong><span className="muted">{s.address}</span></> : <strong>{s.address}</strong>}
      </span>
      {(s.kind === "person" || s.kind === "group") && (
        <span className="sug-org" title={tr(s.kind === "group" ? "Group" : "Colleague")}><Building2 size={16} aria-hidden /><span className="sr-only">{tr(s.kind === "group" ? "Group" : "Colleague")}</span></span>
      )}
    </>
  );
}

const CARD_W = 300, CARD_GAP = 8;
/**
 * Who the highlighted suggestion is, floating beside its row on wide screens. It's placed on the page itself (not in
 * the composer, which would crop it): right of the list, or left of it when there's no room, kept inside the window.
 */
function SuggestionCard({ s, rowId }: { s: Suggestion; rowId: string }) {
  const toast = useToast();
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const card = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const row = document.getElementById(rowId);
      const list = row?.closest<HTMLElement>("[role=listbox]");
      if (!row || !list || window.innerWidth < 900) { setPos(null); return; }
      const l = list.getBoundingClientRect(), r = row.getBoundingClientRect();
      const h = card.current?.offsetHeight ?? 110;
      let left = l.right + CARD_GAP;
      if (left + CARD_W > window.innerWidth - CARD_GAP) left = l.left - CARD_W - CARD_GAP;
      if (left < CARD_GAP) { setPos(null); return; }
      setPos({ left, top: Math.max(CARD_GAP, Math.min(r.top, window.innerHeight - h - CARD_GAP)) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [rowId, s.address]);
  if (typeof document === "undefined") return null;
  return createPortal(
    <div ref={card} className="sug-card" aria-hidden onMouseDown={(e) => e.preventDefault()}
      style={pos ? { left: pos.left, top: pos.top, width: CARD_W, zIndex: FLOAT_Z } : { visibility: "hidden", left: 0, top: 0, width: CARD_W, zIndex: FLOAT_Z }}>
      <Avatar s={s} big />
      <div className="sug-card-text">
        {(s.kind === "person" || s.kind === "group") && <span className="sug-card-tag"><Building2 size={13} />{tr(s.kind === "group" ? "Group" : "Organization")}</span>}
        <strong>{s.name || s.address}</strong>
        <span className="row" style={{ gap: 6 }}>
          <span>{s.address}</span>
          <button type="button" className="btn btn-ghost" style={{ padding: 2 }} tabIndex={-1} title={tr("Copy address")}
            onClick={() => { void navigator.clipboard?.writeText(s.address).then(() => toast({ text: tr("Address copied") }), () => undefined); }}><Copy size={14} /></button>
        </span>
      </div>
    </div>,
    document.body,
  );
}

function RecipientField({ label, value, onChange, autoFocus, showErrors, extra }: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean; showErrors?: boolean; extra?: React.ReactNode }) {
  const [sugs, setSugs] = useState<Suggestion[]>([]);
  const [hi, setHi] = useState(0);
  const [focused, setFocused] = useState(false);
  /** Arrow keys were used on the current suggestions: Tab then takes the highlighted one. */
  const [navigated, setNavigated] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  /** Where the list floats on the page: under the field, or above it when there's more room there. */
  const [listPos, setListPos] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastToken = value.split(/[,;]/).pop()!.trim();
  const listId = useId();
  const errId = useId();
  // Flagged once the person has left the field (or tried to send), not while still typing.
  const bad = !focused || showErrors ? invalidAddresses(value) : [];

  /** What the suggestions shown were found for: until they're for what's typed now, Enter and Tab don't take one. */
  const [sugsFor, setSugsFor] = useState("");
  const fresh = sugsFor === lastToken;
  /** Each lookup's number: an answer is only used while it's the latest and the field still has the focus. */
  const seq = useRef(0);
  const cancelLookup = () => { clearTimeout(timer.current); seq.current++; };

  useEffect(() => {
    clearTimeout(timer.current);
    const mine = ++seq.current;
    if (lastToken.length < 1) { setSugs([]); return; }
    timer.current = setTimeout(() => {
      api<Suggestion[]>(`contacts/suggest?q=${encodeURIComponent(lastToken)}`).then(
        (r) => { if (mine === seq.current && document.activeElement === inputRef.current) { setSugs(r); setSugsFor(lastToken); setHi(0); setNavigated(false); } },
        () => { if (mine === seq.current) setSugs([]); },
      );
    }, 150);
  }, [lastToken]);
  useEffect(() => () => { clearTimeout(timer.current); seq.current++; }, []);

  const pick = (s: Suggestion) => {
    const parts = value.split(/([,;])/);
    parts[parts.length - 1] = ` ${formatRecipient(s)}, `;
    onChange(parts.join("").replace(/^\s+/, ""));
    cancelLookup();
    setSugs([]);
  };

  const open = sugs.length > 0;
  useLayoutEffect(() => {
    if (!open) return; // a stale position isn't shown: the list only renders while open, placed again before paint
    const place = () => {
      const field = inputRef.current?.closest<HTMLElement>(".field");
      const input = inputRef.current;
      if (!field || !input) return;
      const f = field.getBoundingClientRect(), i = input.getBoundingClientRect();
      const width = Math.min(440, window.innerWidth - 16);
      const left = Math.max(8, Math.min(i.left - 12, window.innerWidth - width - 8));
      const below = window.innerHeight - f.bottom - 8, above = f.top - 8;
      setListPos(below >= 220 || below >= above
        ? { left, width, top: f.bottom + 2, maxHeight: Math.min(380, below) }
        : { left, width, bottom: window.innerHeight - f.top + 2, maxHeight: Math.min(380, above) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open]);
  return (
    <div className={`field${bad.length ? " invalid" : ""}`}>
      <label>{label}</label>
      <input
        ref={inputRef} value={value} autoFocus={autoFocus} aria-label={label} autoComplete="off" dir="auto"
        role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId}
        aria-activedescendant={open ? `${listId}-${hi}` : undefined}
        aria-invalid={bad.length > 0 || undefined} aria-describedby={bad.length ? errId : undefined}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setFocused(true)}
        onKeyDown={(e) => {
          if (!sugs.length || imeKey(e)) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setNavigated(true); setHi((h) => Math.min(h + 1, sugs.length - 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setNavigated(true); setHi((h) => Math.max(h - 1, 0)); }
          // Enter (also Ctrl+Enter) takes the suggestion and nothing else: the composer mustn't send as well.
          // While the list is still the one for what was typed before, it waits for the new one.
          if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (fresh) pick(sugs[hi]!); }
          if (e.key === "Tab" && !fresh) setSugs([]);
          else if (e.key === "Tab") {
            // Tab only completes when the person chose a suggestion with the arrows, or is mid-way through typing one;
            // after a complete address it just moves on to the next field.
            const s = sugs[hi]!, tok = lastToken.toLowerCase().replace(/^@+/, "");
            const typingIt = !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(lastToken) && (s.address.toLowerCase().startsWith(tok) || Boolean(s.name?.toLowerCase().startsWith(tok)));
            if (navigated || typingIt) { e.preventDefault(); pick(s); } else setSugs([]);
          }
          if (e.key === "Escape") { e.stopPropagation(); setSugs([]); }
        }}
        onBlur={() => { cancelLookup(); setFocused(false); setTimeout(() => setSugs([]), 150); }}
      />
      {extra || <span />}
      {bad.length > 0 && <div className="field-error error" id={errId}>{tr("Check these addresses: {list}", { list: bad.join(", ") })}</div>}
      {/* Floats on the page (the composer would crop it); while closed it stays here, empty, for aria-controls. */}
      {open && listPos && typeof document !== "undefined" ? createPortal(
        <div className="suggest floating" role="listbox" id={listId} aria-label={label}
          style={{ left: listPos.left, top: listPos.top, bottom: listPos.bottom, width: listPos.width, maxHeight: listPos.maxHeight, zIndex: FLOAT_Z }}>
          {lastToken.startsWith("@") && <div className="sug-head" role="presentation">{tr("People and groups in your organization")}</div>}
          {sugs.map((s, i) => (
            <div key={s.address} role="option" id={`${listId}-${i}`} aria-selected={i === hi} className={i === hi ? "on" : undefined}
              onMouseEnter={() => setHi(i)} onMouseDown={(e) => { e.preventDefault(); pick(s); }}>
              <SuggestionRow s={s} />
            </div>
          ))}
          {sugs[hi] && <SuggestionCard s={sugs[hi]} rowId={`${listId}-${hi}`} />}
        </div>,
        document.body,
      ) : <div role="listbox" id={listId} aria-label={label} hidden />}
    </div>
  );
}

export function Composer({ init, mailboxId, fromAddresses, prefs, onClose, onTitle, canPopOut = true, closeSignal = 0, ai = false, onSaved, onSent, lost = false }: Props) {
  const toast = useToast();
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  // The draft's From as one of the addresses offered (they may differ in case); one no longer offered is still shown as it is.
  const [from, setFrom] = useState(() => fromAddresses.find((a) => a.toLowerCase() === init.from.toLowerCase()) ?? init.from);
  const [orgSig, setOrgSig] = useState<OrgSig>(null);
  const [to, setTo] = useState(init.to ?? "");
  const [cc, setCc] = useState(init.cc ?? "");
  const [bcc, setBcc] = useState(init.bcc ?? "");
  // To, Cc and Subject are always there; Bcc opens from the To line (or always shows, by preference).
  const [showBcc, setShowBcc] = useState(prefs.compose.showCcBcc || Boolean(init.bcc));
  const [subject, setSubject] = useState(init.subject ?? "");
  const [plain, setPlain] = useState(init.plainText ?? prefs.compose.editor === "plain");
  // Set here rather than after mounting, so opening a plain-text message doesn't count as an edit.
  const [plainBody, setPlainBody] = useState(() => ((init.plainText ?? prefs.compose.editor === "plain") && init.html && typeof document !== "undefined" ? htmlToPlain(init.html) : ""));
  /** Plain text: the quoted message as a new reply or forward starts (so a signature below it is never looked for inside it). */
  const [plainQuote] = useState(() => (init.draftId ? null : plainQuoteOf(plainBody)));
  const [priority, setPriority] = useState<"high" | "normal" | "low">("normal");
  const [receipt, setReceipt] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  /** S/MIME (Settings → S/MIME): offered when the From address has a certificate. */
  const [smime, setSmime] = useState({ sign: false, encrypt: false });
  // Confidential mail: recipients read it on Bishnoi through a link, until it expires (mail/confidential.ts).
  const [secret, setSecret] = useState<{ on: boolean; expiresDays: number; passcode: boolean }>({ on: false, expiresDays: 7, passcode: false });
  const [smimeAddresses, setSmimeAddresses] = useState<string[]>([]);
  const [smimeMissing, setSmimeMissing] = useState<string[]>([]);
  useEffect(() => {
    void api<{ certificates: { emails: string[]; notAfter: string }[] }>("me/smime").then((r) => {
      setSmimeAddresses(r.certificates.filter((c) => new Date(c.notAfter) > new Date()).flatMap((c) => c.emails));
    }, () => undefined);
  }, []);
  const canSmime = smimeAddresses.includes(from.toLowerCase());
  // OpenPGP (mail/pgp.ts): offered when the person has a key for the From address.
  const [pgpAddresses, setPgpAddresses] = useState<string[]>([]);
  const [pgp, setPgp] = useState({ sign: false, encrypt: false });
  const [pgpMissing, setPgpMissing] = useState<string[]>([]);
  useEffect(() => { void api<{ keys: { emails: string[] }[] }>("me/pgp").then((r) => setPgpAddresses(r.keys.flatMap((k) => k.emails)), () => undefined); }, []);
  const canPgp = pgpAddresses.includes(from.toLowerCase());
  useEffect(() => {
    if (!pgp.encrypt || !canPgp) { setPgpMissing([]); return; }
    const tm = setTimeout(() => {
      const recipients = `${to},${cc},${bcc}`.split(/[,;]/).map((s) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase()).filter((s) => s.includes("@"));
      void api<{ missing: string[] }>(`mailboxes/${mailboxId}/pgp/readiness`, { body: { from, recipients } }).then((r) => setPgpMissing(r.missing), () => undefined);
    }, 400);
    return () => clearTimeout(tm);
  }, [pgp.encrypt, canPgp, to, cc, bcc, from, mailboxId]);
  // While "Encrypt" is on, say who can't receive encrypted mail (no certificate known for them).
  useEffect(() => {
    if (!smime.encrypt || !canSmime) { setSmimeMissing([]); return; }
    const t = setTimeout(() => {
      const recipients = `${to},${cc},${bcc}`.split(/[,;]/).map((s) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase()).filter((s) => s.includes("@"));
      void api<{ missing: string[] }>(`mailboxes/${mailboxId}/smime/readiness`, { body: { from, recipients } }).then((r) => setSmimeMissing(r.missing), () => undefined);
    }, 400);
    return () => clearTimeout(t);
  }, [smime.encrypt, canSmime, to, cc, bcc, from, mailboxId]);
  /** "Remind me if no reply": days after it goes out (0 = off). */
  const [remindDays, setRemindDays] = useState(0);
  const [uploads, setUploads] = useState<Upload[]>(init.attachments?.map((a) => ({ ...a, progress: 1 })) ?? []);
  const [, setDraftIdState] = useState<string | undefined>(init.draftId);
  // Read through a ref when saving or sending: a save started while another was finishing must use the id
  // that one got back, not the one from an earlier render (that made duplicate and orphan drafts).
  const draftIdRef = useRef(init.draftId);
  const setDraftId = (id: string | undefined) => { draftIdRef.current = id; setDraftIdState(id); };
  const [status, setStatus] = useState<string>("");
  const [busy, setBusy] = useState(false);
  /** A send is in flight (Ctrl+Enter twice, or Enter then a click, must not send twice). */
  const sending = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleAt, setScheduleAt] = useState("");
  const [repeat, setRepeat] = useState<{ freq: "" | "daily" | "weekdays" | "weekly" | "monthly"; end: "never" | "on" | "after"; endsOn: string; count: number | "" }>({ freq: "", end: "never", endsOn: "", count: 5 });
  /** What's wrong with the chosen repetition (it is only sent with a scheduled time). */
  const repeatProblem = (at?: string) => {
    if (!repeat.freq) return null;
    if (repeat.end === "on" && !repeat.endsOn) return tr("Choose the last day it repeats.");
    if (repeat.end === "on" && at && repeat.endsOn < at.slice(0, 10)) return tr("The last day must be on or after the first send.");
    if (repeat.end === "after" && !(Number(repeat.count) >= 2 && Number(repeat.count) <= 500)) return tr("Send it between 2 and 500 times.");
    return null;
  };
  /** Small screens: the less used footer controls are behind "More". */
  const [moreOpen, setMoreOpen] = useState(false);
  const footRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const down = (e: MouseEvent) => { if (!footRef.current?.contains(e.target as Node)) setMoreOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setMoreOpen(false); } };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("mousedown", down); window.removeEventListener("keydown", key, true); };
  }, [moreOpen]);
  /** A send was tried with addresses that aren't valid: flag them in every field. */
  const [showAddrErrors, setShowAddrErrors] = useState(false);
  const [signatures, setSignatures] = useState<{ id: string; name: string; html: string; defaultForNew: string[]; defaultForReply: string[] }[]>([]);
  /** Personal signatures' {{fields}} are filled in from the person's details and the From address they're put in for. */
  const sigProfile = useRef<Awaited<ReturnType<typeof loadSignatureProfile>>>(null);
  const ownSig = (s: { html: string } | undefined, addr: string) => s && { html: fillPersonalSignature(s.html, sigProfile.current, addr) };
  const editor = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);
  const mentionListId = useId();
  /**
   * "@name" typed in the message: colleagues offered at the caret; the one chosen goes in as a link and is added
   * to To. `range` covers the "@" and what follows it, so the choice replaces exactly that. `sugsFor` is the query
   * the suggestions were found for: while it's an earlier one (the answer for what's typed now hasn't come), the
   * list stays in view but Enter and Tab wait.
   */
  const [mention, setMention] = useState<{ query: string; x: number; y: number; caretTop: number; range: Range; sugs: Suggestion[]; sugsFor: string | null; hi: number; /** "#name": snippets offered instead of people. */ snips?: Snippet[] } | null>(null);
  /** The person's snippets, for "#name" (Snippets.tsx). */
  const snippetList = useRef<Snippet[]>([]);
  useEffect(() => { loadSnippets().then((l) => { snippetList.current = l; }, () => undefined); }, []);
  const mentionTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mentionQuery = useRef<string | null>(null);
  /** An input method is composing in the message: what's typed isn't final, so mentions wait for it to finish. */
  const composing = useRef(false);
  const checkMention = useCallback(() => {
    if (composing.current) return;
    const sel = window.getSelection();
    const node = sel?.rangeCount && sel.isCollapsed ? sel.anchorNode : null;
    // Only in plain text of the message, not inside a link (a mention already made, or any other).
    if (!node || node.nodeType !== Node.TEXT_NODE || !editor.current?.contains(node) || node.parentElement?.closest("a")) { mentionQuery.current = null; setMention(null); return; }
    const before = (node.textContent ?? "").slice(0, sel!.anchorOffset);
    const m = /(?:^|[\s(\u00a0])@([^\s@,;<>()]{0,40})$/.exec(before);
    // "#name": the snippets whose name matches, in the same list at the caret (only when some do).
    const h = m ? null : /(?:^|[\s(\u00a0])#([\p{L}\p{N}_.-]{0,40})$/u.exec(before);
    const snips = h ? matchSnippets(snippetList.current, h[1]!) : [];
    if (h && snips.length) {
      const range = document.createRange();
      range.setStart(node, sel!.anchorOffset - h[1]!.length - 1);
      range.setEnd(node, sel!.anchorOffset);
      const box = range.getBoundingClientRect();
      const query = h[1]!;
      clearTimeout(mentionTimer.current);
      mentionQuery.current = null;
      setMention((cur) => ({ query, x: box.left, y: box.bottom + 4, caretTop: box.top, range, sugs: [], sugsFor: query, hi: cur?.snips && cur.query === query ? Math.min(cur.hi, snips.length - 1) : 0, snips }));
      return;
    }
    if (!m) { mentionQuery.current = null; setMention(null); return; }
    const range = document.createRange();
    range.setStart(node, sel!.anchorOffset - m[1]!.length - 1);
    range.setEnd(node, sel!.anchorOffset);
    const box = range.getBoundingClientRect();
    const query = m[1]!;
    setMention((cur) => ({ query, x: box.left, y: box.bottom + 4, caretTop: box.top, range, sugs: cur?.sugs ?? [], sugsFor: cur?.sugsFor ?? null, hi: cur?.query === query ? cur.hi : 0 }));
    if (mentionQuery.current === query) return;
    mentionQuery.current = query;
    clearTimeout(mentionTimer.current);
    mentionTimer.current = setTimeout(() => {
      api<Suggestion[]>(`contacts/suggest?q=${encodeURIComponent("@" + query)}`).then(
        // Only the answer for what's typed now, and only while the message still has the focus.
        (r) => { if (mentionQuery.current === query && document.activeElement === editor.current) setMention((cur) => (cur ? { ...cur, sugs: r, sugsFor: query, hi: 0 } : cur)); },
        () => undefined,
      );
    }, 150);
  }, []);
  useEffect(() => () => { clearTimeout(mentionTimer.current); mentionQuery.current = null; }, []);
  // The list sits at the caret on screen: scrolling the message would leave it behind, so it closes.
  const mentionOpen = mention !== null;
  useEffect(() => {
    if (!mentionOpen) return;
    const close = (e: Event) => { if (!(e.target instanceof Element && e.target.closest(".mention-suggest"))) { mentionQuery.current = null; setMention(null); } };
    // Any caret move (arrows, Page Up, Ctrl+Home, a click, another app's selection) looks again at what's before it.
    const moved = () => { if (document.activeElement === editor.current) checkMention(); };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("selectionchange", moved);
    return () => { window.removeEventListener("scroll", close, true); window.removeEventListener("resize", close); document.removeEventListener("selectionchange", moved); };
  }, [mentionOpen, checkMention]);
  const pickMention = (s: Suggestion) => {
    const m = mention;
    if (!m || !editor.current) return;
    // The "@query" must still be what the range holds (the text may have changed since): else look again instead.
    if (m.range.toString() !== `@${m.query}`) { checkMention(); return; }
    // Put in through the editing commands, like the rest of the composer, so Undo takes the mention back out.
    editor.current.focus();
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(m.range);
    const attr = (v: string) => escapeHtml(v).replace(/"/g, "&quot;");
    document.execCommand("insertHTML", false, `<a href="${attr(`mailto:${s.address}`)}">${escapeHtml(`@${s.name || s.address}`)}</a>&nbsp;`);
    // Mentioned people get the message: added to To unless they're already in To, Cc or Bcc.
    const has = (v: string) => splitAddresses(v).some((a) => (/<([^>]*)>\s*$/.exec(a)?.[1] ?? a).trim().toLowerCase() === s.address.toLowerCase());
    if (!has(to) && !has(cc) && !has(bcc)) setTo((v) => (v.trim() ? `${v.replace(/[\s,;]+$/, "")}, ${formatRecipient(s)}, ` : `${formatRecipient(s)}, `));
    dirty.current = true;
    clearTimeout(mentionTimer.current);
    mentionQuery.current = null;
    setMention(null);
  };
  /** "#name" chosen: the snippet's text in place of what was typed, through the editing commands (Undo takes it out). */
  const pickSnippet = (s: Snippet) => {
    const m = mention;
    if (!m || !editor.current) return;
    if (m.range.toString() !== `#${m.query}`) { checkMention(); return; }
    editor.current.focus();
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(m.range);
    document.execCommand("insertHTML", false, s.html);
    dirty.current = true;
    setMention(null);
  };
  const mentionCount = mention ? (mention.snips ? mention.snips.length : mention.sugs.length) : 0;
  const mentionKeys = (e: React.KeyboardEvent) => {
    if (!mention || !mentionCount || imeKey(e)) return;
    if (mention.snips && (e.key === "Enter" || e.key === "Tab")) { e.preventDefault(); e.stopPropagation(); pickSnippet(mention.snips[mention.hi]!); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setMention({ ...mention, hi: Math.min(mention.hi + 1, mentionCount - 1) }); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setMention({ ...mention, hi: Math.max(mention.hi - 1, 0) }); }
    // A list still for an earlier query waits for the new one rather than putting in someone no longer asked for.
    else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); if (mention.sugsFor === mention.query) pickMention(mention.sugs[mention.hi]!); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); mentionQuery.current = null; setMention(null); }
  };

  const saving = useRef<Promise<unknown> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const [templates, setTemplates] = useState<{ id: string; subject: string; snippet: string; category: string }[] | null>(null);
  // The template menu closes on Esc or a click elsewhere, and arrow keys move through it.
  const tplBox = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!templates) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setTemplates(null); } };
    const down = (e: MouseEvent) => { if (!tplBox.current?.contains(e.target as Node)) setTemplates(null); };
    window.addEventListener("keydown", key);
    window.addEventListener("mousedown", down);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("mousedown", down); };
  }, [templates]);
  const menuKeys = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(tplBox.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]!.focus();
  };
  const savedRange = useRef<Range | null>(null);
  /** Replies only: a forward gets the organization signature like a new message (as the server decides when sending). */
  const isReply = init.replyMode === "reply" || init.replyMode === "reply_all";

  useEffect(() => { onTitle(subject || tr("New message")); }, [subject, onTitle]);

  /** A new automatic signature element (its original HTML is kept, to tell later whether it was edited). */
  const signatureEl = (html: string) => {
    const el = document.createElement("div");
    el.dataset.signature = "1"; el.dataset.auto = "1";
    el.innerHTML = `<br>-- <br>${html}`;
    el.dataset.html = el.innerHTML;
    return el;
  };
  /**
   * Puts a signature in the editor without rewriting it: above the quoted message for replies and forwards
   * (after anything already typed), otherwise at the end. Text typed meanwhile, the caret and undo stay as they are.
   */
  const placeSignature = (root: HTMLElement, el: HTMLElement) => {
    let at: ChildNode | null = null;
    if (init.replyMode && prefs.compose.signaturePlacement !== "below_quote") {
      const kids = Array.from(root.childNodes);
      let i = kids.findIndex((n) => n instanceof Element && (n.matches("blockquote") || n.querySelector("blockquote") !== null));
      if (i >= 0) {
        // Step back over the "On …, … wrote:" / forwarded-message header and the blank lines before it.
        while (i > 0) {
          const prev = kids[i - 1]!, text = prev.textContent ?? "";
          const blank = /^\s*$/.test(text) && !(prev instanceof Element && prev.querySelector("img,table,hr"));
          if (blank || /wrote:\s*$|-{5,} Forwarded message/.test(text)) i--; else break;
        }
        // Nothing written yet: a leading empty line stays above the signature to write on.
        if (i === 0 && kids[0]!.nodeName === "BR" && kids.length > 1) i = 1;
        at = kids[i]!;
      }
    }
    root.insertBefore(el, at);
    // A line above the signature to write on, when nothing is there yet.
    if (at && !el.previousSibling) root.insertBefore(document.createElement("br"), el);
  };
  /** Set before the composer itself changes the plain-text body (default signature), so it doesn't count as an edit. */
  const quietPlain = useRef(false);
  /** Plain text: the signature block this composer put in (so one placed below the quoted message is found again). */
  const plainSig = useRef<string | null>(null);
  /**
   * Plain text: puts the signature ("-- " and the text) in place of the composer's own one (never the quoted
   * message's), or else above the quoted message (replies, unless it goes below) or at the end. An empty
   * signature takes the current one out.
   */
  const putPlainSignature = (body: string, sig: string) => {
    const next = withPlainSignature(body, sig, { aboveQuote: Boolean(init.replyMode) && prefs.compose.signaturePlacement !== "below_quote", own: plainSig.current, quote: plainQuote });
    plainSig.current = plainSignatureBlock(sig) || null;
    return next;
  };
  /** The Signature menu: swaps the signature in the message (or takes it out) instead of adding a second one. */
  const chooseSignature = (value: string) => {
    const s = value === "org" && orgSig ? orgSig : ownSig(signatures.find((x) => x.id === value), from);
    if (value !== "none" && !s) return;
    dirty.current = true;
    if (plain) { const sig = s ? htmlToPlain(s.html).trim() : ""; setPlainBody((cur) => putPlainSignature(cur, sig)); return; }
    const root = editor.current;
    if (!root) return;
    const current = root.querySelector<HTMLElement>("[data-signature]");
    if (!s) { current?.remove(); return; }
    const el = document.createElement("div");
    el.dataset.signature = "1"; // chosen by hand: changing From leaves it alone
    el.innerHTML = `<br>-- <br>${s.html}`;
    if (current) current.replaceWith(el); else placeSignature(root, el);
  };

  useEffect(() => {
    if (editor.current && !plain) {
      const byCid = new Map((init.attachments ?? []).filter((a) => a.contentId).map((a) => [a.contentId!, a.id]));
      editor.current.innerHTML = showSigAssets((init.html ?? "").replace(/src="cid:([^"]+)"/gi, (m, cid: string) =>
        byCid.has(cid) ? `src="/api/mailboxes/${mailboxId}/attachments/${byCid.get(cid)}" data-cid="${cid}"` : m));
    }
    void Promise.all([api<typeof signatures>("signatures").catch(() => [] as typeof signatures), fetchOrgSig(mailboxId, init.from, isReply), loadSignatureProfile()]).then(([list, org, profile]) => {
      setSignatures(list);
      sigProfile.current = profile;
      setOrgSig(org);
      // A personal default wins; otherwise the organization's changeable signature is put in.
      const def = defaultSignature(list, org, profile, init.from, Boolean(init.replyMode));
      const root = editor.current;
      // Not if one is there already (From was changed meanwhile and put its own in).
      if (def && !init.draftId && root && !plain && !root.querySelector("[data-signature]")) placeSignature(root, signatureEl(def.html));
      // Plain text gets the default signature as text (not counted as an edit, like the rich editor's).
      if (def && !init.draftId && plain) {
        const sig = htmlToPlain(def.html).trim();
        quietPlain.current = true;
        setPlainBody((cur) => {
          const next = plainSignatureAt(cur, plainSig.current, plainQuote) >= 0 ? cur : putPlainSignature(cur, sig);
          // Unchanged, the fields effect doesn't run to clear the flag: the next real edit must still count.
          if (next === cur) quietPlain.current = false;
          return next;
        });
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Changing From swaps the automatic signature for that address's default (unless it was edited). */
  function changeFrom(next: string) {
    setFrom(next);
    void fetchOrgSig(mailboxId, next, isReply).then((org) => { setOrgSig(org); swapSignature(next, org); });
  }
  function swapSignature(next: string, org: OrgSig) {
    const root = editor.current;
    if (!root || plain) return;
    if (root.querySelector("[data-signature]:not([data-auto])")) return; // picked from the Signature menu: leave it
    const current = root.querySelector<HTMLElement>('[data-signature][data-auto="1"]');
    if (current && current.dataset.html !== undefined && current.innerHTML !== current.dataset.html) return; // edited by hand: leave it
    const def = ownSig(signatures.find((s) => (init.replyMode ? s.defaultForReply : s.defaultForNew).map((a) => a.toLowerCase()).includes(next.toLowerCase())), next) ?? (org?.mode === "default" ? { html: org.html } : undefined);
    if (current) current.remove();
    if (!def) return;
    placeSignature(root, signatureEl(def.html));
    dirty.current = true;
  }

  /** Writing help (AI) works on what's written above the signature and the quoted message, and replaces only that. */
  const ownNodes = () => {
    const root = editor.current;
    if (!root) return [];
    const nodes: ChildNode[] = [];
    for (const n of Array.from(root.childNodes)) {
      if (n instanceof Element && (n.matches("blockquote,[data-signature]") || n.querySelector("blockquote,[data-signature]"))) break;
      nodes.push(n);
    }
    // The "On …, … wrote:" line and blank lines before the quote stay where they are.
    while (nodes.length && /^\s*$|wrote:\s*$|-{5,} Forwarded message/.test(nodes[nodes.length - 1]!.textContent ?? "")) nodes.pop();
    return nodes;
  };
  const splitPlain = () => {
    const at = plainBody.search(/\n(?:-- \n|On .{4,200} wrote:\n|>)/);
    return at < 0 ? [plainBody, ""] : [plainBody.slice(0, at), plainBody.slice(at)];
  };
  const aiText = () => {
    if (plain) return splitPlain()[0]!;
    const tmp = document.createElement("div");
    ownNodes().forEach((n) => tmp.appendChild(n.cloneNode(true)));
    return htmlToPlain(tmp.innerHTML).trim();
  };
  /**
   * Puts the AI's text in place of the person's own text. In the rich editor it goes through the browser's
   * editing commands (the own-text range is selected and replaced with insertHTML), so Ctrl+Z and the Undo
   * button bring the earlier text back; a toast offers the same.
   */
  const aiApply = (text: string) => {
    dirty.current = true;
    if (plain) {
      const prev = plainBody;
      setPlainBody(text + splitPlain()[1]);
      toast({ text: tr("Text replaced by AI"), action: { label: tr("Undo AI change"), run: () => { setPlainBody(prev); dirty.current = true; } } });
      return;
    }
    const root = editor.current;
    if (!root) return;
    const before = root.innerHTML;
    const old = ownNodes();
    const html = text.split("\n").map((l) => `<div>${escapeHtml(l) || "<br>"}</div>`).join("");
    root.focus();
    const range = document.createRange();
    if (old.length) { range.setStartBefore(old[0]!); range.setEndAfter(old[old.length - 1]!); }
    else { range.setStart(root, 0); range.collapse(true); }
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    if (!document.execCommand("insertHTML", false, html)) {
      // Editing commands unavailable: swap the nodes directly (the toast below still undoes it).
      const holder = document.createElement("div");
      holder.innerHTML = html;
      const at = old.length ? old[0]! : root.firstChild;
      for (const n of Array.from(holder.childNodes)) root.insertBefore(n, at);
      old.forEach((n) => n.remove());
    }
    const after = root.innerHTML;
    toast({ text: tr("Text replaced by AI"), action: { label: tr("Undo AI change"), run: () => {
      const el = editor.current;
      if (!el) return;
      el.focus();
      if (el.innerHTML === after) document.execCommand("undo");
      if (el.innerHTML === after) el.innerHTML = before; // the browser had nothing to undo
      dirty.current = true;
    } } });
  };

  const body = useCallback(() => {
    if (plain) return plainBody;
    // The editor shows inline images via authorized URLs; outgoing HTML references them as cid: parts.
    const tmp = document.createElement("div");
    tmp.innerHTML = editor.current?.innerHTML ?? "";
    tmp.querySelectorAll<HTMLImageElement>("img[data-cid]").forEach((img) => {
      img.setAttribute("src", `cid:${img.dataset.cid}`);
      img.removeAttribute("data-cid");
    });
    return tmp.innerHTML;
  }, [plain, plainBody]);
  const payload = useCallback((extra: Record<string, unknown> = {}) => ({
    draftId: draftIdRef.current, from, to, cc, bcc, subject, html: body(), plainText: plain, priority, requestReadReceipt: receipt,
    attachmentIds: uploads.filter((u) => u.id && !u.linkId).map((u) => u.id!),
    inReplyToMessageId: init.inReplyToMessageId, forwardOfMessageId: init.forwardOfMessageId, replyMode: init.replyMode,
    smime: canSmime && !secret.on ? smime : { sign: false, encrypt: false },
    pgp: canPgp && !secret.on && !(smime.sign || smime.encrypt) ? pgp : { sign: false, encrypt: false },
    confidential: secret.on ? { expiresDays: secret.expiresDays, passcode: secret.passcode } : null, ...extra,
  }), [from, to, cc, bcc, subject, body, plain, priority, receipt, uploads, init, canSmime, smime, secret, canPgp, pgp]);

  /** `html`: the body taken beforehand (when the composer is going away, the editor may be gone by the time this runs). */
  const saveDraft = useCallback(async (manual = false, html?: string) => {
    if (lost) {
      if (manual) toast({ text: tr("You no longer have access to this mailbox, so this message can't be saved. Copy its text before closing it."), kind: "error" });
      return undefined;
    }
    if (saving.current) await saving.current.catch(() => undefined);
    const pl = payload(html !== undefined ? { html } : {});
    const p = api<{ id: string }>(`mailboxes/${mailboxId}/drafts`, { body: pl });
    saving.current = p;
    try {
      const r = await p;
      setDraftId(r.id);
      dirty.current = false;
      // Mounted again later (the tab hidden and shown, the mail view left and come back to), it carries on with this draft.
      onSavedRef.current?.({
        ...init, draftId: r.id, from: pl.from, to: pl.to, cc: pl.cc, bcc: pl.bcc, subject: pl.subject, plainText: pl.plainText,
        html: pl.plainText ? pl.html.split("\n").map(escapeHtml).join("<br>") : pl.html,
        attachments: uploads.filter((u) => u.id && !u.linkId).map((u) => ({ id: u.id!, filename: u.filename, sizeBytes: u.sizeBytes, contentId: u.contentId ?? null, isInline: Boolean(u.contentId) })),
      });
      setStatus(tr("Draft saved {time}", { time: fmtDate(new Date(), "time") }));
      if (manual) toast({ text: tr("Draft saved") });
      return r.id;
    } catch (e) {
      setStatus(tr("Draft not saved: {error}", { error: errText(e) }));
      if (manual) toast({ text: tr("Couldn't save the draft: {error}", { error: errText(e) }), kind: "error" });
      return undefined;
    } finally {
      saving.current = null;
    }
  }, [mailboxId, payload, toast, init, uploads, lost]);

  // Autosave every 5s while there are unsaved changes; not while sending (that would leave a stray draft behind).
  // Nor while it is being discarded.
  const discarding = useRef(false);
  useEffect(() => {
    const t = setInterval(() => { if (dirty.current && !sending.current && !discarding.current) void saveDraft(); }, 5000);
    return () => clearInterval(t);
  }, [saveDraft]);
  // A field changed since the last render (not just mounted, also when effects run twice): there is something to save.
  // The rich editor marks itself through its input event.
  const fieldsSeen = useRef<string | null>(null);
  useEffect(() => {
    // Plain text ↔ rich text counts too: switching back to rich text changes no field, but must be saved.
    const now = JSON.stringify([to, cc, bcc, subject, priority, receipt, plainBody, from, plain]);
    if (quietPlain.current) quietPlain.current = false;
    else if (fieldsSeen.current !== null && fieldsSeen.current !== now) dirty.current = true;
    fieldsSeen.current = now;
  }, [to, cc, bcc, subject, priority, receipt, plainBody, from, plain]);

  /** Something worth keeping that isn't saved yet. */
  const unsaved = useRef<() => boolean>(() => false);
  unsaved.current = () => dirty.current && Boolean(to.trim() || cc.trim() || bcc.trim() || subject.trim() || body().replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim() || uploads.length);
  // An expired session doesn't navigate away from unsaved edits (api.ts), and leaving the page asks first.
  useEffect(() => {
    const off = registerUnsavedWork(() => unsaved.current(), "mail");
    const warn = (e: BeforeUnloadEvent) => { if (hasUnsavedWork()) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => { off(); window.removeEventListener("beforeunload", warn); };
  }, []);
  // Taken off the screen with changes not saved yet (not closed, sent or discarded, which save or clear them first):
  // saved now rather than lost. A layout effect, so the editor is still there to read when its cleanup runs.
  const flushOnUnmount = useRef<() => void>(() => undefined);
  flushOnUnmount.current = () => { if (!sending.current && !closing.current && unsaved.current()) void saveDraft(false, body()); };
  useLayoutEffect(() => () => flushOnUnmount.current(), []);

  async function send(scheduledAt?: string) {
    if (sending.current || discarding.current) return;
    if (lost) { toast({ text: tr("You no longer have access to this mailbox, so this message can't be sent from it."), kind: "error" }); return; }
    // Addresses that can't be delivered to: say which, before anything goes out.
    const bad = [...invalidAddresses(to), ...invalidAddresses(cc), ...invalidAddresses(bcc)];
    if (bad.length) {
      setShowAddrErrors(true);
      if (bad.some((b) => invalidAddresses(bcc).includes(b))) setShowBcc(true);
      toast({ text: tr("Check these addresses: {list}", { list: bad.join(", ") }), kind: "error" });
      return;
    }
    // A repetition only goes with a scheduled time (Schedule or a preset), never with Send now.
    if (!scheduledAt && scheduleOpen && repeat.freq) {
      toast({ text: tr("A repeating message starts at a scheduled time: choose it and click Schedule."), kind: "error" });
      return;
    }
    const problem = scheduledAt ? repeatProblem(scheduledAt) : null;
    if (problem) { toast({ text: problem, kind: "error" }); return; }
    // Attachments still uploading would be left out without a word.
    if (uploads.some((u) => !u.error && (u.progress < 1 || (!u.id && !u.linkId)))) {
      toast({ text: tr("Wait until the attachments finish uploading"), kind: "error" });
      return;
    }
    sending.current = true;
    // Attachments that failed to upload aren't sent: say so first.
    const failed = uploads.filter((u) => u.error);
    if (failed.length && !(await askConfirm(tr("Send without {names}? They couldn't be uploaded.", { names: failed.map((u) => `“${u.filename}”`).join(", ") }), { title: "Some attachments failed", ok: "Send anyway" }))) {
      sending.current = false;
      return;
    }
    // The checks the person has on (Settings → Compose): a forgotten attachment, outside recipients, no subject, Reply all to many.
    if (!(await checkBeforeSend({ to, cc, bcc, subject, text: ownTextOf(body(), plain), attachments: uploads.filter((u) => !u.error && !u.contentId).length, replyAll: init.replyMode === "reply_all" }, prefs, { scheduled: Boolean(scheduledAt) }))) {
      sending.current = false;
      return;
    }
    setBusy(true);
    let sendBody: Record<string, unknown> | null = null;
    // Nothing left to autosave once it is on its way; put back if the send fails.
    const wasDirty = dirty.current;
    try {
      if (saving.current) await saving.current.catch(() => undefined); // its draft id is the one to send
      dirty.current = false;
      sendBody = {
        // One press of Send: if this request reaches the server twice (an answer lost, then the offline queue), it is sent once.
        sendKey: crypto.randomUUID(),
        message: payload(), scheduledAt: scheduledAt ? fromInput(scheduledAt)?.toISOString() : undefined,
        remindIfNoReplyAt: remindDays ? new Date((scheduledAt ? fromInput(scheduledAt)?.getTime() ?? Date.now() : Date.now()) + remindDays * 86400_000).toISOString() : undefined,
        repeat: scheduledAt && repeat.freq ? { freq: repeat.freq, ...(repeat.end === "on" && repeat.endsOn ? { endsOn: repeat.endsOn } : {}), ...(repeat.end === "after" ? { count: Math.min(500, Math.max(2, Math.round(Number(repeat.count) || 2))) } : {}) } : undefined,
      };
      const r = await api<SendResult>(`mailboxes/${mailboxId}/send`, { body: sendBody });
      dirty.current = false;
      const seconds = secondsUntilSend(r);
      if (onSent && (scheduledAt || seconds > 0)) { onSent({ messageId: r.messageId, sendAt: r.sendAt, scheduled: Boolean(scheduledAt), deadline: Date.now() + seconds * 1000 }); return; }
      onClose();
      if (scheduledAt) toast({ text: tr("Scheduled for {when}", { when: fmtDate(fromInput(scheduledAt)) }), action: { label: tr("Cancel"), run: () => void api(`mailboxes/${mailboxId}/send/${r.messageId}/cancel`, { method: "POST" }).then(() => toast({ text: tr("Schedule cancelled — message moved to Drafts") }), (e: unknown) => toast({ text: errText(e), kind: "error" })) } });
      else announceSend(mailboxId, r, toast);
    } catch (e) {
      // No connection: it waits on this device and goes out when the connection is back (MailApp sends it).
      if (e instanceof ApiError && e.code === "offline" && sendBody && queueOfflineSend(mailboxId, sendBody, subject)) {
        dirty.current = false;
        onClose();
        toast({ text: tr("You're offline. It will be sent when you're back online.") });
        return;
      }
      if (wasDirty) dirty.current = true;
      toast({ text: e instanceof ApiError ? errText(e) : tr("Could not send"), kind: "error" });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  /** Over the attachment limit: upload in chunks and put a download link in the message instead. */
  async function uploadLarge(file: File): Promise<Upload | undefined> {
    if (!(await askConfirm(`${tr("“{name}” ({size}) is larger than 25 MB, so it can't be attached.", { name: file.name, size: formatSize(file.size) })}

${tr("Send it as a download link instead? Anyone with the link can download it for {n} days.", { n: LINK_DAYS })}`, { title: "File too large to attach", ok: "Send as a link" }))) return undefined;
    const entry: Upload = { filename: file.name, sizeBytes: file.size, progress: 0, linkId: "pending" };
    // Removing it from the list stops the upload: the chunk in flight is aborted, the link deleted, no card is put in.
    const ctrl = new AbortController();
    entry.cancel = () => ctrl.abort();
    setUploads((u) => [...u, entry]);
    let linkId: string | null = null;
    const dropLink = () => { if (linkId) void api(`mailboxes/${mailboxId}/large-files/${linkId}`, { method: "DELETE" }).catch(() => undefined); };
    try {
      const lf = await api<{ id: string; url: string; expiresAt: string }>(`mailboxes/${mailboxId}/large-files`, { body: { filename: file.name, contentType: file.type || "application/octet-stream", sizeBytes: file.size, expiresInDays: LINK_DAYS } });
      linkId = lf.id;
      if (ctrl.signal.aborted) { dropLink(); return undefined; }
      entry.linkId = lf.id;
      let offset = 0, tries = 0;
      while (offset < file.size) {
        const res = await fetch(`/api/mailboxes/${mailboxId}/large-files/${lf.id}/chunk?offset=${offset}`, { method: "PUT", body: file.slice(offset, offset + LINK_CHUNK), headers: { "Content-Type": "application/octet-stream" }, credentials: "same-origin", signal: ctrl.signal }).catch(() => null);
        if (ctrl.signal.aborted) { dropLink(); return undefined; }
        const data = res ? await res.json().catch(() => null) as { receivedBytes?: number; error?: { message: string } } | null : null;
        if (res?.ok && typeof data?.receivedBytes === "number") { offset = data.receivedBytes; tries = 0; entry.progress = offset / file.size; setUploads((u) => [...u]); continue; }
        if ((!res || res.status >= 500) && ++tries <= 5) { await new Promise((r) => setTimeout(r, 2000 * tries)); if (ctrl.signal.aborted) { dropLink(); return undefined; } continue; }
        throw new Error(data?.error?.message ?? tr("Upload failed"));
      }
      await api(`mailboxes/${mailboxId}/large-files/${lf.id}/finish`, { method: "POST" });
      if (ctrl.signal.aborted) { dropLink(); return undefined; }
      entry.progress = 1;
      entry.cancel = undefined;
      setUploads((u) => [...u]);
      const until = fmtDate(lf.expiresAt, "dayMonth");
      // The link goes above the signature and the quoted message (where the person is writing), not at the very end.
      if (plain) setPlainBody((cur) => {
        const text = `${file.name} (${formatSize(file.size)}): ${lf.url}\n${tr("Download link, available until {date}.", { date: until })}\n`;
        const at = cur.search(/\n(?:-- \n|On .{4,200} wrote:\n|>|-{5,} Forwarded message)/);
        return at < 0 ? `${cur.replace(/\s+$/, "")}\n\n${text}` : `${cur.slice(0, at).replace(/\s+$/, "")}\n\n${text}${cur.slice(at)}`;
      });
      else if (editor.current) {
        const root = editor.current;
        const holder = document.createElement("div");
        holder.innerHTML = `<div data-large-file="${lf.id}" style="border:1px solid #dfe3e8;border-radius:8px;padding:10px 12px;margin:10px 0;max-width:440px;font-family:Arial,sans-serif"><div style="font-weight:600">&#128206; <a href="${escapeHtml(lf.url)}">${escapeHtml(file.name)}</a></div><div style="color:#6b7280;font-size:12px">${formatSize(file.size)} · ${escapeHtml(tr("download link, available until {date}", { date: until }))}</div></div><div><br></div>`;
        const own = ownNodes();
        const before = own.length ? own[own.length - 1]!.nextSibling : root.firstChild;
        for (const n of Array.from(holder.childNodes)) root.insertBefore(n, before);
      }
      dirty.current = true;
      return entry;
    } catch (e) {
      if (ctrl.signal.aborted) { dropLink(); return undefined; }
      entry.error = e instanceof Error ? errText(e) : tr("Upload failed");
      entry.cancel = undefined;
      setUploads((u) => [...u]);
      return undefined;
    }
  }

  function uploadFile(file: File, inline = false): Promise<Upload | undefined> {
    if (!inline && file.size > ATTACH_LIMIT) return uploadLarge(file);
    return new Promise((resolve) => {
      // Inline images are listed too while they upload, so their progress shows (and they can be cancelled).
      const entry: Upload = { filename: inline ? `${file.name} (inline)` : file.name, sizeBytes: file.size, progress: 0 };
      setUploads((u) => [...u, entry]);
      const form = new FormData();
      form.append("file", file);
      if (inline) form.append("inline", "1");
      const xhr = new XMLHttpRequest();
      entry.cancel = () => xhr.abort();
      xhr.open("POST", `/api/mailboxes/${mailboxId}/attachments`);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) { entry.progress = Math.min(0.99, e.loaded / e.total); setUploads((u) => [...u]); } };
      xhr.onload = () => {
        entry.cancel = undefined;
        // A proxy in between can answer with an HTML page (413, 502): that is an error, not a crash that leaves the upload hanging.
        let data: { id?: string; error?: { message?: string } } | null = null;
        try { data = JSON.parse(xhr.responseText || "{}"); } catch { data = null; }
        if (xhr.status >= 300 || !data) {
          entry.error = data?.error?.message ?? tr(xhr.status === 413 ? "The file is too large" : "Upload failed");
          if (inline) toast({ text: `${tr("Image upload failed")}: ${entry.error}`, kind: "error" });
        } else { entry.id = data.id; entry.contentId = (data as { contentId?: string | null }).contentId ?? null; entry.progress = 1; dirty.current = true; }
        setUploads((u) => [...u]);
        resolve(xhr.status < 300 && data ? ({ ...entry, ...(data as object) } as Upload) : undefined);
      };
      xhr.onerror = () => { entry.cancel = undefined; entry.error = tr("Network error"); setUploads((u) => [...u]); resolve(undefined); };
      xhr.onabort = () => resolve(undefined);
      xhr.send(form);
    });
  }

  async function insertImage(file: File) {
    // Where the caret is now: the image goes there when it has uploaded, even if the person kept typing.
    const at = saveSelection();
    const r = (await uploadFile(file, true)) as (Upload & { contentId?: string }) | undefined;
    if (!r) return; // failed (shown in the list with the reason) or cancelled
    if (!r.id || !r.contentId) return toast({ text: tr("Image upload failed"), kind: "error" });
    restoreSelection(at && editor.current?.contains(at.startContainer) ? at : null);
    document.execCommand("insertHTML", false, `<img src="/api/mailboxes/${mailboxId}/attachments/${r.id}" data-cid="${r.contentId}" alt="${file.name.replace(/"/g, "")}" style="max-width:100%">`);
    dirty.current = true;
  }

  /** Lists the Templates folder; remembers where the cursor was so the template lands there. */
  async function openTemplates() {
    if (templates) { setTemplates(null); return; }
    const sel = window.getSelection();
    savedRange.current = sel?.rangeCount && editor.current?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
    try {
      const { folders } = await api<{ folders: { id: string; kind: Folder["kind"]; name: string; parentId: string | null; position: number }[] }>(`mailboxes/${mailboxId}/folders`);
      // Templates first, then its subfolders (categories) by name.
      const ids = templateFolderIds(folders);
      const list = folders.filter((f) => ids.has(f.id)).sort((a, b) => Number(a.kind !== "templates") - Number(b.kind !== "templates") || a.name.localeCompare(b.name));
      const out: { id: string; subject: string; snippet: string; category: string }[] = [];
      for (const f of list) {
        const r = await api<{ items: { id: string; subject: string; snippet: string }[] }>(`mailboxes/${mailboxId}/messages?folderId=${f.id}&conversation=false&limit=100`);
        out.push(...r.items.map((i) => ({ ...i, category: f.kind === "templates" ? "" : f.name })));
      }
      setTemplates(out);
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : tr("Could not load templates"), kind: "error" }); }
  }

  /** The Snippets menu, and where the caret was when it opened. */
  const [snipMenu, setSnipMenu] = useState(false);
  const snipRange = useRef<Range | null>(null);
  const plainRef = useRef<HTMLTextAreaElement>(null);
  const closeSnipMenu = () => setSnipMenu(false);
  const insertSnippet = (sn: Snippet) => {
    setSnipMenu(false);
    dirty.current = true;
    if (plain) {
      const el = plainRef.current;
      const a = el?.selectionStart ?? 0, b = el?.selectionEnd ?? a;
      setPlainBody((cur) => cur.slice(0, a) + sn.text + cur.slice(b));
      requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(a + sn.text.length, a + sn.text.length); });
      return;
    }
    restoreSelection(snipRange.current);
    document.execCommand("insertHTML", false, sn.html);
  };

  async function insertTemplate(id: string) {
    setTemplates(null);
    let t: { subject: string; html: string | null; text: string | null; to: { name?: string; address: string }[]; cc: { name?: string; address: string }[]; bcc: { name?: string; address: string }[];
      attachments: { id: string; filename: string; sizeBytes: number; contentId: string | null; isInline: boolean }[] };
    try { t = await api(`mailboxes/${mailboxId}/templates/${id}/use`, { method: "POST" }); }
    catch (e) { toast({ text: e instanceof ApiError ? errText(e) : tr("Could not insert the template"), kind: "error" }); return; }
    const fmtList = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `"${a.name.replace(/"/g, "")}" <${a.address}>` : a.address)).join(", ");
    if (!subject.trim() && t.subject) setSubject(t.subject);
    if (!to.trim() && t.to.length) setTo(fmtList(t.to));
    if (!cc.trim() && t.cc.length) setCc(fmtList(t.cc));
    if (!bcc.trim() && t.bcc.length) { setBcc(fmtList(t.bcc)); setShowBcc(true); }
    const html = t.html ?? (t.text ?? "").split("\n").map((l) => `<div>${escapeHtml(l) || "<br>"}</div>`).join("");
    if (plain) {
      const text = t.html ? htmlToPlain(t.html) : (t.text ?? "");
      setPlainBody((cur) => (cur ? `${cur.replace(/\s+$/, "")}\n\n${text}` : text));
    } else if (editor.current) {
      const byCid = new Map(t.attachments.filter((a) => a.contentId).map((a) => [a.contentId!, a.id]));
      const shown = showSigAssets(html.replace(/src="cid:([^"]+)"/gi, (m, cid: string) => (byCid.has(cid) ? `src="/api/mailboxes/${mailboxId}/attachments/${byCid.get(cid)}" data-cid="${cid}"` : m)));
      editor.current.focus();
      const sel = window.getSelection();
      if (savedRange.current && sel) { sel.removeAllRanges(); sel.addRange(savedRange.current); }
      else if (sel) { const r = document.createRange(); r.selectNodeContents(editor.current); r.collapse(false); sel.removeAllRanges(); sel.addRange(r); }
      document.execCommand("insertHTML", false, shown);
    }
    // Inline images only make sense in rich text.
    const keep = t.attachments.filter((a) => !(plain && a.isInline));
    setUploads((u) => [...u, ...keep.map((a) => ({ id: a.id, filename: a.isInline ? `${a.filename} (inline)` : a.filename, sizeBytes: a.sizeBytes, progress: 1 }))]);
    dirty.current = true;
    toast({ text: tr("Template inserted") });
  }

  /** Applies a change to the block element(s) (paragraph, div, list item…) the selection is in. */
  function setBlockStyle(apply: (el: HTMLElement) => void) {
    const root = editor.current, sel = window.getSelection();
    if (!root) return;
    root.focus();
    if (!sel?.rangeCount || !root.contains(sel.anchorNode)) return;
    const range = sel.getRangeAt(0);
    const blockOf = (n: Node | null): HTMLElement | null => {
      let el = n instanceof HTMLElement ? n : n?.parentElement ?? null;
      while (el && el !== root && !/^(P|DIV|LI|BLOCKQUOTE|H[1-6]|TD|PRE)$/.test(el.tagName)) el = el.parentElement;
      return el && el !== root ? el : null;
    };
    let blocks = [...root.querySelectorAll<HTMLElement>("p,div,li,blockquote,h1,h2,h3,h4,h5,h6,td,pre")].filter((b) => range.intersectsNode(b) && !b.querySelector("p,div,li,blockquote,td,pre"));
    if (!blocks.length) {
      const b = blockOf(range.startContainer);
      if (b) blocks = [b];
      else { document.execCommand("formatBlock", false, "div"); const nb = blockOf(window.getSelection()?.anchorNode ?? null); if (nb) blocks = [nb]; }
    }
    blocks.forEach(apply);
    dirty.current = true;
  }

  /** Format painter: remember the formatting at the cursor, then apply it to the next selection. */
  const [painter, setPainter] = useState<null | { bold: boolean; italic: boolean; underline: boolean; strikeThrough: boolean; foreColor: string; backColor: string; fontName: string; fontSize: string }>(null);
  function pickFormat() {
    if (painter) { setPainter(null); return; }
    editor.current?.focus();
    const q = (c: string) => document.queryCommandState(c);
    const v = (c: string) => String(document.queryCommandValue(c) ?? "");
    setPainter({ bold: q("bold"), italic: q("italic"), underline: q("underline"), strikeThrough: q("strikeThrough"), foreColor: v("foreColor"), backColor: v("hiliteColor") || v("backColor"), fontName: v("fontName"), fontSize: v("fontSize") });
  }
  useEffect(() => {
    if (!painter) return;
    const root = editor.current;
    const apply = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !root?.contains(sel.anchorNode)) return;
      for (const c of ["bold", "italic", "underline", "strikeThrough"] as const) if (document.queryCommandState(c) !== painter[c]) document.execCommand(c);
      if (painter.foreColor) document.execCommand("foreColor", false, painter.foreColor);
      if (painter.backColor && !/rgba\(0, 0, 0, 0\)|transparent/.test(painter.backColor)) document.execCommand("hiliteColor", false, painter.backColor);
      if (painter.fontName) document.execCommand("fontName", false, painter.fontName.replace(/"/g, ""));
      if (painter.fontSize) document.execCommand("fontSize", false, painter.fontSize);
      dirty.current = true;
      setPainter(null);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setPainter(null); };
    root?.addEventListener("mouseup", apply);
    root?.addEventListener("keyup", apply);
    window.addEventListener("keydown", esc);
    return () => { root?.removeEventListener("mouseup", apply); root?.removeEventListener("keyup", apply); window.removeEventListener("keydown", esc); };
  }, [painter]);

  /** The editor's selection, kept while a dialog has focus so text is inserted where the caret was. */
  const saveSelection = () => {
    const sel = window.getSelection();
    return sel && sel.rangeCount && editor.current?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
  };
  const restoreSelection = (range: Range | null) => {
    editor.current?.focus();
    if (!range) return;
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  const exec = (cmd: string, arg?: string) => { editor.current?.focus(); document.execCommand(cmd, false, arg); dirty.current = true; readFormat(); };
  /** The emoji picker, with the caret it was opened at (the picker takes focus). */
  const [emojiAt, setEmojiAt] = useState<{ anchor: HTMLElement; range: Range | null } | null>(null);
  const insertEmoji = (emoji: string) => {
    restoreSelection(emojiAt?.range ?? null);
    // insertText keeps the browser's undo history.
    document.execCommand("insertText", false, emoji);
    dirty.current = true;
    setEmojiAt(null);
  };

  /** Which formatting is on where the caret is, for the toolbar's pressed buttons (aria-pressed). */
  const [fmtOn, setFmtOn] = useState<Record<string, boolean>>({});
  const readFormat = useCallback(() => {
    const sel = window.getSelection();
    if (!sel?.rangeCount || !editor.current?.contains(sel.anchorNode)) return;
    const next: Record<string, boolean> = {};
    for (const c of FORMAT_STATES) { try { next[c] = document.queryCommandState(c); } catch { next[c] = false; } }
    setFmtOn((cur) => (FORMAT_STATES.every((c) => cur[c] === next[c]) ? cur : next));
  }, []);
  useEffect(() => {
    if (plain) return;
    document.addEventListener("selectionchange", readFormat);
    return () => document.removeEventListener("selectionchange", readFormat);
  }, [plain, readFormat]);
  const pressed = (c: string) => Boolean(fmtOn[c]);

  /**
   * The formatting toolbar is one tab stop: Tab enters it on the last used control, arrow keys (and Home/End)
   * move between its buttons, lists and colour pickers.
   */
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolItems = () => [...(toolbarRef.current?.querySelectorAll<HTMLElement>("button, select, input") ?? [])].filter((el) => !(el as HTMLButtonElement).disabled);
  useEffect(() => {
    const items = toolItems();
    if (!items.length) return;
    const current = items.find((el) => el.tabIndex === 0 && el.dataset.roving === "1") ?? items[0]!;
    items.forEach((el) => { el.tabIndex = el === current ? 0 : -1; el.dataset.roving = "1"; });
  });
  const toolbarKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const items = toolItems();
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault(); // also keeps a focused list from changing its value
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
    items.forEach((el, k) => { el.tabIndex = k === next ? 0 : -1; });
    items[next]!.focus();
  };
  const toolbarFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    const items = toolItems();
    if (!items.includes(e.target as HTMLElement)) return;
    items.forEach((el) => { el.tabIndex = el === e.target ? 0 : -1; });
  };

  async function togglePlain() {
    if (!plain) {
      if (!(await askConfirm(tr("Switching to plain text removes all formatting and inline images."), { title: "Switch to plain text?", ok: "Switch to plain text", danger: true }))) return;
      setPlainBody(htmlToPlain(editor.current?.innerHTML ?? ""));
      setPlain(true);
    } else {
      setPlain(false);
      setTimeout(() => { if (editor.current) editor.current.innerHTML = plainBody.split("\n").map((l) => `<div>${escapeHtml(l) || "<br>"}</div>`).join(""); }, 0);
    }
  }

  const closing = useRef(false);
  async function close() {
    if (closing.current) return;
    closing.current = true;
    try {
      if (lost) {
        // Nothing can be saved: closing loses the text, so ask (it can be copied first).
        if (unsaved.current() && !(await askConfirm(tr("You no longer have access to this mailbox, so this message can't be saved. Close it and lose the text?"), { title: "Close without saving", ok: "Close without saving", danger: true }))) return;
        dirty.current = false;
        onClose();
        return;
      }
      if (unsaved.current()) {
        const id = await saveDraft();
        // Keep the composer open rather than lose the message.
        if (!id) { toast({ text: tr("Couldn't save your draft — try again or copy your text"), kind: "error" }); return; }
      }
      dirty.current = false;
      onClose();
    } finally { closing.current = false; }
  }
  // The parent's tab close button.
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => { if (closeSignal) void closeRef.current(); }, [closeSignal]);

  /** Continue writing in a separate browser window: the draft is saved and opened there. */
  async function popOut() {
    // Opened right away (inside the click) so pop-up blockers allow it; pointed at the draft once saved.
    const win = window.open("", "_blank", "popup,width=920,height=780");
    const id = await saveDraft();
    if (!id) { win?.close(); toast({ text: tr("Couldn't save the draft, so it stays here"), kind: "error" }); return; }
    const url = `/mail/compose?mb=${encodeURIComponent(mailboxId)}&draft=${encodeURIComponent(id)}`;
    if (win) win.location.href = url; else window.open(url, "_blank");
    dirty.current = false;
    onClose();
  }

  /** A mail merge took over this message: the draft goes away quietly. */
  async function closeAfterMerge() {
    if (draftIdRef.current) await api(`mailboxes/${mailboxId}/drafts/${draftIdRef.current}`, { method: "DELETE" }).catch(() => undefined);
    dirty.current = false;
    onClose();
  }

  async function discard() {
    if (discarding.current) return;
    // The draft can't be deleted from a mailbox no longer open to us: closing (after asking) is all there is.
    if (lost) { await close(); return; }
    // No autosave from here on (while the question is open, too): it could otherwise (re)create the draft after it is deleted.
    discarding.current = true;
    try {
      if ((draftIdRef.current || unsaved.current() || saving.current) && !(await askConfirm(tr("Discard this message? The draft will be deleted."), { title: "Discard draft", ok: "Discard", danger: true }))) return;
      // Nothing else in the footer (Send above all) while it goes away.
      setBusy(true);
      // A save already on its way finishes first (its draft id is the one to delete), but not for ever: then
      // whatever draft is known by then is deleted.
      if (saving.current) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([saving.current.catch(() => undefined), new Promise((ok) => { timer = setTimeout(ok, 10_000); })]);
        clearTimeout(timer);
      }
      if (draftIdRef.current) {
        try { await api(`mailboxes/${mailboxId}/drafts/${draftIdRef.current}`, { method: "DELETE" }); }
        catch (e) { if (!(e instanceof ApiError && e.status === 404)) { toast({ text: tr("Couldn't delete the draft: {error}", { error: errText(e) }), kind: "error" }); return; } }
      }
      dirty.current = false;
      onClose();
      toast({ text: tr("Draft discarded") });
    } finally { discarding.current = false; setBusy(false); }
  }

  return (
    <div
      className={`composer${dragging ? " dropzone" : ""}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); for (const f of e.dataTransfer.files) void uploadFile(f); } }}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); if (!e.repeat) void send(); } if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); void saveDraft(true); } }}
    >
      {/* Fields, toolbar and message scroll as one area; the footer with Send stays in view. */}
      <div className="composer-body">
      {lost && <div className="banner error" role="alert" style={{ margin: "8px 12px" }}>{tr("You no longer have access to this mailbox, so this message can't be saved or sent. Copy its text before closing it.")}</div>}
      <div className="fields">
        <div className="field">
          <label>{tr("From")}</label>
          <select value={from} onChange={(e) => changeFrom(e.target.value)} aria-label={tr("From")} style={{ border: 0, background: "transparent", padding: "7px 0" }}>
            {fromAddresses.map((a) => <option key={a}>{a}</option>)}
            {!fromAddresses.includes(from) && <option value={from}>{from}</option>}
          </select>
          <span />
        </div>
        <RecipientField label={tr("To")} value={to} onChange={setTo} autoFocus={!init.to} showErrors={showAddrErrors}
          extra={!showBcc && <button type="button" className="btn btn-ghost field-extra" onClick={() => setShowBcc(true)} title={tr("Add Bcc recipients: they get the message, and the others don't see them")}>{tr("Bcc")}</button>} />
        <RecipientField label={tr("Cc")} value={cc} onChange={setCc} showErrors={showAddrErrors} />
        {showBcc && <RecipientField label={tr("Bcc")} value={bcc} onChange={setBcc} showErrors={showAddrErrors} autoFocus={!prefs.compose.showCcBcc && !bcc} />}
        <div className="field"><label>{tr("Subject")}</label><input value={subject} onChange={(e) => setSubject(e.target.value)} aria-label={tr("Subject")} maxLength={998} dir="auto" /><span /></div>
      </div>
      {plain && (signatures.length > 0 || orgSig?.mode === "default") && (
        <div className="fmtbar">
          <select title={tr("Insert signature")} aria-label={tr("Insert signature")} value="" onChange={(e) => chooseSignature(e.target.value)}>
            <option value="">{tr("Signature…")}</option>
            {orgSig?.mode === "default" && <option value="org">{tr("{name} (organization)", { name: orgSig.name })}</option>}
            {signatures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            <option value="none">{tr("No signature")}</option>
          </select>
        </div>
      )}
      {!plain && (
        <div className="fmtbar" role="toolbar" aria-label={tr("Formatting")} ref={toolbarRef} onKeyDown={toolbarKeys} onFocus={toolbarFocus}>
          <button title={tr("Bold (Ctrl+B)")} aria-pressed={pressed("bold")} onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title={tr("Italic (Ctrl+I)")} aria-pressed={pressed("italic")} onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title={tr("Underline (Ctrl+U)")} aria-pressed={pressed("underline")} onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title={tr("Strikethrough")} aria-pressed={pressed("strikeThrough")} onClick={() => exec("strikeThrough")}><Strikethrough {...I} /></button>
          <button title={tr("Subscript")} aria-pressed={pressed("subscript")} onClick={() => exec("subscript")}><Subscript {...I} /></button>
          <button title={tr("Superscript")} aria-pressed={pressed("superscript")} onClick={() => exec("superscript")}><Superscript {...I} /></button>
          <button title={tr(painter ? "Format painter: select the text to format (Esc to cancel)" : "Format painter: copy this formatting to other text")} aria-pressed={Boolean(painter)} className={painter ? "active" : undefined} onClick={pickFormat}><Paintbrush {...I} /></button>
          <span className="sep" />
          <select title={tr("Font")} onChange={(e) => exec("fontName", e.target.value)} defaultValue={prefs.compose.fontFamily}>
            {["Arial", "Verdana", "Georgia", "Times New Roman", "Courier New", "Tahoma", "Trebuchet MS"].map((f) => <option key={f}>{f}</option>)}
          </select>
          <select title={tr("Size")} onChange={(e) => exec("fontSize", e.target.value)} defaultValue="3">
            {[["1", "8pt"], ["2", "10pt"], ["3", "12pt"], ["4", "14pt"], ["5", "18pt"], ["6", "24pt"], ["7", "36pt"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <label title={tr("Text colour")} className="color"><Baseline {...I} /><input type="color" aria-label={tr("Text colour")} onChange={(e) => exec("foreColor", e.target.value)} /></label>
          <label title={tr("Highlight")} className="color"><Highlighter {...I} /><input type="color" aria-label={tr("Highlight")} defaultValue="#ffff00" onChange={(e) => exec("hiliteColor", e.target.value)} /></label>
          <span className="sep" />
          <button title={tr("Bulleted list")} aria-pressed={pressed("insertUnorderedList")} onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title={tr("Numbered list")} aria-pressed={pressed("insertOrderedList")} onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title={tr("Align left")} aria-pressed={pressed("justifyLeft")} onClick={() => exec("justifyLeft")}><AlignLeft {...I} /></button>
          <button title={tr("Center")} aria-pressed={pressed("justifyCenter")} onClick={() => exec("justifyCenter")}><AlignCenter {...I} /></button>
          <button title={tr("Align right")} aria-pressed={pressed("justifyRight")} onClick={() => exec("justifyRight")}><AlignRight {...I} /></button>
          <button title={tr("Increase indent")} onClick={() => exec("indent")}><IndentIncrease {...I} /></button>
          <button title={tr("Decrease indent")} onClick={() => exec("outdent")}><IndentDecrease {...I} /></button>
          <button title={tr("Quote")} onClick={() => exec("formatBlock", "blockquote")}><Quote {...I} /></button>
          <select title={tr("Line spacing")} value="" onChange={(e) => { if (e.target.value) setBlockStyle((b) => { b.style.lineHeight = e.target.value; }); }}>
            <option value="">{tr("Spacing")}</option>{["1", "1.15", "1.5", "2"].map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
          <button title={tr("Left-to-right text")} onClick={() => setBlockStyle((b) => { b.dir = "ltr"; })}><PilcrowRight {...I} /></button>
          <button title={tr("Right-to-left text")} onClick={() => setBlockStyle((b) => { b.dir = "rtl"; })}><PilcrowLeft {...I} /></button>
          <span className="sep" />
          <button title={tr("Insert link")} onClick={async () => {
            const range = saveSelection();
            const url = (await askPrompt(tr("Link address (https://… or mailto:…)"), "https://", { title: tr("Insert link"), ok: "Insert" }))?.trim();
            if (!url) return;
            if (!/^(https?:|mailto:)/i.test(url)) { toast({ text: tr("Links must start with https://, http:// or mailto:"), kind: "error" }); return; }
            restoreSelection(range);
            exec("createLink", url);
          }}><Link2 {...I} /></button>
          <button title={tr("Insert image")} onClick={() => imageInput.current?.click()}><ImageIcon {...I} /></button>
          <button title={tr("Insert table")} onClick={async () => {
            const range = saveSelection();
            const size = await askPrompt(tr("Rows × columns, for example 3x2 (up to 50 rows and 20 columns)"), "2x2", { title: tr("Insert table"), ok: "Insert" });
            if (!size) return;
            const [r, c] = size.toLowerCase().split(/\s*[x\u00d7,]\s*/).map(Number) as [number, number];
            if (!(r > 0 && c > 0 && r <= 50 && c <= 20)) { toast({ text: tr("Enter rows and columns like 3x2 (at most 50 rows and 20 columns)"), kind: "error" }); return; }
            restoreSelection(range);
            if (r > 0 && c > 0 && r <= 50 && c <= 20) exec("insertHTML", `<table border="1" cellpadding="4" style="border-collapse:collapse">${Array.from({ length: r }, () => `<tr>${"<td>&nbsp;</td>".repeat(c)}</tr>`).join("")}</table><br>`);
          }}><Table {...I} /></button>
          <button title={tr("Horizontal line")} onClick={() => exec("insertHorizontalRule")}><Minus {...I} /></button>
          <button title={tr("Insert emoji")} aria-haspopup="dialog" aria-expanded={Boolean(emojiAt)}
            onClick={(e) => { const anchor = e.currentTarget; setEmojiAt((cur) => (cur ? null : { anchor, range: saveSelection() })); }}><Smile {...I} /></button>
          <button title={tr("Remove formatting")} onClick={() => exec("removeFormat")}><RemoveFormatting {...I} /></button>
          <button title={tr("Undo")} onClick={() => exec("undo")}><Undo2 {...I} /></button>
          <button title={tr("Redo")} onClick={() => exec("redo")}><Redo2 {...I} /></button>
          {(signatures.length > 0 || orgSig?.mode === "default") && (
            <select title={tr("Insert signature")} value="" onChange={(e) => chooseSignature(e.target.value)}>
              <option value="">{tr("Signature…")}</option>
              {orgSig?.mode === "default" && <option value="org">{tr("{name} (organization)", { name: orgSig.name })}</option>}
              {signatures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              <option value="none">{tr("No signature")}</option>
            </select>
          )}
        </div>
      )}
      {!plain && emojiAt && <EmojiPicker anchor={emojiAt.anchor} onPick={insertEmoji} onClose={() => { setEmojiAt(null); restoreSelection(emojiAt.range); }} />}
      {plain
        ? <textarea ref={plainRef} className="editor" dir="auto" value={plainBody} onChange={(e) => setPlainBody(e.target.value)} aria-label={tr("Message body")} />
        : <div className="editor" ref={editor} contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={tr("Message body")} dir="auto"
            style={{ fontFamily: prefs.compose.fontFamily, fontSize: prefs.compose.fontSize }} onInput={(e) => { dirty.current = true; if (!(e.nativeEvent as InputEvent).isComposing) checkMention(); }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; checkMention(); }}
            aria-autocomplete="list" aria-controls={mentionCount ? mentionListId : undefined}
            aria-activedescendant={mention && mentionCount ? `${mentionListId}-${mention.hi}` : undefined}
            onKeyDown={mentionKeys}
            onBlur={() => setTimeout(() => { mentionQuery.current = null; setMention(null); }, 150)}
            onPaste={(e) => {
              // Paste images as inline attachments; other content goes through the browser (sanitized server-side on save).
              const img = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
              if (img) { e.preventDefault(); void insertImage(img); }
            }} />}
      {/* Floats on the page beside the caret, so the composer never crops it. */}
      {!plain && mention?.snips && mention.snips.length > 0 && typeof document !== "undefined" && createPortal(
        <div className="suggest floating mention-suggest" role="listbox" id={mentionListId} aria-label={tr("Insert a snippet")}
          style={{
            left: Math.max(8, Math.min(mention.x, window.innerWidth - 336)), zIndex: FLOAT_Z,
            ...(window.innerHeight - mention.y >= 288 || mention.caretTop < 288 ? { top: mention.y } : { bottom: window.innerHeight - mention.caretTop + 4 }),
          }}>
          <div className="sug-head" role="presentation">{tr("Insert a snippet")}</div>
          {mention.snips.map((s, i) => (
            <div key={s.id} role="option" id={`${mentionListId}-${i}`} aria-selected={i === mention.hi} className={i === mention.hi ? "on" : undefined}
              onMouseEnter={() => setMention({ ...mention, hi: i })} onMouseDown={(e) => { e.preventDefault(); pickSnippet(s); }}>
              <div style={{ padding: "4px 0", minWidth: 0 }}>
                <div>#{s.name}</div>
                <div className="muted" style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 300 }}>{snippetPreview(s)}</div>
              </div>
            </div>
          ))}
        </div>,
        document.body,
      )}
      {!plain && mention && !mention.snips && mention.sugs.length > 0 && typeof document !== "undefined" && createPortal(
        <div className="suggest floating mention-suggest" role="listbox" id={mentionListId} aria-label={tr("Mention someone")}
          style={{
            left: Math.max(8, Math.min(mention.x, window.innerWidth - 336)), zIndex: FLOAT_Z,
            // Under the caret, or above it when the caret is near the bottom of the window.
            ...(window.innerHeight - mention.y >= 288 || mention.caretTop < 288 ? { top: mention.y } : { bottom: window.innerHeight - mention.caretTop + 4 }),
          }}>
          <div className="sug-head" role="presentation">{tr("Mention someone: they're added to To")}</div>
          {mention.sugs.map((s, i) => (
            <div key={s.address} role="option" id={`${mentionListId}-${i}`} aria-selected={i === mention.hi} className={i === mention.hi ? "on" : undefined}
              onMouseEnter={() => setMention({ ...mention, hi: i })} onMouseDown={(e) => { e.preventDefault(); pickMention(s); }}>
              <SuggestionRow s={s} />
            </div>
          ))}
          {mention.sugs[mention.hi] && <SuggestionCard s={mention.sugs[mention.hi]!} rowId={`${mentionListId}-${mention.hi}`} />}
        </div>,
        document.body,
      )}
      {orgSig?.mode === "locked" && (
        <div className="org-sig-locked" aria-label={tr("Organization signature")}>
          <div className="org-sig-note">{tr("Your organization adds this signature when you send.")}</div>
          {/* Rendered by the server from the admin's sanitized template. */}
          <div className="org-sig-body" dangerouslySetInnerHTML={{ __html: orgSig.html }} />
        </div>
      )}
      {uploads.length > 0 && (
        <div className="atts" style={{ padding: "0 24px 10px" }}>
          {uploads.map((u, i) => (
            <span className="att" key={i}>
              {u.linkId ? <Link2 size={16} strokeWidth={1.6} /> : <Paperclip size={16} strokeWidth={1.6} />} {u.filename} <span className="muted">{formatSize(u.sizeBytes)}{u.linkId ? ` · ${tr("link")}` : ""}</span>
              {u.error ? <span className="error">{u.error}</span> : u.progress < 1 ? <span className="muted">{Math.round(u.progress * 100)}%</span> : null}
              <button className="btn btn-ghost" style={{ padding: 0 }} onClick={() => {
                u.cancel?.(); // still uploading: stop it (a large file's link is then deleted and no card goes in)
                setUploads((list) => list.filter((x) => x !== u)); dirty.current = true;
                // A link: revoke it and take its card out of the message.
                if (u.linkId && u.linkId !== "pending") { void api(`mailboxes/${mailboxId}/large-files/${u.linkId}`, { method: "DELETE" }).catch(() => undefined); editor.current?.querySelector(`[data-large-file="${u.linkId}"]`)?.remove(); }
              }} aria-label={tr("Remove {name}", { name: u.filename })} title={tr("Remove {name}", { name: u.filename })}><X size={15} /></button>
            </span>
          ))}
        </div>
      )}
      </div>
      {scheduleOpen && (() => {
        // In reading order: when, quick picks, time zone, repetition, its end, then Schedule. It wraps instead of running off the edge.
        const problem = repeatProblem(scheduleAt || undefined);
        return (
          <div className="schedule-panel" id={`${init.key}-schedule`} role="group" aria-label={tr("Send later")}>
            <label className="sp-item">
              <span className="muted">{tr("Send at")}</span>
              <input type="datetime-local" className="input" value={scheduleAt} min={toInput(new Date(Date.now() + 60_000))} onChange={(e) => setScheduleAt(e.target.value)} />
            </label>
            <span className="sp-presets">
              {sendLaterPresets().map(([label, at]) => (
                <button key={label} className="btn btn-ghost" disabled={busy || Boolean(repeatProblem(toInput(at)))} title={fmtDate(at)} onClick={() => void send(toInput(at))}>{tr(label)}</button>
              ))}
            </span>
            <span className="muted sp-zone">{tr("Time zone: {zone}", { zone: zone() })}</span>
            <span className="sp-repeat">
              <select className="input" aria-label={tr("Repeat")} value={repeat.freq} onChange={(e) => setRepeat({ ...repeat, freq: e.target.value as typeof repeat.freq })}>
                <option value="">{tr("Doesn't repeat")}</option><option value="daily">{tr("Every day")}</option><option value="weekdays">{tr("Every weekday")}</option><option value="weekly">{tr("Every week")}</option><option value="monthly">{tr("Every month")}</option>
              </select>
              {repeat.freq && (
                <select className="input" aria-label={tr("Ends")} value={repeat.end} onChange={(e) => setRepeat({ ...repeat, end: e.target.value as typeof repeat.end })}>
                  <option value="never">{tr("No end")}</option><option value="on">{tr("Until")}</option><option value="after">{tr("Number of times")}</option>
                </select>
              )}
              {repeat.freq && repeat.end === "on" && <input type="date" className="input" aria-label={tr("Last day")} required min={scheduleAt ? scheduleAt.slice(0, 10) : undefined} value={repeat.endsOn} onChange={(e) => setRepeat({ ...repeat, endsOn: e.target.value })} />}
              {repeat.freq && repeat.end === "after" && <input type="number" className="input" style={{ width: 80 }} min={2} max={500} aria-label={tr("Number of sends")} value={repeat.count}
                onChange={(e) => setRepeat({ ...repeat, count: e.target.value === "" ? "" : Number(e.target.value) })}
                onBlur={() => setRepeat((r) => ({ ...r, count: Math.min(500, Math.max(2, Math.round(Number(r.count) || 2))) }))} />}
            </span>
            <button className="btn btn-primary" disabled={!scheduleAt || busy || Boolean(problem)} onClick={() => void send(scheduleAt)}>{tr("Schedule")}</button>
            {problem && <span className="error sp-note" role="status">{problem}</span>}
            {!problem && repeat.freq && <span className="muted sp-note">{tr("Repeating messages go out at the scheduled time, so Send is off while a repeat is chosen.")}</span>}
          </div>
        );
      })()}
      <div className="foot" ref={footRef}>
        <button className="btn btn-primary" disabled={busy || lost || (scheduleOpen && Boolean(repeat.freq))} onClick={() => void send()} title={scheduleOpen && repeat.freq ? tr("A repeating message starts at a scheduled time: choose it and click Schedule.") : tr("Send (Ctrl+Enter)")}>{tr("Send")}</button>
        <button className="btn" onClick={() => setScheduleOpen((v) => !v)} aria-expanded={scheduleOpen} aria-controls={`${init.key}-schedule`} title={tr("Send later")}><CalendarClock {...I} /><span className="foot-label">{tr("Send later")}</span></button>
        <button className="btn" onClick={() => fileInput.current?.click()} title={tr("Attach files (or drag & drop)")}><Paperclip {...I} /><span className="foot-label">{tr("Attach")}</span></button>
        <button className="btn btn-ghost foot-more-btn" aria-expanded={moreOpen} aria-controls={`${init.key}-more`} onClick={() => setMoreOpen((v) => !v)} title={tr("More options")}><MoreHorizontal {...I} />{tr("More")}</button>
        <div className={`foot-more${moreOpen ? " open" : ""}`} id={`${init.key}-more`}>
        <button className="btn btn-ghost" title={tr("Attach your contact card (.vcf) for the address you're sending from")} onClick={async () => {
          try {
            const r = await api<{ id: string; filename: string; sizeBytes: number }>(`mailboxes/${mailboxId}/attachments/vcard`, { body: { from } });
            setUploads((u) => [...u, { id: r.id, filename: r.filename, sizeBytes: r.sizeBytes, progress: 1 }]);
            dirty.current = true;
          } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : tr("Couldn't attach the vCard"), kind: "error" }); }
        }}>{tr("vCard")}</button>
        <span ref={tplBox} style={{ position: "relative" }} onKeyDown={menuKeys}>
          <button className="btn" onMouseDown={(e) => e.preventDefault()} onClick={() => void openTemplates()} aria-expanded={Boolean(templates)} title={tr("Insert a template at the cursor")}><FileText {...I} />{tr("Template")}</button>
          {templates && (
            <div className="menu" role="menu" style={{ position: "absolute", bottom: "100%", left: 0, zIndex: 20, minWidth: 260, maxHeight: 320, overflowY: "auto" }}>
              {templates.length === 0
                ? <div className="muted" style={{ padding: "8px 12px", fontSize: 12.5 }}>{tr("No templates yet. Use Save as template to make one.")}</div>
                : templates.map((t, i) => (
                  <div key={t.id}>
                  {t.category && t.category !== templates[i - 1]?.category && <div className="muted" style={{ padding: "6px 14px 2px", fontSize: 11, textTransform: "uppercase", letterSpacing: ".04em" }}>{t.category}</div>}
                  <button role="menuitem" style={{ display: "block" }} onMouseDown={(e) => e.preventDefault()} onClick={() => void insertTemplate(t.id)}>
                    <div>{t.subject || tr("(no subject)")}</div>
                    {t.snippet && <div className="muted" style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 320 }}>{t.snippet}</div>}
                  </button>
                  </div>
                ))}
            </div>
          )}
        </span>
        <span style={{ position: "relative" }}>
          <button className="btn" onMouseDown={(e) => e.preventDefault()} onClick={() => { snipRange.current = saveSelection(); setSnipMenu((v) => !v); }} aria-haspopup="menu" aria-expanded={snipMenu} title={tr("Insert a snippet (or type # and its name)")}><TextQuote {...I} />{tr("Snippets")}</button>
          {snipMenu && <SnippetMenu onPick={insertSnippet} onClose={closeSnipMenu} />}
        </span>
        {ai && <AiWriteButton getText={aiText} apply={aiApply} mailboxId={mailboxId} replyToMessageId={init.inReplyToMessageId} onError={(m) => toast({ text: m, kind: "error" })} />}
        <select className="btn" value={priority} onChange={(e) => setPriority(e.target.value as typeof priority)} title={tr("Priority")}>
          <option value="high">{tr("High priority")}</option><option value="normal">{tr("Normal priority")}</option><option value="low">{tr("Low priority")}</option>
        </select>
        <select className="btn" value={remindDays} onChange={(e) => setRemindDays(Number(e.target.value))} title={tr("Get a reminder if nobody replies")}>
          <option value={0}>{tr("No reply reminder")}</option><option value={1}>{tr("Remind if no reply in 1 day")}</option><option value={3}>{tr("Remind if no reply in 3 days")}</option><option value={7}>{tr("Remind if no reply in a week")}</option><option value={14}>{tr("Remind if no reply in 2 weeks")}</option>
        </select>
        <label className="row muted"><input type="checkbox" checked={receipt} onChange={(e) => setReceipt(e.target.checked)} /> {tr("Ask receipt")}</label>
        <label className="row muted" title={tr("Recipients get a link and read it on Bishnoi; it expires and can't be forwarded, downloaded or printed")}>
          <input type="checkbox" checked={secret.on} onChange={(e) => { setSecret({ ...secret, on: e.target.checked }); if (e.target.checked) setSmime({ sign: false, encrypt: false }); }} /> {tr("Confidential")}
        </label>
        {secret.on && <>
          <select className="btn" aria-label={tr("Expires")} value={secret.expiresDays} onChange={(e) => setSecret({ ...secret, expiresDays: Number(e.target.value) })}>
            <option value={1}>{tr("Expires in 1 day")}</option><option value={7}>{tr("Expires in 1 week")}</option><option value={30}>{tr("Expires in 1 month")}</option><option value={90}>{tr("Expires in 3 months")}</option>
          </select>
          <label className="row muted" title={tr("Recipients confirm a one-time code sent to their email before reading")}><input type="checkbox" checked={secret.passcode} onChange={(e) => setSecret({ ...secret, passcode: e.target.checked })} /> {tr("Passcode")}</label>
        </>}
        {canPgp && !secret.on && !(smime.sign || smime.encrypt) && <>
          <label className="row muted" title={tr("Sign with your OpenPGP key")}><input type="checkbox" checked={pgp.sign} onChange={(e) => setPgp({ ...pgp, sign: e.target.checked })} /> {tr("PGP sign")}</label>
          <label className="row muted" title={tr("Only the recipients can read it (OpenPGP)")}><input type="checkbox" checked={pgp.encrypt} onChange={(e) => setPgp({ sign: e.target.checked || pgp.sign, encrypt: e.target.checked })} /> {tr("PGP encrypt")}</label>
          {pgp.encrypt && pgpMissing.length > 0 && <span className="error" style={{ fontSize: 11.5 }} role="status">{tr("No OpenPGP key for {who}", { who: pgpMissing.join(", ") })}</span>}
        </>}
        {canSmime && !secret.on && !(pgp.sign || pgp.encrypt) && <>
          <label className="row muted" title={tr("Add your digital signature (S/MIME)")}><input type="checkbox" checked={smime.sign} onChange={(e) => setSmime({ ...smime, sign: e.target.checked })} /> {tr("Sign")}</label>
          <label className="row muted" title={tr("Only the recipients can read it (S/MIME)")}><input type="checkbox" checked={smime.encrypt} onChange={(e) => setSmime({ sign: e.target.checked || smime.sign, encrypt: e.target.checked })} /> {tr("Encrypt")}</label>
          {smime.encrypt && smimeMissing.length > 0 && <span className="error" style={{ fontSize: 11.5 }} role="status">{tr("No certificate for {who}: they need to send you a signed message first.", { who: smimeMissing.join(", ") })}</span>}
        </>}
        <button className="btn" onClick={() => void togglePlain()}>{tr(plain ? "Rich text" : "Plain text")}</button>
        <button className="btn" onClick={() => void saveDraft(true)} title={tr("Save draft (Ctrl+S)")}>{tr("Save")}</button>
        <button className="btn" title={tr("Send this message to everyone in a spreadsheet, personalized")} onClick={() => { setMoreOpen(false); setMergeOpen(true); }}>{tr("Mail merge…")}</button>
        <button className="btn" onClick={() => void api(`mailboxes/${mailboxId}/drafts`, { body: { ...payload(), draftId: undefined, saveAsTemplate: true } }).then(() => toast({ text: tr("Saved to Templates") }), (e: unknown) => toast({ text: tr("Couldn't save the template: {error}", { error: errText(e) }), kind: "error" }))}>{tr("Save as template")}</button>
        <span className="muted foot-status">{status}</span>
        {canPopOut && <button className="btn btn-ghost" onClick={() => void popOut()} title={tr("Continue in a separate window")}>{tr("Pop out")}</button>}
        <button className="btn btn-ghost" onClick={() => void close()} title={tr("Close (saves draft)")}>{tr("Close")}</button>
        </div>
        <button className="btn btn-ghost btn-danger" disabled={busy} onClick={() => void discard()}>{tr("Discard")}</button>
      </div>
      {mergeOpen && <MailMergeDialog mailboxId={mailboxId} from={from} subject={subject} html={body()} attachmentIds={uploads.filter((u) => u.id && !u.linkId).map((u) => u.id!)}
        onClose={() => setMergeOpen(false)} onStarted={() => { setMergeOpen(false); void closeAfterMerge(); }} />}
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { for (const f of e.target.files ?? []) void uploadFile(f); e.target.value = ""; }} />
      <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void insertImage(f); e.target.value = ""; }} />
    </div>
  );
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
/** What the person wrote (no signature or quoted message), for the checks before sending. */
function ownTextOf(body: string, plain: boolean): string {
  if (plain) {
    const at = body.search(/\n(?:-- \n|On .{4,200} wrote:\n|>)/);
    return at < 0 ? body : body.slice(0, at);
  }
  const tmp = document.createElement("div");
  tmp.innerHTML = body;
  const own = document.createElement("div");
  for (const n of Array.from(tmp.childNodes)) {
    if (n instanceof Element && (n.matches("blockquote,[data-signature]") || n.querySelector("blockquote,[data-signature]"))) break;
    own.appendChild(n);
  }
  return htmlToPlain(own.innerHTML).trim();
}
export function htmlToPlain(html: string): string {
  const div = document.createElement("div");
  div.innerHTML = html.replace(/<(br|\/p|\/div|\/li|\/tr)[^>]*>/gi, "\n");
  return (div.textContent ?? "").replace(/\n{3,}/g, "\n\n");
}

/** Quick "Send later" times, on the calendar of the chosen time zone. */
function sendLaterPresets(now = new Date()): [string, Date][] {
  const [y, mo, d] = toInput(now).slice(0, 10).split("-").map(Number) as [number, number, number];
  const at = (days: number, hh: string) => fromInput(`${new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10)}T${hh}:00`);
  const toMonday = (8 - new Date(Date.UTC(y, mo - 1, d)).getUTCDay()) % 7 || 7;
  const list: [string, Date | null][] = [["Tomorrow morning", at(1, "08")], ["Tomorrow afternoon", at(1, "13")], ["Monday morning", toMonday === 1 ? null : at(toMonday, "08")]];
  return list.filter((x): x is [string, Date] => x[1] !== null && x[1].getTime() > now.getTime());
}
