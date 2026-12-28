"use client";
/**
 * More AI help in the reader (server: mail/ai.ts): a summary of the whole conversation that says which messages it
 * comes from, and tasks and dates found in a message, each added to ToDo or Calendar only after the person checks
 * it in a form. Shown only when AI help is on; nothing is sent until the person asks.
 */
import { useState } from "react";
import { CalendarPlus, ListPlus, X } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { fmt as fmtDate, fromInput, zone } from "../time";
import { Modal, useToast } from "./ui";

export type CitedMessage = { n: number; id: string; from: string; date: string };
export type ConversationSummary = { summary: string; messages: CitedMessage[]; total: number; left: number };
export type ProposedTask = { title: string; due: string | null; notes: string };
export type ProposedEvent = { title: string; start: string; end: string | null; allDay: boolean; location: string };
export type Proposals = { tasks: ProposedTask[]; events: ProposedEvent[]; timeZone: string };

/** The conversation summary with the messages it cites ([1], [2]…) listed under it. */
export function ConversationSummaryView({ data, onClose }: { data: ConversationSummary; onClose: () => void }) {
  return (
    <div className="ai-summary" aria-live="polite">
      <div className="ai-head"><strong>{t("Conversation summary")}</strong><span className="muted">{t("Written by AI. Check important details.")}</span>
        <button className="icon-btn" aria-label={t("Close")} onClick={onClose}><X size={14} /></button></div>
      <div className="ai-text">{data.summary}</div>
      <details className="ai-sources">
        <summary className="muted">{t("Based on {n} of {total} messages", { n: data.messages.length, total: data.total })}</summary>
        <ol style={{ margin: "6px 0 0", paddingLeft: 22 }}>
          {data.messages.map((m) => <li key={m.id} value={m.n}><span>{m.from || t("(unknown sender)")}</span> <span className="muted">· {fmtDate(m.date)}</span></li>)}
        </ol>
        {data.left > 0 && <p className="muted" role="note" style={{ margin: "6px 0 0" }}>{t("Older messages and signed or encrypted ones were left out.")}</p>}
      </details>
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
/** "YYYY-MM-DDTHH:MM" an hour later (wall time, no time zone involved). */
function hourLater(v: string): string {
  const d = new Date(`${v}:00Z`);
  d.setUTCHours(d.getUTCHours() + 1);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
const nextDay = (v: string) => { const d = new Date(`${v}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

type TaskForm = { kind: "task"; i: number; title: string; due: string; notes: string };
type EventForm = { kind: "event"; i: number; title: string; allDay: boolean; start: string; end: string; location: string };

/** The proposals, each with its button; the form checks the details before anything is created. */
export function ProposalsView({ data, subject, onClose }: { data: Proposals; subject: string; onClose: () => void }) {
  const toast = useToast();
  const [form, setForm] = useState<TaskForm | EventForm | null>(null);
  const [done, setDone] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const empty = !data.tasks.length && !data.events.length;

  const openTask = (p: ProposedTask, i: number) => setForm({ kind: "task", i, title: p.title, due: p.due ?? "", notes: p.notes });
  const openEvent = (p: ProposedEvent, i: number) => {
    const start = p.allDay ? p.start.slice(0, 10) : p.start;
    setForm({ kind: "event", i, title: p.title, allDay: p.allDay, start, end: p.end ?? (p.allDay ? start : hourLater(start)), location: p.location });
  };

  const save = async () => {
    if (!form || !form.title.trim()) return;
    setBusy(true);
    try {
      const link = `\n\n${t("From the email “{subject}”", { subject: subject || t("(no subject)") })}`;
      if (form.kind === "task") {
        const dueAt = form.due ? fromInput(`${form.due}T00:00`)?.toISOString() ?? null : null;
        await api("tasks", { body: { title: form.title.trim(), notes: `${form.notes}${link}`.trim(), dueAt } });
        toast({ text: t("Added to ToDo") });
      } else {
        const cals = await api<{ id: string; isDefault?: boolean; access?: string }[]>("calendars");
        const own = cals.filter((c) => !c.access || c.access === "owner");
        const cal = own.find((c) => c.isDefault) ?? own[0];
        if (!cal) throw new Error(t("You have no calendar to add it to"));
        let startsAt: string, endsAt: string;
        if (form.allDay) {
          const s = form.start.slice(0, 10), e = (form.end || s).slice(0, 10);
          startsAt = new Date(`${s}T00:00:00Z`).toISOString();
          endsAt = new Date(`${nextDay(e < s ? s : e)}T00:00:00Z`).toISOString();
        } else {
          const s = fromInput(form.start), e = fromInput(form.end || hourLater(form.start));
          if (!s || !e) throw new Error(t("Check the start and end"));
          if (e < s) throw new Error(t("End must be after start"));
          startsAt = s.toISOString(); endsAt = e.toISOString();
        }
        await api("calendar/events", { body: { calendarId: cal.id, title: form.title.trim(), location: form.location, description: link.trim(), allDay: form.allDay, startsAt, endsAt, timezone: zone(), reminderMinutes: form.allDay ? null : 15 } });
        toast({ text: t("Added to Calendar") });
      }
      setDone((d) => new Set(d).add(`${form.kind}:${form.i}`));
      setForm(null);
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setBusy(false); }
  };

  return (
    <div className="ai-summary" aria-live="polite">
      <div className="ai-head"><strong>{t("Tasks and dates")}</strong><span className="muted">{t("Found by AI. Check each one before adding it.")}</span>
        <button className="icon-btn" aria-label={t("Close")} onClick={onClose}><X size={14} /></button></div>
      {empty && <div className="muted">{t("No tasks or dates found in this message.")}</div>}
      <ul className="ai-proposals" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
        {data.tasks.map((p, i) => (
          <li key={`t${i}`} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <ListPlus size={15} strokeWidth={1.6} aria-hidden />
            <span style={{ flex: 1, minWidth: 160 }}>{p.title}{p.due && <span className="muted"> · {t("due {date}", { date: fmtDate(`${p.due}T12:00:00Z`, "dayMonth") })}</span>}</span>
            {done.has(`task:${i}`) ? <span className="muted">{t("Added")}</span>
              : <button type="button" className="btn" onClick={() => openTask(p, i)}>{t("Add to ToDo…")}</button>}
          </li>
        ))}
        {data.events.map((p, i) => (
          <li key={`e${i}`} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <CalendarPlus size={15} strokeWidth={1.6} aria-hidden />
            <span style={{ flex: 1, minWidth: 160 }}>{p.title} <span className="muted">· {p.allDay ? fmtDate(`${p.start}T12:00:00Z`, "dayMonth") : fmtDate(fromInput(p.start) ?? p.start)}{p.location ? ` · ${p.location}` : ""}</span></span>
            {done.has(`event:${i}`) ? <span className="muted">{t("Added")}</span>
              : <button type="button" className="btn" onClick={() => openEvent(p, i)}>{t("Add to Calendar…")}</button>}
          </li>
        ))}
      </ul>
      {form && (
        <Modal title={form.kind === "task" ? t("Add to ToDo") : t("Add to Calendar")} onClose={() => { if (!busy) setForm(null); }}>
          <form style={{ display: "grid", gap: 10, minWidth: "min(380px, 80vw)" }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <label style={{ display: "grid", gap: 4 }}><span>{t("Title")}</span>
              <input className="input" autoFocus required maxLength={500} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></label>
            {form.kind === "task" ? (
              <>
                <label style={{ display: "grid", gap: 4 }}><span>{t("Due date")}</span>
                  <input className="input" type="date" value={form.due} onChange={(e) => setForm({ ...form, due: e.target.value })} /></label>
                <label style={{ display: "grid", gap: 4 }}><span>{t("Notes")}</span>
                  <textarea className="input" rows={3} maxLength={5000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></label>
              </>
            ) : (
              <>
                <label className="row"><input type="checkbox" checked={form.allDay} onChange={(e) => setForm({ ...form, allDay: e.target.checked, start: e.target.checked ? form.start.slice(0, 10) : `${form.start.slice(0, 10)}T09:00`, end: e.target.checked ? form.end.slice(0, 10) : `${(form.end || form.start).slice(0, 10)}T10:00` })} /> {t("All day")}</label>
                <label style={{ display: "grid", gap: 4 }}><span>{t("Starts")}</span>
                  <input className="input" required type={form.allDay ? "date" : "datetime-local"} value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></label>
                <label style={{ display: "grid", gap: 4 }}><span>{t("Ends")}</span>
                  <input className="input" type={form.allDay ? "date" : "datetime-local"} value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} /></label>
                <label style={{ display: "grid", gap: 4 }}><span>{t("Location")}</span>
                  <input className="input" maxLength={500} value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></label>
                <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>{t("Times are in {zone}.", { zone: zone() })}</p>
              </>
            )}
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn" disabled={busy} onClick={() => setForm(null)}>{t("Cancel")}</button>
              <button type="submit" className="btn btn-primary" disabled={busy || !form.title.trim()}>{busy ? t("Saving…") : t("Add")}</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
