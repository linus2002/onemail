"use client";
/**
 * The message box: Enter sends, Shift+Enter starts a new line. Typing "@" offers the conversation's members in a
 * list floating above the box (arrows, Enter or Tab pick, Esc closes); picked people are sent as mentions while
 * their "@Name" is still in the text.
 *
 * Files (the clip button, dropped on the conversation, or pasted) upload at once, with their progress, as drafts of
 * the conversation; sending the message takes them along. While typing, the others are told every few seconds.
 */
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { FileText, Paperclip, SendHorizontal, X } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { useToast } from "../mail/ui";
import { formatSize } from "../mail/types";
import { isPreviewable } from "./ChatExtras";
import { Avatar } from "./parts";

export type Mentionable = { id: string; name: string };
export type ComposerHandle = { focus: () => void; addFiles: (files: File[]) => void };

const MAX = 4000;
const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 20;
/** How often "is typing" is sent while typing goes on. */
const TYPING_EVERY_MS = 3000;

type Upload = { key: number; name: string; size: number; type: string; progress: number; id?: string; error?: string; preview?: string; xhr?: XMLHttpRequest };
let nextKey = 1;

export function ChatComposer({ conversationId, members, placeholder, onSend, onTyping, ref }: {
  conversationId: string; members: Mentionable[]; placeholder: string; onSend: (body: string, mentions: string[], fileIds: string[]) => Promise<boolean>;
  onTyping?: () => void; ref?: Ref<ComposerHandle>;
}) {
  const toast = useToast();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const uploadsRef = useRef<Upload[]>([]);
  useEffect(() => { uploadsRef.current = uploads; }, [uploads]);
  const lastTyping = useRef(0);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Mentionable[]>([]);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const patch = (key: number, p: Partial<Upload>) => setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...p } : u)));
  const upload = (u: Upload, file: File) => {
    const form = new FormData();
    form.append("file", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/chat/conversations/${conversationId}/uploads`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) patch(u.key, { progress: Math.min(0.99, e.loaded / e.total) }); };
    xhr.onload = () => {
      let data: { id?: string; error?: { message?: string } } | null = null;
      try { data = JSON.parse(xhr.responseText || "{}"); } catch { data = null; }
      if (xhr.status >= 300 || !data?.id) patch(u.key, { xhr: undefined, error: data?.error?.message ? errText(new Error(data.error.message)) : t(xhr.status === 413 ? "The file is too large" : "Upload failed") });
      else patch(u.key, { xhr: undefined, id: data.id, progress: 1 });
    };
    xhr.onerror = () => patch(u.key, { xhr: undefined, error: t("Network error") });
    xhr.send(form);
    return xhr;
  };
  const addFiles = (files: File[]) => {
    if (!files.length) return;
    const big = files.filter((f) => f.size > MAX_FILE);
    if (big.length) toast({ text: t("Files are limited to 25 MB: {files}", { files: big.map((f) => f.name).join(", ") }), kind: "error" });
    const room = MAX_FILES - uploadsRef.current.length;
    const ok = files.filter((f) => f.size <= MAX_FILE);
    if (ok.length > room) toast({ text: t("A message can have at most 20 files"), kind: "error" });
    const added = ok.slice(0, Math.max(0, room)).map((f) => {
      const u: Upload = { key: nextKey++, name: f.name || t("Pasted image"), size: f.size, type: f.type, progress: 0, preview: isPreviewable(f.type) ? URL.createObjectURL(f) : undefined };
      u.xhr = upload(u, f);
      return u;
    });
    if (added.length) setUploads((list) => [...list, ...added]);
  };
  const discard = (u: Upload, server = true) => {
    u.xhr?.abort();
    if (u.preview) URL.revokeObjectURL(u.preview);
    if (u.id && server) void api(`chat/conversations/${conversationId}/uploads/${u.id}`, { method: "DELETE" }).catch(() => undefined);
  };
  // Leaving the conversation without sending: its uploads are taken back.
  useEffect(() => () => { for (const u of uploadsRef.current) discard(u); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useImperativeHandle(ref, () => ({ focus: () => box.current?.focus(), addFiles }));
  const busy = uploads.some((u) => !u.id && !u.error);
  const ready = uploads.filter((u) => u.id);

  const matches = query ? members.filter((m) => m.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(query.q.toLowerCase())) || m.name.toLowerCase().startsWith(query.q.toLowerCase())).slice(0, 8) : [];
  const listOpen = !!query && matches.length > 0;

  const look = (value: string, caret: number) => {
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(value.slice(0, caret));
    setQuery(m ? { start: caret - m[2]!.length - 1, q: m[2]! } : null);
    setActive(0);
  };
  const pick = (p: Mentionable) => {
    if (!query) return;
    const caret = box.current?.selectionStart ?? text.length;
    const insert = `@${p.name} `;
    const next = text.slice(0, query.start) + insert + text.slice(caret);
    setText(next);
    setPicked((x) => (x.some((y) => y.id === p.id) ? x : [...x, p]));
    setQuery(null);
    const at = query.start + insert.length;
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(at, at); });
  };
  const send = async () => {
    const body = text.trim();
    if ((!body && !ready.length) || sending || busy) return;
    setSending(true);
    const mentions = picked.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
    const ok = await onSend(body, mentions, ready.map((u) => u.id!)).catch(() => false);
    setSending(false);
    if (ok) {
      setText(""); setPicked([]); setQuery(null);
      // Sent files belong to the message now; failed ones are dropped with them.
      for (const u of uploads) discard(u, false);
      setUploads([]);
    }
    box.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (listOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => (i + 1) % matches.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => (i - 1 + matches.length) % matches.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(matches[active] ?? matches[0]!); return; }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setQuery(null); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
  };
  const listId = "chat-mention-list";

  return (
    <div className="chat-composer-wrap">
      {uploads.length > 0 && (
        <ul className="chat-uploads" aria-label={t("Files to send")}>
          {uploads.map((u) => (
            <li key={u.key} className={`chat-upload${u.error ? " failed" : ""}`} title={u.error ? `${u.name}: ${u.error}` : u.name}>
              {/* eslint-disable-next-line @next/next/no-img-element -- a blob: URL of the picked file, nothing to optimize */}
              {u.preview ? <img src={u.preview} alt="" /> : <FileText size={18} aria-hidden="true" />}
              <span className="chat-upload-text">
                <span className="chat-file-name">{u.name}</span>
                <span className="muted">{u.error ?? (u.id ? formatSize(u.size) : t("Uploading… {n}%", { n: Math.round(u.progress * 100) }))}</span>
              </span>
              {!u.id && !u.error && <progress max={1} value={u.progress} aria-label={t("Uploading {name}", { name: u.name })} />}
              <button type="button" className="tb" title={t("Remove {name}", { name: u.name })} aria-label={t("Remove {name}", { name: u.name })}
                onClick={() => { discard(u); setUploads((list) => list.filter((x) => x.key !== u.key)); }}><X size={14} /></button>
            </li>
          ))}
        </ul>
      )}
    <div className="chat-composer">
      {listOpen && (
        <ul className="chat-mention-list" id={listId} role="listbox" aria-label={t("Mention someone")}>
          {matches.map((m, i) => (
            <li key={m.id} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={i === active ? "active" : undefined}
              onMouseDown={(e) => { e.preventDefault(); pick(m); }}>
              <Avatar name={m.name} size={22} /><span>{m.name}</span>
            </li>
          ))}
        </ul>
      )}
      <textarea ref={box} dir="auto" value={text} rows={1} maxLength={MAX} placeholder={placeholder} aria-label={placeholder}
        role="combobox" aria-expanded={listOpen} aria-controls={listOpen ? listId : undefined} aria-autocomplete="list"
        aria-activedescendant={listOpen ? `${listId}-${active}` : undefined}
        onChange={(e) => {
          setText(e.target.value);
          look(e.target.value, e.target.selectionStart);
          if (onTyping && e.target.value.trim() && Date.now() - lastTyping.current > TYPING_EVERY_MS) { lastTyping.current = Date.now(); onTyping(); }
        }}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.length) { e.preventDefault(); addFiles(files); }
        }}
        onKeyDown={onKeyDown} onBlur={() => setQuery(null)} />
      <label className="tb chat-attach" title={t("Attach files (up to 25 MB each)")}>
        <Paperclip size={17} aria-hidden="true" />
        <input type="file" multiple className="sr-only" aria-label={t("Attach files (up to 25 MB each)")} onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </label>
      <button type="button" className="tb chat-send" title={t("Send (Enter)")} aria-label={t("Send (Enter)")} disabled={(!text.trim() && !ready.length) || sending || busy} onClick={() => void send()}>
        <SendHorizontal size={17} />
      </button>
    </div>
    </div>
  );
}
