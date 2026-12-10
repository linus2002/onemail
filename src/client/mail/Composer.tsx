"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { t as tr } from "../i18n";
import { queueOfflineSend } from "../pwa";
import {
  AlignCenter, AlignLeft, AlignRight, Baseline, Bold, CalendarClock, FileText, Highlighter, Paintbrush, PilcrowLeft, PilcrowRight, Subscript, Superscript, Image as ImageIcon, IndentDecrease, IndentIncrease, Italic, Link2,
  List, ListOrdered, Minus, Paperclip, Quote, Redo2, RemoveFormatting, Strikethrough, Table, Underline, Undo2, X,
} from "lucide-react";

const I = { size: 18, strokeWidth: 1.6 } as const;
import { api, ApiError, hasUnsavedWork, registerUnsavedWork } from "../api";
import { MailMergeDialog } from "./MailMerge";
import { askConfirm, askPrompt } from "../apps/dialogs";
import { formatSize, type Folder, type Preferences } from "./types";
import { useToast } from "./ui";
import { fmt as fmtDate, fromInput, toInput, zone } from "../time";
import { templateFolderIds } from "./folders";
import { AiWriteButton } from "./AiHelp";

/** The organization signature for a From address: "default" can be changed, "locked" is shown read-only, "auto" is added unseen. */
type OrgSig = { templateId: string; name: string; mode: "default" | "auto" | "locked"; html: string } | null;
const fetchOrgSig = (mailboxId: string, from: string, reply: boolean) =>
  api<OrgSig>(`mailboxes/${mailboxId}/org-signature?from=${encodeURIComponent(from)}${reply ? "&reply=1" : ""}`).catch(() => null);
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
}

type Upload = { id?: string; filename: string; sizeBytes: number; progress: number; error?: string; /** Sent as a download link (large file id), not attached. */ linkId?: string };
const ATTACH_LIMIT = 25 * 1024 * 1024;
const LINK_CHUNK = 8 * 1024 * 1024;
const LINK_DAYS = 14;

