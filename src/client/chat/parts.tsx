"use client";
/** Small pieces shared by the chat panel: avatars with presence, message text, times. */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { Hash, Lock, Users } from "lucide-react";
import { t } from "../i18n";
import { fmt, dayKey } from "../time";
import type { Kind, Presence } from "./types";

export const PRESENCE_LABEL: Record<Presence, string> = { available: "Available", busy: "Busy", away: "Away", idle: "Idle", offline: "Offline" };

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
/** A steady colour per person, from the app's palette. */
const HUES = ["#2563eb", "#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2", "#4b5563"];
const hueOf = (s: string) => HUES[[...s].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 7) % HUES.length]!;

export function PresenceDot({ presence, label = true }: { presence: Presence; label?: boolean }) {
  return <span className={`chat-dot ${presence}`} role={label ? "img" : undefined} aria-label={label ? t(PRESENCE_LABEL[presence]) : undefined} aria-hidden={label ? undefined : true} title={t(PRESENCE_LABEL[presence])} />;
}

export function Avatar({ name, presence, kind = "dm", visibility, size = 32 }: { name: string; presence?: Presence | null; kind?: Kind; visibility?: "public" | "private"; size?: number }) {
  const icon = kind === "channel" ? (visibility === "private" ? <Lock size={size * 0.5} /> : <Hash size={size * 0.5} />) : kind === "group" ? <Users size={size * 0.5} /> : null;
  return (
    <span className={`chat-avatar${icon ? " icon" : ""}`} style={{ width: size, height: size, fontSize: size * 0.4, ...(icon ? {} : { background: hueOf(name) }) }} aria-hidden="true">
      {icon ?? initials(name)}
      {presence && <PresenceDot presence={presence} label={false} />}
    </span>
  );
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/gi;
/** Text with links made clickable and @mentions of the given names highlighted. React escapes everything else. */
export function MessageText({ body, names = [] }: { body: string; names?: string[] }) {
  const mentionRe = names.length ? new RegExp(`(@(?:${[...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}))`, "g") : null;
  const withMentions = (s: string, key: string): ReactNode[] => (mentionRe ? s.split(mentionRe).map((part, i) => (i % 2 ? <span key={`${key}-${i}`} className="chat-mention">{part}</span> : <Fragment key={`${key}-${i}`}>{part}</Fragment>)) : [s]);
  const parts = body.split(URL_RE);
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return <Fragment key={i}>{withMentions(part, String(i))}</Fragment>;
        // Trailing punctuation belongs to the sentence, not the link.
        const m = /^(.*?)([.,;:!?)\]]*)$/.exec(part)!;
        return <Fragment key={i}><a href={m[1]} target="_blank" rel="noopener noreferrer nofollow">{m[1]}</a>{m[2]}</Fragment>;
      })}
    </>
  );
}

/** "Today", "Yesterday" or the date, for the separators between days. */
export function dayLabel(iso: string, now: number) {
  const d = new Date(iso);
  const today = dayKey(new Date(now));
  if (dayKey(d) === today) return t("Today");
  if (dayKey(d) === dayKey(new Date(now - 86_400_000))) return t("Yesterday");
  return fmt(d, "date");
}

/** Time for a list row: the time today, else the date. */
export function shortWhen(iso: string, now: number) {
  const d = new Date(iso);
  return dayKey(d) === dayKey(new Date(now)) ? fmt(d, "time") : fmt(d, "date");
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="chat-empty">
      <svg viewBox="0 0 120 90" aria-hidden="true">
        <ellipse className="ill-soft" cx="60" cy="80" rx="44" ry="6" />
        <rect className="ill-soft" x="18" y="16" width="64" height="40" rx="10" />
        <path className="ill-line" d="M28 16 h44 a10 10 0 0 1 10 10 v20 a10 10 0 0 1 -10 10 H44 l-12 10 v-10 h-4 a10 10 0 0 1 -10 -10 V26 a10 10 0 0 1 10 -10 Z" />
        <path className="ill-muted" d="M32 30 H68 M32 40 H56" />
        <path className="ill-line" d="M90 34 h12 a8 8 0 0 1 8 8 v12 a8 8 0 0 1 -8 8 h-2 v8 l-9 -8 h-1" />
      </svg>
      <strong>{title}</strong>
      {hint && <p className="muted">{hint}</p>}
      {action}
    </div>
  );
}

/**
 * `tick` (bumped on chat changes), moving at most once every `ms`: for what needn't follow every change. A change
 * is caught up at most `ms` later, however busy the chat is.
 */
export function useSlowTick(tick: number, ms: number) {
  const [slow, setSlow] = useState(tick);
  const latest = useRef(tick);
  useEffect(() => { latest.current = tick; }, [tick]);
  const behind = tick !== slow;
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(() => setSlow(latest.current), ms);
    return () => clearTimeout(timer);
  }, [behind, ms]);
  return slow;
}
