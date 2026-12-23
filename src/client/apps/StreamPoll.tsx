"use client";
/**
 * Polls on Streams posts (server: apps/stream-polls.ts): the editor used in the post box and in "Add poll", and
 * the poll on a post with its results (counts, percentages and who voted), voting and closing.
 */
import { useEffect, useState } from "react";
import { BarChart3, Check, Lock, Plus, X } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { fmt } from "../time";
import { askConfirm, errText } from "./dialogs";
import { t as tr } from "../i18n";

interface PollOption { id: string; label: string; votes: number; mine: boolean; names: string[] }
export interface Poll {
  id: string; question: string; multiple: boolean; closesAt: string | null; closedAt: string | null; closed: boolean; mineToClose: boolean;
  voters: number; options: PollOption[];
}
export interface PollDraft { question: string; options: string[]; multiple: boolean; closesAt: string }

const MAX_POLL_OPTIONS = 10;
export const emptyPoll = (): PollDraft => ({ question: "", options: ["", ""], multiple: false, closesAt: "" });
/** Ready to add: a question and at least two different options. */
export function pollReady(d: PollDraft) {
  const opts = d.options.map((o) => o.trim()).filter(Boolean);
  return !!d.question.trim() && opts.length >= 2 && new Set(opts.map((o) => o.toLowerCase())).size === opts.length;
}
/** What the server takes: the closing time from the local date-time field, empty options left out. */
export const pollBody = (d: PollDraft) => ({
  question: d.question.trim(), options: d.options.map((o) => o.trim()).filter(Boolean), multiple: d.multiple,
  closesAt: d.closesAt ? new Date(d.closesAt).toISOString() : null,
});

/** "2026-12-22T15:30", as the date-time field wants it, for a time from now on. */
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function PollEditor({ value, onChange, onRemove }: { value: PollDraft; onChange: (d: PollDraft) => void; onRemove?: () => void }) {
  const set = (p: Partial<PollDraft>) => onChange({ ...value, ...p });
  const setOption = (i: number, v: string) => set({ options: value.options.map((o, k) => (k === i ? v : o)) });
  const dupes = (() => { const seen = new Set<string>(); return value.options.map((o) => { const k = o.trim().toLowerCase(); if (!k) return false; const d = seen.has(k); seen.add(k); return d; }); })();
  return (
    <fieldset className="poll-editor">
      <legend className="sr-only">{tr("Poll")}</legend>
      <div className="row poll-editor-head">
        <BarChart3 size={16} strokeWidth={1.6} aria-hidden="true" />
        <input className="input" value={value.question} maxLength={300} placeholder={tr("Ask a question")} aria-label={tr("Poll question")} onChange={(e) => set({ question: e.target.value })} />
        {onRemove && <button type="button" className="icon-btn sm" title={tr("Remove poll")} aria-label={tr("Remove poll")} onClick={onRemove}><X size={15} /></button>}
      </div>
      {value.options.map((o, i) => (
        <div key={i} className="row poll-editor-option">
          <input className="input" value={o} maxLength={200} placeholder={tr("Option {n}", { n: i + 1 })} aria-label={tr("Option {n}", { n: i + 1 })} aria-invalid={dupes[i] || undefined}
            onChange={(e) => setOption(i, e.target.value)} />
          {value.options.length > 2 && <button type="button" className="icon-btn sm" title={tr("Remove option {n}", { n: i + 1 })} aria-label={tr("Remove option {n}", { n: i + 1 })} onClick={() => set({ options: value.options.filter((_, k) => k !== i) })}><X size={14} /></button>}
        </div>
      ))}
      {dupes.some(Boolean) && <p className="error poll-note" role="alert">{tr("Each option of a poll must be different")}</p>}
      <div className="row poll-editor-foot">
        {value.options.length < MAX_POLL_OPTIONS && <button type="button" className="btn btn-ghost" onClick={() => set({ options: [...value.options, ""] })}><Plus size={15} strokeWidth={1.6} />{tr("Add option")}</button>}
        <label className="row poll-check"><input type="checkbox" checked={value.multiple} onChange={(e) => set({ multiple: e.target.checked })} />{tr("Allow more than one choice")}</label>
        <label className="row poll-check">{tr("Closes")}
          <input type="datetime-local" className="input" value={value.closesAt} min={localInput(new Date())} onChange={(e) => set({ closesAt: e.target.value })} aria-label={tr("Closing time (optional)")} />
        </label>
      </div>
    </fieldset>
  );
}

/** "Add poll" for a post that has none: its author or a moderator. */
export function AddPollDialog({ postId, onClose, onAdded }: { postId: string; onClose: () => void; onAdded: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<PollDraft>(emptyPoll);
  const [busy, setBusy] = useState(false);
  const dirty = !!draft.question.trim() || draft.options.some((o) => o.trim());
  return (
    <Modal title={tr("Add poll")} onClose={onClose} dirty={dirty && !busy}>
      <PollEditor value={draft} onChange={setDraft} />
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn" onClick={onClose}>{tr("Cancel")}</button>
        <button className="btn btn-primary" disabled={busy || !pollReady(draft)} onClick={async () => {
          setBusy(true);
          try { await api(`streams/posts/${postId}/poll`, { body: pollBody(draft) }); onAdded(); }
          catch (e) { toast({ text: errText(e), kind: "error" }); }
          finally { setBusy(false); }
        }}>{busy ? tr("Saving…") : tr("Add poll")}</button>
      </div>
    </Modal>
  );
}

/** Whether the poll is closed, also once its closing time passes while it is on screen. */
function useClosed(poll: Poll) {
  const due = poll.closesAt ? new Date(poll.closesAt).getTime() : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (due === null || poll.closed || due <= now) return;
    // Looked at again when it is due, or within a minute (a computer that slept catches up).
    const timer = setTimeout(() => setNow(Date.now()), Math.min(due - now + 50, 60_000));
    return () => clearTimeout(timer);
  }, [due, poll.closed, now]);
  return poll.closed || (due !== null && due <= now);
}