function RecipientField({ label, value, onChange, autoFocus }: { label: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  const [sugs, setSugs] = useState<{ address: string; name: string | null }[]>([]);
  const [hi, setHi] = useState(0);
  /** Arrow keys were used on the current suggestions: Tab then takes the highlighted one. */
  const [navigated, setNavigated] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastToken = value.split(/[,;]/).pop()!.trim();

  useEffect(() => {
    clearTimeout(timer.current);
    if (lastToken.length < 1) { setSugs([]); return; }
    timer.current = setTimeout(() => {
      api<{ address: string; name: string | null }[]>(`contacts/suggest?q=${encodeURIComponent(lastToken)}`).then((r) => { setSugs(r); setHi(0); setNavigated(false); }, () => setSugs([]));
    }, 150);
  }, [lastToken]);

  const pick = (s: { address: string; name: string | null }) => {
    const parts = value.split(/([,;])/);
    parts[parts.length - 1] = ` ${s.name ? `"${s.name.replace(/"/g, "")}" <${s.address}>` : s.address}, `;
    onChange(parts.join("").replace(/^\s+/, ""));
    setSugs([]);
  };

  return (
    <div className="field">
      <label>{label}</label>
      <input
        value={value} autoFocus={autoFocus} aria-label={label} autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (!sugs.length) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setNavigated(true); setHi((h) => Math.min(h + 1, sugs.length - 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setNavigated(true); setHi((h) => Math.max(h - 1, 0)); }
          if (e.key === "Enter") { e.preventDefault(); pick(sugs[hi]!); }
          if (e.key === "Tab") {
            // Tab only completes when the person chose a suggestion with the arrows, or is mid-way through typing one;
            // after a complete address it just moves on to the next field.
            const s = sugs[hi]!, tok = lastToken.toLowerCase();
            const typingIt = !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(lastToken) && (s.address.toLowerCase().startsWith(tok) || Boolean(s.name?.toLowerCase().startsWith(tok)));
            if (navigated || typingIt) { e.preventDefault(); pick(s); } else setSugs([]);
          }
          if (e.key === "Escape") { e.stopPropagation(); setSugs([]); }
        }}
        onBlur={() => setTimeout(() => setSugs([]), 150)}
      />
      <span />
      {sugs.length > 0 && (
        <div className="suggest" role="listbox">
          {sugs.map((s, i) => (
            <button key={s.address} className={i === hi ? "on" : undefined} onMouseDown={(e) => { e.preventDefault(); pick(s); }}>
              {s.name ? <><strong>{s.name}</strong> <span className="muted">{s.address}</span></> : s.address}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Composer({ init, mailboxId, fromAddresses, prefs, onClose, onTitle, canPopOut = true, closeSignal = 0, ai = false }: Props) {
  const toast = useToast();
  const [from, setFrom] = useState(init.from);
  const [orgSig, setOrgSig] = useState<OrgSig>(null);
  const [to, setTo] = useState(init.to ?? "");
  const [cc, setCc] = useState(init.cc ?? "");
  const [bcc, setBcc] = useState(init.bcc ?? "");
  const [showCc, setShowCc] = useState(prefs.compose.showCcBcc || Boolean(init.cc || init.bcc));
  const [subject, setSubject] = useState(init.subject ?? "");
  const [plain, setPlain] = useState(init.plainText ?? prefs.compose.editor === "plain");
  // Set here rather than after mounting, so opening a plain-text message doesn't count as an edit.
  const [plainBody, setPlainBody] = useState(() => ((init.plainText ?? prefs.compose.editor === "plain") && init.html && typeof document !== "undefined" ? htmlToPlain(init.html) : ""));
  const [priority, setPriority] = useState<"high" | "normal" | "low">("normal");
  const [receipt, setReceipt] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  /** S/MIME (Settings → S/MIME): offered when the From address has a certificate. */
  const [smime, setSmime] = useState({ sign: false, encrypt: false });
  // Confidential mail: recipients read it on Relaymail through a link, until it expires (mail/confidential.ts).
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
  const [repeat, setRepeat] = useState<{ freq: "" | "daily" | "weekdays" | "weekly" | "monthly"; end: "never" | "on" | "after"; endsOn: string; count: number }>({ freq: "", end: "never", endsOn: "", count: 5 });
  const [signatures, setSignatures] = useState<{ id: string; name: string; html: string; defaultForNew: string[]; defaultForReply: string[] }[]>([]);
  const editor = useRef<HTMLDivElement>(null);
  const dirty = useRef(false);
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

  useEffect(() => {
    if (editor.current && !plain) {
      const byCid = new Map((init.attachments ?? []).filter((a) => a.contentId).map((a) => [a.contentId!, a.id]));
      editor.current.innerHTML = showSigAssets((init.html ?? "").replace(/src="cid:([^"]+)"/gi, (m, cid: string) =>
        byCid.has(cid) ? `src="/api/mailboxes/${mailboxId}/attachments/${byCid.get(cid)}" data-cid="${cid}"` : m));
    }
    void Promise.all([api<typeof signatures>("signatures").catch(() => [] as typeof signatures), fetchOrgSig(mailboxId, init.from, isReply)]).then(([list, org]) => {
      setSignatures(list);
      setOrgSig(org);
      // A personal default wins; otherwise the organization's changeable signature is put in.
      const def = list.find((s) => (init.replyMode ? s.defaultForReply : s.defaultForNew).includes(init.from)) ?? (org?.mode === "default" ? { html: org.html } : undefined);
      const root = editor.current;
      // Not if one is there already (From was changed meanwhile and put its own in).
      if (def && !init.draftId && root && !plain && !root.querySelector('[data-signature][data-auto="1"]')) placeSignature(root, signatureEl(def.html));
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
    const current = root.querySelector<HTMLElement>('[data-signature][data-auto="1"]');
    if (current && current.dataset.html !== undefined && current.innerHTML !== current.dataset.html) return; // edited by hand: leave it
    const def = signatures.find((s) => (init.replyMode ? s.defaultForReply : s.defaultForNew).map((a) => a.toLowerCase()).includes(next.toLowerCase())) ?? (org?.mode === "default" ? { html: org.html } : undefined);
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

  const saveDraft = useCallback(async (manual = false) => {
    if (saving.current) await saving.current;
    const p = api<{ id: string }>(`mailboxes/${mailboxId}/drafts`, { body: payload() });
    saving.current = p;
    try {
      const r = await p;
      setDraftId(r.id);
      dirty.current = false;
      setStatus(tr("Draft saved {time}", { time: fmtDate(new Date(), "time") }));
      if (manual) toast({ text: tr("Draft saved") });
      return r.id;
    } catch (e) {
      setStatus(tr("Draft not saved: {error}", { error: (e as Error).message }));
      if (manual) toast({ text: tr("Couldn't save the draft: {error}", { error: (e as Error).message }), kind: "error" });
      return undefined;
    } finally {
      saving.current = null;
    }
  }, [mailboxId, payload, toast]);

  // Autosave every 5s while there are unsaved changes; not while sending (that would leave a stray draft behind).
  useEffect(() => {
    const t = setInterval(() => { if (dirty.current && !sending.current) void saveDraft(); }, 5000);
    return () => clearInterval(t);
  }, [saveDraft]);
  // A field changed since the last render (not just mounted, also when effects run twice): there is something to save.
  // The rich editor marks itself through its input event.
  const fieldsSeen = useRef<string | null>(null);
  useEffect(() => {
    const now = JSON.stringify([to, cc, bcc, subject, priority, receipt, plainBody, from]);
    if (fieldsSeen.current !== null && fieldsSeen.current !== now) dirty.current = true;
    fieldsSeen.current = now;
  }, [to, cc, bcc, subject, priority, receipt, plainBody, from]);

  /** Something worth keeping that isn't saved yet. */
  const unsaved = useRef<() => boolean>(() => false);
  unsaved.current = () => dirty.current && Boolean(to.trim() || cc.trim() || bcc.trim() || subject.trim() || body().replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").trim() || uploads.length);
  // An expired session doesn't navigate away from unsaved edits (api.ts), and leaving the page asks first.
  useEffect(() => {
    const off = registerUnsavedWork(() => unsaved.current());
    const warn = (e: BeforeUnloadEvent) => { if (hasUnsavedWork()) { e.preventDefault(); e.returnValue = ""; } };
    window.addEventListener("beforeunload", warn);
    return () => { off(); window.removeEventListener("beforeunload", warn); };
  }, []);

  async function send(scheduledAt?: string) {
    if (sending.current) return;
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
    setBusy(true);
    let sendBody: Record<string, unknown> | null = null;
    // Nothing left to autosave once it is on its way; put back if the send fails.
    const wasDirty = dirty.current;
    try {
      if (saving.current) await saving.current.catch(() => undefined); // its draft id is the one to send
      dirty.current = false;
      sendBody = {
        message: payload(), scheduledAt: scheduledAt ? fromInput(scheduledAt)?.toISOString() : undefined,
        remindIfNoReplyAt: remindDays ? new Date((scheduledAt ? fromInput(scheduledAt)?.getTime() ?? Date.now() : Date.now()) + remindDays * 86400_000).toISOString() : undefined,
        repeat: scheduledAt && repeat.freq ? { freq: repeat.freq, ...(repeat.end === "on" && repeat.endsOn ? { endsOn: repeat.endsOn } : {}), ...(repeat.end === "after" ? { count: repeat.count } : {}) } : undefined,
      };
      const r = await api<{ messageId: string; sendAt: string }>(`mailboxes/${mailboxId}/send`, { body: sendBody });
      dirty.current = false;
      onClose();
      const seconds = Math.round((new Date(r.sendAt).getTime() - Date.now()) / 1000);
      if (scheduledAt) toast({ text: tr("Scheduled for {when}", { when: fmtDate(fromInput(scheduledAt)) }), action: { label: tr("Cancel"), run: () => void api(`mailboxes/${mailboxId}/send/${r.messageId}/cancel`, { method: "POST" }).then(() => toast({ text: tr("Schedule cancelled — message moved to Drafts") }), (e: Error) => toast({ text: e.message, kind: "error" })) } });
      else if (seconds > 0) {
        toast({ text: tr("Sending… ({n}s)", { n: seconds }), ttl: seconds * 1000, action: { label: tr("Undo"), run: () => void api(`mailboxes/${mailboxId}/send/${r.messageId}/cancel`, { method: "POST" }).then(() => toast({ text: tr("Sending cancelled — message moved to Drafts") }), (e: Error) => toast({ text: e.message, kind: "error" })) } });
      } else toast({ text: tr("Message sent") });
    } catch (e) {
      // No connection: it waits on this device and goes out when the connection is back (MailApp sends it).
      if (e instanceof ApiError && e.code === "offline" && sendBody && queueOfflineSend(mailboxId, sendBody, subject)) {
        dirty.current = false;
        onClose();
        toast({ text: tr("You're offline. It will be sent when you're back online.") });
        return;
      }
      if (wasDirty) dirty.current = true;
      toast({ text: e instanceof ApiError ? e.message : tr("Could not send"), kind: "error" });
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
    setUploads((u) => [...u, entry]);
    try {
      const lf = await api<{ id: string; url: string; expiresAt: string }>(`mailboxes/${mailboxId}/large-files`, { body: { filename: file.name, contentType: file.type || "application/octet-stream", sizeBytes: file.size, expiresInDays: LINK_DAYS } });
      entry.linkId = lf.id;
      let offset = 0, tries = 0;
      while (offset < file.size) {
        const res = await fetch(`/api/mailboxes/${mailboxId}/large-files/${lf.id}/chunk?offset=${offset}`, { method: "PUT", body: file.slice(offset, offset + LINK_CHUNK), headers: { "Content-Type": "application/octet-stream" }, credentials: "same-origin" }).catch(() => null);
        const data = res ? await res.json().catch(() => null) as { receivedBytes?: number; error?: { message: string } } | null : null;
        if (res?.ok && typeof data?.receivedBytes === "number") { offset = data.receivedBytes; tries = 0; entry.progress = offset / file.size; setUploads((u) => [...u]); continue; }
        if ((!res || res.status >= 500) && ++tries <= 5) { await new Promise((r) => setTimeout(r, 2000 * tries)); continue; }
        throw new Error(data?.error?.message ?? tr("Upload failed"));
      }
      await api(`mailboxes/${mailboxId}/large-files/${lf.id}/finish`, { method: "POST" });
      entry.progress = 1;
      setUploads((u) => [...u]);
      const until = fmtDate(lf.expiresAt, "dayMonth");
      if (plain) setPlainBody((cur) => `${cur.replace(/\s+$/, "")}

${file.name} (${formatSize(file.size)}): ${lf.url}
Download link, available until ${until}.
`);
      else editor.current?.insertAdjacentHTML("beforeend", `<div data-large-file="${lf.id}" style="border:1px solid #dfe3e8;border-radius:8px;padding:10px 12px;margin:10px 0;max-width:440px;font-family:Arial,sans-serif"><div style="font-weight:600">&#128206; <a href="${escapeHtml(lf.url)}">${escapeHtml(file.name)}</a></div><div style="color:#6b7280;font-size:12px">${formatSize(file.size)} · download link, available until ${escapeHtml(until)}</div></div><div><br></div>`);
      dirty.current = true;
      return entry;
    } catch (e) {
      entry.error = e instanceof Error ? e.message : tr("Upload failed");
      setUploads((u) => [...u]);
      return undefined;
    }
  }

  function uploadFile(file: File, inline = false): Promise<Upload | undefined> {
    if (!inline && file.size > ATTACH_LIMIT) return uploadLarge(file);
    return new Promise((resolve) => {
      const entry: Upload = { filename: file.name, sizeBytes: file.size, progress: 0 };
      if (!inline) setUploads((u) => [...u, entry]);
      const form = new FormData();
      form.append("file", file);
      if (inline) form.append("inline", "1");
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/mailboxes/${mailboxId}/attachments`);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && !inline) { entry.progress = e.loaded / e.total; setUploads((u) => [...u]); } };
      xhr.onload = () => {
        // A proxy in between can answer with an HTML page (413, 502): that is an error, not a crash that leaves the upload hanging.
        let data: { id?: string; error?: { message?: string } } | null = null;
        try { data = JSON.parse(xhr.responseText || "{}"); } catch { data = null; }
        if (xhr.status >= 300 || !data) entry.error = data?.error?.message ?? tr(xhr.status === 413 ? "The file is too large" : "Upload failed");
        else { entry.id = data.id; entry.progress = 1; dirty.current = true; }
        setUploads((u) => [...u]);
        resolve(xhr.status < 300 && data ? ({ ...entry, ...(data as object) } as Upload) : undefined);
      };
      xhr.onerror = () => { entry.error = tr("Network error"); setUploads((u) => [...u]); resolve(undefined); };
      xhr.send(form);
    });
  }

  async function insertImage(file: File) {
    const r = (await uploadFile(file, true)) as (Upload & { contentId?: string }) | undefined;
    if (!r?.id || !r.contentId) return toast({ text: tr("Image upload failed"), kind: "error" });
    setUploads((u) => [...u, { ...r, progress: 1, filename: `${r.filename} (inline)` }]);
    editor.current?.focus();
    document.execCommand("insertHTML", false, `<img src="/api/mailboxes/${mailboxId}/attachments/${r.id}" data-cid="${r.contentId}" alt="${r.filename.replace(/"/g, "")}" style="max-width:100%">`);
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
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : tr("Could not load templates"), kind: "error" }); }
  }

  async function insertTemplate(id: string) {
    setTemplates(null);
    let t: { subject: string; html: string | null; text: string | null; to: { name?: string; address: string }[]; cc: { name?: string; address: string }[]; bcc: { name?: string; address: string }[];
      attachments: { id: string; filename: string; sizeBytes: number; contentId: string | null; isInline: boolean }[] };
    try { t = await api(`mailboxes/${mailboxId}/templates/${id}/use`, { method: "POST" }); }
    catch (e) { toast({ text: e instanceof ApiError ? e.message : tr("Could not insert the template"), kind: "error" }); return; }
    const fmtList = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `"${a.name.replace(/"/g, "")}" <${a.address}>` : a.address)).join(", ");
    if (!subject.trim() && t.subject) setSubject(t.subject);
    if (!to.trim() && t.to.length) setTo(fmtList(t.to));
    if (!cc.trim() && t.cc.length) { setCc(fmtList(t.cc)); setShowCc(true); }
    if (!bcc.trim() && t.bcc.length) { setBcc(fmtList(t.bcc)); setShowCc(true); }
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
  const exec = (cmd: string, arg?: string) => { editor.current?.focus(); document.execCommand(cmd, false, arg); dirty.current = true; };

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
    if ((draftIdRef.current || unsaved.current()) && !(await askConfirm(tr("Discard this message? The draft will be deleted."), { title: "Discard draft", ok: "Discard", danger: true }))) return;
    if (draftIdRef.current) {
      try { await api(`mailboxes/${mailboxId}/drafts/${draftIdRef.current}`, { method: "DELETE" }); }
      catch (e) { if (!(e instanceof ApiError && e.status === 404)) { toast({ text: tr("Couldn't delete the draft: {error}", { error: (e as Error).message }), kind: "error" }); return; } }
    }
    dirty.current = false;
    onClose();
    toast({ text: tr("Draft discarded") });
  }

  return (
    <div
      className={`composer${dragging ? " dropzone" : ""}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); for (const f of e.dataTransfer.files) void uploadFile(f); } }}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); if (!e.repeat) void send(); } if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); void saveDraft(true); } }}
    >
      <div className="fields">
        <div className="field">
          <label>{tr("From")}</label>
          <select value={from} onChange={(e) => changeFrom(e.target.value)} style={{ border: 0, background: "transparent", padding: "7px 0" }}>
            {fromAddresses.map((a) => <option key={a}>{a}</option>)}
          </select>
          <span />
        </div>
        <RecipientField label={tr("To")} value={to} onChange={setTo} autoFocus={!init.to} />
        {showCc ? (<><RecipientField label={tr("Cc")} value={cc} onChange={setCc} /><RecipientField label={tr("Bcc")} value={bcc} onChange={setBcc} /></>)
          : <div style={{ padding: "2px 12px" }}><button className="btn btn-ghost" onClick={() => setShowCc(true)}>{tr("Cc / Bcc")}</button></div>}
        <div className="field"><label>{tr("Subject")}</label><input value={subject} onChange={(e) => setSubject(e.target.value)} aria-label={tr("Subject")} maxLength={998} /><span /></div>
      </div>
      {!plain && (
        <div className="fmtbar" role="toolbar" aria-label={tr("Formatting")}>
          <button title={tr("Bold (Ctrl+B)")} onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title={tr("Italic (Ctrl+I)")} onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title={tr("Underline (Ctrl+U)")} onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title={tr("Strikethrough")} onClick={() => exec("strikeThrough")}><Strikethrough {...I} /></button>
          <button title={tr("Subscript")} onClick={() => exec("subscript")}><Subscript {...I} /></button>
          <button title={tr("Superscript")} onClick={() => exec("superscript")}><Superscript {...I} /></button>
          <button title={tr(painter ? "Format painter: select the text to format (Esc to cancel)" : "Format painter: copy this formatting to other text")} aria-pressed={Boolean(painter)} className={painter ? "active" : undefined} onClick={pickFormat}><Paintbrush {...I} /></button>
          <span className="sep" />
          <select title={tr("Font")} onChange={(e) => exec("fontName", e.target.value)} defaultValue={prefs.compose.fontFamily}>
            {["Arial", "Verdana", "Georgia", "Times New Roman", "Courier New", "Tahoma", "Trebuchet MS"].map((f) => <option key={f}>{f}</option>)}
          </select>
          <select title={tr("Size")} onChange={(e) => exec("fontSize", e.target.value)} defaultValue="3">
            {[["1", "8pt"], ["2", "10pt"], ["3", "12pt"], ["4", "14pt"], ["5", "18pt"], ["6", "24pt"], ["7", "36pt"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <label title={tr("Text colour")} className="color"><Baseline {...I} /><input type="color" onChange={(e) => exec("foreColor", e.target.value)} /></label>
          <label title={tr("Highlight")} className="color"><Highlighter {...I} /><input type="color" defaultValue="#ffff00" onChange={(e) => exec("hiliteColor", e.target.value)} /></label>
          <span className="sep" />
          <button title={tr("Bulleted list")} onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title={tr("Numbered list")} onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title={tr("Align left")} onClick={() => exec("justifyLeft")}><AlignLeft {...I} /></button>
          <button title={tr("Center")} onClick={() => exec("justifyCenter")}><AlignCenter {...I} /></button>
          <button title={tr("Align right")} onClick={() => exec("justifyRight")}><AlignRight {...I} /></button>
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
          <button title={tr("Remove formatting")} onClick={() => exec("removeFormat")}><RemoveFormatting {...I} /></button>
          <button title={tr("Undo")} onClick={() => exec("undo")}><Undo2 {...I} /></button>
          <button title={tr("Redo")} onClick={() => exec("redo")}><Redo2 {...I} /></button>
          {(signatures.length > 0 || orgSig?.mode === "default") && (
            <select title={tr("Insert signature")} value="" onChange={(e) => { const s = e.target.value === "org" && orgSig ? orgSig : signatures.find((x) => x.id === e.target.value); if (s) exec("insertHTML", `<div data-signature="1">-- <br>${s.html}</div>`); }}>
              <option value="">{tr("Signature…")}</option>
              {orgSig?.mode === "default" && <option value="org">{tr("{name} (organization)", { name: orgSig.name })}</option>}
              {signatures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
        </div>
      )}
      {plain
        ? <textarea className="editor" value={plainBody} onChange={(e) => setPlainBody(e.target.value)} aria-label={tr("Message body")} />
        : <div className="editor" ref={editor} contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={tr("Message body")}
            style={{ fontFamily: prefs.compose.fontFamily, fontSize: prefs.compose.fontSize }} onInput={() => { dirty.current = true; }}
            onPaste={(e) => {
              // Paste images as inline attachments; other content goes through the browser (sanitized server-side on save).
              const img = [...e.clipboardData.files].find((f) => f.type.startsWith("image/"));
              if (img) { e.preventDefault(); void insertImage(img); }
            }} />}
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
                setUploads((list) => list.filter((x) => x !== u)); dirty.current = true;
                // A link: revoke it and take its card out of the message.
                if (u.linkId && u.linkId !== "pending") { void api(`mailboxes/${mailboxId}/large-files/${u.linkId}`, { method: "DELETE" }).catch(() => undefined); editor.current?.querySelector(`[data-large-file="${u.linkId}"]`)?.remove(); }
              }} aria-label={tr("Remove {name}", { name: u.filename })} title={tr("Remove {name}", { name: u.filename })}><X size={15} /></button>
            </span>
          ))}
        </div>
      )}
      <div className="foot">
        <button className="btn btn-primary" disabled={busy} onClick={() => void send()} title={tr("Send (Ctrl+Enter)")}>{tr("Send")}</button>
        <button className="btn" onClick={() => setScheduleOpen((v) => !v)}><CalendarClock {...I} />{tr("Send later")}</button>
        {scheduleOpen && (
          <span className="row">
            <input type="datetime-local" className="input" style={{ width: "auto" }} value={scheduleAt} min={toInput(new Date(Date.now() + 60_000))} onChange={(e) => setScheduleAt(e.target.value)} />
            <button className="btn" disabled={!scheduleAt || busy} onClick={() => void send(scheduleAt)}>{tr("Schedule")}</button>
            {sendLaterPresets().map(([label, at]) => (
              <button key={label} className="btn btn-ghost" disabled={busy} title={fmtDate(at)} onClick={() => void send(toInput(at))}>{tr(label)}</button>
            ))}
            <span className="muted" style={{ fontSize: 11 }}>{zone()}</span>
            <select className="input" style={{ width: "auto" }} aria-label={tr("Repeat")} value={repeat.freq} onChange={(e) => setRepeat({ ...repeat, freq: e.target.value as typeof repeat.freq })}>
              <option value="">{tr("Doesn't repeat")}</option><option value="daily">{tr("Every day")}</option><option value="weekdays">{tr("Every weekday")}</option><option value="weekly">{tr("Every week")}</option><option value="monthly">{tr("Every month")}</option>
            </select>
            {repeat.freq && (
              <>
                <select className="input" style={{ width: "auto" }} aria-label={tr("Ends")} value={repeat.end} onChange={(e) => setRepeat({ ...repeat, end: e.target.value as typeof repeat.end })}>
                  <option value="never">{tr("No end")}</option><option value="on">{tr("Until")}</option><option value="after">{tr("Number of times")}</option>
                </select>
                {repeat.end === "on" && <input type="date" className="input" style={{ width: "auto" }} aria-label={tr("Last day")} value={repeat.endsOn} onChange={(e) => setRepeat({ ...repeat, endsOn: e.target.value })} />}
                {repeat.end === "after" && <input type="number" className="input" style={{ width: 70 }} min={2} max={500} aria-label={tr("Number of sends")} value={repeat.count} onChange={(e) => setRepeat({ ...repeat, count: Number(e.target.value) })} />}
              </>
            )}
          </span>
        )}
        <button className="btn" onClick={() => fileInput.current?.click()} title={tr("Attach files (or drag & drop)")}><Paperclip {...I} />{tr("Attach")}</button>
        <button className="btn btn-ghost" title={tr("Attach your contact card (.vcf) for the address you're sending from")} onClick={async () => {
          try {
            const r = await api<{ id: string; filename: string; sizeBytes: number }>(`mailboxes/${mailboxId}/attachments/vcard`, { body: { from } });
            setUploads((u) => [...u, { id: r.id, filename: r.filename, sizeBytes: r.sizeBytes, progress: 1 }]);
            dirty.current = true;
          } catch (e) { toast({ text: e instanceof ApiError ? e.message : tr("Couldn't attach the vCard"), kind: "error" }); }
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
        {ai && <AiWriteButton getText={aiText} apply={aiApply} mailboxId={mailboxId} replyToMessageId={init.inReplyToMessageId} onError={(m) => toast({ text: m, kind: "error" })} />}
        <select className="btn" value={priority} onChange={(e) => setPriority(e.target.value as typeof priority)} title={tr("Priority")}>
          <option value="high">{tr("High priority")}</option><option value="normal">{tr("Normal priority")}</option><option value="low">{tr("Low priority")}</option>
        </select>
        <select className="btn" value={remindDays} onChange={(e) => setRemindDays(Number(e.target.value))} title={tr("Get a reminder if nobody replies")}>
          <option value={0}>{tr("No reply reminder")}</option><option value={1}>{tr("Remind if no reply in 1 day")}</option><option value={3}>{tr("Remind if no reply in 3 days")}</option><option value={7}>{tr("Remind if no reply in a week")}</option><option value={14}>{tr("Remind if no reply in 2 weeks")}</option>
        </select>
        <label className="row muted"><input type="checkbox" checked={receipt} onChange={(e) => setReceipt(e.target.checked)} /> {tr("Ask receipt")}</label>
        <label className="row muted" title={tr("Recipients get a link and read it on Relaymail; it expires and can't be forwarded, downloaded or printed")}>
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
        <button className="btn" title={tr("Send this message to everyone in a spreadsheet, personalized")} onClick={() => setMergeOpen(true)}>{tr("Mail merge…")}</button>
        {mergeOpen && <MailMergeDialog mailboxId={mailboxId} from={from} subject={subject} html={body()} attachmentIds={uploads.filter((u) => u.id && !u.linkId).map((u) => u.id!)}
          onClose={() => setMergeOpen(false)} onStarted={() => { setMergeOpen(false); void closeAfterMerge(); }} />}
        <button className="btn" onClick={() => void api(`mailboxes/${mailboxId}/drafts`, { body: { ...payload(), draftId: undefined, saveAsTemplate: true } }).then(() => toast({ text: tr("Saved to Templates") }), (e: Error) => toast({ text: tr("Couldn't save the template: {error}", { error: e.message }), kind: "error" }))}>{tr("Save as template")}</button>
        <span className="muted" style={{ marginLeft: "auto" }}>{status}</span>
        {canPopOut && <button className="btn btn-ghost" onClick={() => void popOut()} title={tr("Continue in a separate window")}>{tr("Pop out")}</button>}
        <button className="btn btn-ghost" onClick={() => void close()} title={tr("Close (saves draft)")}>{tr("Close")}</button>
        <button className="btn btn-ghost btn-danger" onClick={() => void discard()}>{tr("Discard")}</button>
      </div>
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { for (const f of e.target.files ?? []) void uploadFile(f); e.target.value = ""; }} />
      <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void insertImage(f); e.target.value = ""; }} />
    </div>
  );
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function htmlToPlain(html: string): string {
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
