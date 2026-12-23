"use client";
/**
 * Pieces of a chat message beyond its text: emoji reactions (chips under the message, and the quick row with
 * "more" for the full picker), its files (images as thumbnails, other files as cards), and the "is typing" line.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, FileText, Plus, SmilePlus } from "lucide-react";
import { language, t } from "../i18n";
import { EmojiPicker, popoverPosition } from "../ui/EmojiPicker";
import { formatSize } from "../mail/types";
import type { ChatFile, Reaction } from "./types";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];

export const isPreviewable = (type: string) => /^image\/(png|jpe?g|gif|webp)$/i.test(type);

/** "Ann, Ben and 3 others", for who reacted, as a list in the app's language. */
function whoReacted(r: Reaction) {
  const more = r.count - r.names.length;
  const names = more > 0 ? [...r.names, more === 1 ? t("1 other") : t("{n} others", { n: more })] : r.names;
  try {
    return new Intl.ListFormat(language(), { style: "long", type: "conjunction" }).format(names);
  } catch {
    return names.length > 1 ? t("{names} and {last}", { names: names.slice(0, -1).join(", "), last: names[names.length - 1]! }) : names[0] ?? "";
  }
}

/** The chips under a message: emoji and count, pressed when it's yours; a click adds or takes back yours. */
export function Reactions({ reactions, onToggle, onAdd }: { reactions: Reaction[]; onToggle: (emoji: string) => void; onAdd: (anchor: HTMLElement) => void }) {
  if (!reactions.length) return null;
  return (
    <div className="chat-reactions">
      {reactions.map((r) => {
        const label = r.count === 1 ? t("{name} reacted with {emoji}", { name: whoReacted(r), emoji: r.emoji }) : t("{names} reacted with {emoji}", { names: whoReacted(r), emoji: r.emoji });
        return (
          <button key={r.emoji} type="button" className={`chat-reaction${r.mine ? " mine" : ""}`} aria-pressed={r.mine} title={label} aria-label={label}
            onClick={() => onToggle(r.emoji)}>
            <span className="chat-reaction-emoji">{r.emoji}</span><span>{r.count}</span>
          </button>
        );
      })}
      <button type="button" className="chat-reaction add" title={t("Add reaction")} aria-label={t("Add reaction")} onClick={(e) => onAdd(e.currentTarget)}><SmilePlus size={14} /></button>
    </div>
  );
}

const QUICK_W = 6 * 34 + 40, QUICK_H = 42;

/** The quick row of common reactions next to the message; "More reactions" opens the full picker. */
export function ReactionPicker({ anchor, onPick, onClose }: { anchor: HTMLElement; onPick: (emoji: string) => void; onClose: () => void }) {
  const [full, setFull] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // Placed once, where the button was when clicked (the message's toolbar may hide when the pointer leaves).
  const [pos] = useState(() => (typeof window === "undefined" ? null : popoverPosition(anchor.getBoundingClientRect(), QUICK_W, QUICK_H, window.innerWidth, window.innerHeight)));
  /**
   * Focus back where it was: the button that opened the picker. One in a message's toolbar shows only while focus
   * is in the message, so the message takes focus first.
   */
  const refocus = () => requestAnimationFrame(() => {
    if (!anchor.isConnected) return;
    anchor.closest<HTMLElement>(".chat-msg")?.focus({ preventScroll: true });
    anchor.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (full) return;
    box.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose(); };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [full, anchor, onClose]);
  if (full) return <EmojiPicker anchor={anchor} onClose={() => { onClose(); refocus(); }} onPick={(e) => { onPick(e); onClose(); refocus(); }} />;
  if (!pos) return null;
  return createPortal(
    <div ref={box} className="chat-quick-react" role="toolbar" aria-label={t("Add reaction")} style={{ left: pos.left, top: pos.top }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); onClose(); refocus(); }
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          const all = [...(box.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
          const i = all.indexOf(document.activeElement as HTMLButtonElement);
          all[(i + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length]?.focus();
        }
      }}>
      {QUICK_REACTIONS.map((e) => <button key={e} type="button" aria-label={e} title={e} onClick={() => { onPick(e); onClose(); refocus(); }}>{e}</button>)}
      <button type="button" className="more" title={t("More reactions")} aria-label={t("More reactions")} onClick={() => setFull(true)}><Plus size={16} /></button>
    </div>,
    document.body,
  );
}

/** A message's files: pictures as thumbnails (a click opens the full one), the rest as cards to download. */
export function MessageFiles({ messageId, files }: { messageId: string; files: ChatFile[] }) {
  if (!files.length) return null;
  return (
    <div className="chat-files">
      {files.map((f) => {
        const href = `/api/chat/messages/${messageId}/files/${f.id}`;
        if (f.scanStatus === "infected") return <span key={f.id} className="chat-file infected" title={t("A virus was found in this file")}><FileText size={18} /><span className="chat-file-name">{f.filename}</span><span className="muted">{t("virus detected")}</span></span>;
        if (isPreviewable(f.contentType)) {
          return (
            <a key={f.id} className="chat-image" href={href} target="_blank" rel="noopener noreferrer" title={f.filename}>
              {/* eslint-disable-next-line @next/next/no-img-element -- the file itself, served by the API; nothing to optimize */}
              <img src={href} alt={f.filename} loading="lazy" />
            </a>
          );
        }
        return (
          <a key={f.id} className="chat-file" href={`${href}?download=1`} title={t("Download {name}", { name: f.filename })} aria-label={t("Download {name}", { name: f.filename })}>
            <FileText size={18} />
            <span className="chat-file-name">{f.filename}</span>
            <span className="muted">{formatSize(f.sizeBytes)}</span>
            <Download size={15} className="chat-file-dl" />
          </a>
        );
      })}
    </div>
  );
}

/** "Ann is typing…", for the people typing in the conversation now. Not announced: it would repeat every few seconds. */
export function TypingLine({ names }: { names: string[] }) {
  const unknown = t("Unknown person");
  const n = names.map((x) => x || unknown);
  const text = !n.length ? "" : n.length === 1 ? t("{name} is typing…", { name: n[0]! })
    : n.length === 2 ? t("{a} and {b} are typing…", { a: n[0]!, b: n[1]! }) : t("Several people are typing…");
  return <div className="chat-typing">{text && <><span className="chat-typing-dots" aria-hidden="true"><i /><i /><i /></span>{text}</>}</div>;
}