/** The poll on a post: pick and vote (or change the vote) while open; results with who voted for each option. */
export function PollCard({ poll: given, canClose, onChanged }: { poll: Poll; canClose: boolean; onChanged: () => Promise<void> }) {
  const isClosed = useClosed(given);
  const poll = isClosed === given.closed ? given : { ...given, closed: isClosed };
  const toast = useToast();
  const mine = poll.options.filter((o) => o.mine).map((o) => o.id);
  const [picked, setPicked] = useState<string[] | null>(null); // null: as voted
  const [busy, setBusy] = useState(false);
  const [showVoters, setShowVoters] = useState(false);
  const choice = picked ?? mine;
  const voted = mine.length > 0;
  const changedChoice = picked !== null && (picked.length !== mine.length || picked.some((id) => !mine.includes(id)));
  const total = poll.options.reduce((n, o) => n + o.votes, 0);
  const run = async (p: Promise<unknown>) => {
    setBusy(true);
    try { await p; setPicked(null); await onChanged(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const toggle = (id: string) => setPicked(poll.multiple ? (choice.includes(id) ? choice.filter((x) => x !== id) : [...choice, id]) : [id]);
  const name = `poll-${poll.id}`;
  return (
    <section className={`poll-card${poll.closed ? " closed" : ""}`} aria-label={tr("Poll: {question}", { question: poll.question })}>
      <div className="row poll-head">
        <BarChart3 size={16} strokeWidth={1.6} aria-hidden="true" />
        <strong className="poll-question">{poll.question}</strong>
      </div>
      <div className="muted poll-meta">
        {poll.multiple ? tr("Choose one or more") : tr("Choose one")}
        {" · "}{poll.voters === 1 ? tr("1 person voted") : tr("{n} people voted", { n: poll.voters })}
        {poll.closed ? <> · <Lock size={11} strokeWidth={1.8} aria-hidden="true" /> {tr("Closed")}</>
          : poll.closesAt ? ` · ${tr("Closes {when}", { when: fmt(poll.closesAt, "dateTime") })}` : ""}
      </div>
      <div className="poll-options" role={poll.multiple ? "group" : "radiogroup"} aria-label={poll.question}>
        {poll.options.map((o) => {
          const pct = total ? Math.round((o.votes / total) * 100) : 0;
          const on = choice.includes(o.id);
          return (
            <label key={o.id} className={`poll-option${on ? " on" : ""}${poll.closed ? " readonly" : ""}`} title={o.names.join(", ") || undefined}>
              <span className="poll-bar" style={{ width: `${pct}%` }} aria-hidden="true" />
              {!poll.closed && <input type={poll.multiple ? "checkbox" : "radio"} name={name} checked={on} disabled={busy} onChange={() => toggle(o.id)} />}
              {poll.closed && o.mine && <><Check size={14} strokeWidth={2} aria-hidden="true" /><span className="sr-only">{tr("Your vote")}</span></>}
              <span className="poll-label">{o.label}</span>
              <span className="poll-count">{o.votes === 1 ? tr("1 vote · {pct}%", { pct }) : tr("{n} votes · {pct}%", { n: o.votes, pct })}</span>
              {showVoters && o.names.length > 0 && <span className="poll-voters muted">{o.names.join(", ")}</span>}
            </label>
          );
        })}
      </div>
      <div className="row poll-actions">
        {!poll.closed && (
          <button className="btn btn-primary" disabled={busy || !choice.length || (voted && !changedChoice) || (!voted && picked === null)}
            onClick={() => void run(api(`streams/polls/${poll.id}/vote`, { body: { optionIds: choice } }))}>{voted ? tr("Change vote") : tr("Vote")}</button>
        )}
        {!poll.closed && voted && <button className="btn btn-ghost" disabled={busy} onClick={() => void run(api(`streams/polls/${poll.id}/vote`, { body: { optionIds: [] } }))}>{tr("Remove my vote")}</button>}
        {total > 0 && <button className="btn btn-ghost" aria-expanded={showVoters} onClick={() => setShowVoters(!showVoters)}>{showVoters ? tr("Hide voters") : tr("Show voters")}</button>}
        {canClose && !poll.closed && (
          <button className="btn btn-ghost" disabled={busy} style={{ marginLeft: "auto" }} onClick={async () => {
            if (await askConfirm(tr("Close this poll? No one can vote after that."), { ok: tr("Close poll") })) void run(api(`streams/polls/${poll.id}/close`, { method: "POST" }));
          }}>{tr("Close poll")}</button>
        )}
      </div>
    </section>
  );
}
