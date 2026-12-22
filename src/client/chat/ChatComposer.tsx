"use client";
/**
 * The message box: Enter sends, Shift+Enter starts a new line. Typing "@" offers the conversation's members in a
 * list floating above the box (arrows, Enter or Tab pick, Esc closes); picked people are sent as mentions while
 * their "@Name" is still in the text.
 */
import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { SendHorizontal } from "lucide-react";
import { t } from "../i18n";
import { Avatar } from "./parts";

export type Mentionable = { id: string; name: string };
export type ComposerHandle = { focus: () => void };

const MAX = 4000;

export function ChatComposer({ members, placeholder, onSend, ref }: {
  members: Mentionable[]; placeholder: string; onSend: (body: string, mentions: string[]) => Promise<boolean>; ref?: Ref<ComposerHandle>;
}) {
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Mentionable[]>([]);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  const [sending, setSending] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => box.current?.focus() }), []);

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
    if (!body || sending) return;
    setSending(true);
    const mentions = picked.filter((p) => body.includes(`@${p.name}`)).map((p) => p.id);
    const ok = await onSend(body, mentions).catch(() => false);
    setSending(false);
    if (ok) { setText(""); setPicked([]); setQuery(null); }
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
      <textarea ref={box} value={text} rows={1} maxLength={MAX} placeholder={placeholder} aria-label={placeholder}
        role="combobox" aria-expanded={listOpen} aria-controls={listOpen ? listId : undefined} aria-autocomplete="list"
        aria-activedescendant={listOpen ? `${listId}-${active}` : undefined}
        onChange={(e) => { setText(e.target.value); look(e.target.value, e.target.selectionStart); }}
        onKeyDown={onKeyDown} onBlur={() => setQuery(null)} />
      <button type="button" className="tb chat-send" title={t("Send (Enter)")} aria-label={t("Send (Enter)")} disabled={!text.trim() || sending} onClick={() => void send()}>
        <SendHorizontal size={17} />
      </button>
    </div>
  );
}
