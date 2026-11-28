"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarPlus, ChevronLeft, ChevronRight, MoreVertical, Plus } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, hourLabel, toInput, toWallDate, weekStart, zone } from "../time";

interface Calendar { id: string; name: string; color: string; isDefault: boolean; visible: boolean }
interface Occ {
  id: string; calendarId: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean;
  rrule: string | null; reminderMinutes: number | null; attendees: { email: string; name?: string; status: string }[]; organizer?: string | null; occurrence: string; color: string; seriesStartsAt?: string; seriesEndsAt?: string;
}
/**
 * Layout works on "wall dates": browser-local Date objects whose fields show
 * the clock in the chosen time zone (Settings → Language & region). ws/we are
 * an occurrence's start/end as wall dates; API calls convert back.
 */
type WOcc = Occ & { ws: Date; we: Date };
type ViewKind = "day" | "week" | "month" | "agenda";
const HOUR_H = 52;


const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
/** Weekday names in the chosen language, starting with the chosen first day of the week. */
const weekdayNames = () => Array.from({ length: 7 }, (_, i) => fmtDate(new Date(Date.UTC(2023, 0, 1 + ((i + weekStart()) % 7), 12)), "weekdayShort"));
const dowName = (d: Date) => fmtDate(new Date(Date.UTC(2023, 0, 1 + d.getDay(), 12)), "weekdayShort");
/** Format a wall date (convert to the real instant first). */
const fmtWall = (w: Date, style: Parameters<typeof fmtDate>[1]) => fmtDate(fromWallDate(w), style);

function range(view: ViewKind, cursor: Date): { from: Date; to: Date; days: Date[] } {
  if (view === "day") { const f = startOfDay(cursor); return { from: f, to: addDays(f, 1), days: [f] }; }
  if (view === "week") { const f = addDays(startOfDay(cursor), -((cursor.getDay() - weekStart() + 7) % 7)); return { from: f, to: addDays(f, 7), days: Array.from({ length: 7 }, (_, i) => addDays(f, i)) }; }
  if (view === "agenda") { const f = startOfDay(cursor); return { from: f, to: addDays(f, 60), days: [] }; }
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const f = addDays(first, -((first.getDay() - weekStart() + 7) % 7));
  return { from: f, to: addDays(f, 42), days: Array.from({ length: 42 }, (_, i) => addDays(f, i)) };
}

const REPEAT: [string, string][] = [["", "Does not repeat"], ["FREQ=DAILY", "Daily"], ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "Every weekday (Mon–Fri)"], ["FREQ=WEEKLY", "Weekly"], ["FREQ=MONTHLY", "Monthly"], ["FREQ=YEARLY", "Yearly"]];
const REMIND: [string, string][] = [["", "No reminder"], ["0", "At start time"], ["5", "5 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["1440", "1 day before"]];

export function CalendarApp() {
  const toast = useToast();
  const menu = useMenu();
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [view, setView] = useState<ViewKind>("month");
  const [cursor, setCursor] = useState(() => toWallDate(new Date()));
  const [events, setEvents] = useState<WOcc[]>([]);
  const [edit, setEdit] = useState<Partial<Occ> & { startsAt: string; endsAt: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const importTarget = useRef<string | null>(null);
  const { from, to, days } = useMemo(() => range(view, cursor), [view, cursor]);

  const loadCalendars = useCallback(() => api<Calendar[]>("calendars").then(setCalendars), []);
  const load = useCallback(() => {
    api<Occ[]>(`calendar/events?from=${fromWallDate(from).toISOString()}&to=${fromWallDate(to).toISOString()}`)
      .then((list) => setEvents(list.map((e) => ({ ...e, ws: toWallDate(e.startsAt), we: toWallDate(e.endsAt) }))), (e: Error) => toast({ text: e.message }));
  }, [from, to, toast]);
  useEffect(() => { void loadCalendars(); }, [loadCalendars]);
  useEffect(() => { load(); }, [load, calendars]);

  const title = view === "day" ? `${fmtWall(cursor, "weekday")}, ${fmtWall(cursor, "dateLong")}`
    : view === "week" ? `${fmtWall(days[0]!, "dayMonth")} – ${fmtWall(days[6]!, "dateLong")}`
      : view === "agenda" ? "Next 60 days" : fmtWall(cursor, "monthYear");
  const step = (dir: number) => setCursor((c) => view === "month" ? new Date(c.getFullYear(), c.getMonth() + dir, 1) : addDays(c, dir * (view === "week" ? 7 : view === "agenda" ? 60 : 1)));

  /** `start` is a wall date. */
  const newEvent = (start: Date, allDay = false) => {
    const s = allDay ? startOfDay(start) : start;
    const e = allDay ? addDays(s, 1) : new Date(s.getTime() + 3600_000);
    setEdit({ calendarId: calendars.find((c) => c.isDefault)?.id ?? calendars[0]?.id, title: "", description: "", location: "", allDay, rrule: null, reminderMinutes: 15, attendees: [],
      startsAt: fromWallDate(s).toISOString(), endsAt: fromWallDate(e).toISOString() });
  };

  const dayEvents = (d: Date) => events.filter((e) => {
    const s = e.ws, en = e.we;
    return s < addDays(startOfDay(d), 1) && (en > startOfDay(d) || (sameDay(s, d) && s.getTime() === en.getTime()));
  });

  async function onImport(file: File) {
    try {
      const r = await api<{ imported: number }>(`calendars/${importTarget.current}/import`, { body: { text: await file.text() } });
      toast({ text: `Imported ${r.imported} events` });
      load();
    } catch (e) { toast({ text: (e as Error).message }); }
  }

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => { const w = toWallDate(new Date()); w.setHours(w.getHours() + 1, 0, 0, 0); newEvent(w); }}><CalendarPlus size={16} strokeWidth={1.6} />New Event</button>
        <div className="section-title">My calendars<button className="icon-btn sm" title="New calendar" onClick={async () => {
          const name = prompt("Calendar name");
          if (!name) return;
          const colors = ["#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2", "#2563eb"];
          try { await api("calendars", { body: { name, color: colors[calendars.length % colors.length] } }); await loadCalendars(); } catch (e) { toast({ text: (e as Error).message }); }
        }}><Plus size={16} strokeWidth={1.6} /></button></div>
        <div className="cal-list">
          {calendars.map((c) => (
            <label key={c.id}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { await api(`calendars/${c.id}`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.name}</span>
              <button className="icon-btn sm" title="Calendar options" onClick={(e) => { e.preventDefault(); menu.openAt(e.currentTarget, [
                { label: "Export as .ics", onClick: () => { window.location.href = `/api/calendars/${c.id}/export`; } },
                { label: "Import .ics file…", onClick: () => { importTarget.current = c.id; fileRef.current?.click(); } },
                { label: "Rename…", onClick: async () => { const name = prompt("Calendar name", c.name); if (name) { await api(`calendars/${c.id}`, { method: "PATCH", body: { name } }); await loadCalendars(); } } },
                ...(c.isDefault ? [] : [{ label: "Delete calendar", danger: true, onClick: async () => { if (confirm(`Delete "${c.name}" and all its events?`)) { await api(`calendars/${c.id}`, { method: "DELETE" }); await loadCalendars(); } } }]),
              ]); }}><MoreVertical size={17} strokeWidth={1.6} /></button>
            </label>
          ))}
        </div>
        <input ref={fileRef} type="file" accept=".ics,text/calendar" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImport(f); e.target.value = ""; }} />
      </aside>

      <div className="app-main">
        <div className="app-toolbar">
          <button className="btn" onClick={() => setCursor(toWallDate(new Date()))}>Today</button>
          <span className="muted" style={{ fontSize: 11 }} title="Change it in Settings → Language & region">{zone()}</span>
          <button className="icon-btn" onClick={() => step(-1)} aria-label="Previous"><ChevronLeft size={16} strokeWidth={1.6} /></button>
          <button className="icon-btn" onClick={() => step(1)} aria-label="Next"><ChevronRight size={16} strokeWidth={1.6} /></button>
          <h2>{title}</h2>
          <div className="seg" style={{ marginLeft: "auto" }}>
            {(["day", "week", "month", "agenda"] as ViewKind[]).map((v) => <button key={v} className={view === v ? "on" : ""} onClick={() => setView(v)}>{v[0]!.toUpperCase() + v.slice(1)}</button>)}
          </div>
        </div>
        <div className="app-body">
          {view === "month" && (
            <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
              <div className="cal-dow">{weekdayNames().map((d) => <div key={d}>{d}</div>)}</div>
              <div className="cal-month" style={{ flex: 1 }}>
                {days.map((d) => {
                  const list = dayEvents(d);
                  return (
                    <div key={d.toISOString()} className={`cal-cell${d.getMonth() !== cursor.getMonth() ? " other" : ""}${sameDay(d, toWallDate(new Date())) ? " today" : ""}`} onClick={() => newEvent(addDays(d, 0), true)}>
                      <div className="num">{d.getDate()}</div>
                      {list.slice(0, 4).map((e) => (
                        <button key={e.id + e.occurrence} className={`ev-chip${e.allDay ? "" : " timed"}`} style={{ background: e.color, ["--dot" as string]: e.color }} onClick={(ev) => { ev.stopPropagation(); setEdit(e); }}>
                          {!e.allDay && fmtDate(e.startsAt, "time") + " "}{e.title}
                        </button>
                      ))}
                      {list.length > 4 && <button className="ev-chip timed" style={{ ["--dot" as string]: "transparent" }} onClick={(ev) => { ev.stopPropagation(); setCursor(d); setView("day"); }}>+{list.length - 4} more</button>}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {(view === "week" || view === "day") && <TimeGrid days={days} events={events} onSlot={(d) => newEvent(d)} onAllDay={(d) => newEvent(d, true)} onOpen={setEdit} />}
          {view === "agenda" && (
            <div>
              {Array.from({ length: 60 }, (_, i) => addDays(from, i)).map((d) => {
                const list = dayEvents(d);
                if (!list.length) return null;
                return (
                  <div key={d.toISOString()}>
                    <div className="group-head" style={{ position: "static" }}>{fmtWall(d, "weekday")}, {fmtWall(d, "dateLong")}</div>
                    {list.map((e) => (
                      <div key={e.id + e.occurrence} className="item-row" onClick={() => setEdit(e)}>
                        <span className="dot" style={{ width: 10, height: 10, borderRadius: 5, background: e.color }} />
                        <span style={{ width: 160 }} className="muted">{e.allDay ? "All day" : `${fmtDate(e.startsAt, "time")} – ${fmtDate(e.endsAt, "time")}`}</span>
                        <span className="grow ellipsis">{e.title}{e.location && <span className="muted"> · {e.location}</span>}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
              {events.length === 0 && <div className="empty">No events in the next 60 days.</div>}
            </div>
          )}
        </div>
      </div>
      {edit && <EventEditor calendars={calendars} initial={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
      {menu.node}
    </div>
  );
}

function TimeGrid({ days, events, onSlot, onAllDay, onOpen }: { days: Date[]; events: WOcc[]; onSlot: (d: Date) => void; onAllDay: (d: Date) => void; onOpen: (e: Occ) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = HOUR_H * 7.5; }, []);
  const now = toWallDate(new Date());
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="cal-week-head" style={{ ["--days" as string]: days.length }}>
        <div style={{ borderLeft: 0 }} />
        {days.map((d) => (
          <div key={d.toISOString()} className={sameDay(d, now) ? "today" : ""}>
            <div className="muted" style={{ fontSize: 11 }}>{dowName(d)}</div><div className="d">{d.getDate()}</div>
            <div style={{ minHeight: 24 }} onClick={() => onAllDay(d)}>
              {events.filter((e) => e.allDay && e.ws < addDays(d, 1) && e.we > d).map((e) => (
                <button key={e.id + e.occurrence} className="ev-chip" style={{ background: e.color }} onClick={(ev) => { ev.stopPropagation(); onOpen(e); }}>{e.title}</button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div ref={scroller} style={{ flex: 1, overflowY: "auto" }}>
        <div className="cal-week" style={{ ["--days" as string]: days.length }}>
          <div>{Array.from({ length: 24 }, (_, h) => <div key={h} className="hour">{h === 0 ? "" : hourLabel(h)}</div>)}</div>
          {days.map((d) => (
            <div key={d.toISOString()} className="col">
              {Array.from({ length: 24 }, (_, h) => <div key={h} className="slot" onClick={() => onSlot(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h))} />)}
              {sameDay(d, now) && <div className="now-line" style={{ top: (now.getHours() + now.getMinutes() / 60) * HOUR_H }} />}
              {events.filter((e) => !e.allDay && sameDay(e.ws, d)).map((e) => {
                const s = e.ws, en = e.we;
                const top = (s.getHours() + s.getMinutes() / 60) * HOUR_H;
                const h = Math.max(22, ((en.getTime() - s.getTime()) / 3600_000) * HOUR_H - 2);
                return (
                  <button key={e.id + e.occurrence} className="ev" style={{ top, height: h, background: e.color }} onClick={() => onOpen(e)}>
                    <div style={{ fontWeight: 500 }}>{e.title}</div>
                    <div>{fmtDate(e.startsAt, "time")}{e.location ? ` · ${e.location}` : ""}</div>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function EventEditor({ calendars, initial, onClose, onSaved }: { calendars: Calendar[]; initial: Partial<Occ> & { startsAt: string; endsAt: string }; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const isNew = !initial.id;
  // Invitations from someone else: details belong to the organizer (server enforces this too).
  const ro = Boolean(initial.organizer);
  // For recurring events, edit the series using its original first occurrence time.
  const [f, setF] = useState({
    calendarId: initial.calendarId ?? calendars[0]?.id ?? "", title: initial.title ?? "", description: initial.description ?? "", location: initial.location ?? "",
    allDay: Boolean(initial.allDay), start: new Date(initial.seriesStartsAt ?? initial.startsAt), end: new Date(initial.seriesEndsAt ?? initial.endsAt), rrule: initial.rrule ?? "",
    reminder: initial.reminderMinutes === null || initial.reminderMinutes === undefined ? "" : String(initial.reminderMinutes),
    attendees: (initial.attendees ?? []).map((a) => a.email).join(", "),
  });
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    // All-day events run from midnight to midnight on the wall clock of the chosen zone.
    const ws = toWallDate(f.start), we = toWallDate(f.end);
    const start = f.allDay ? fromWallDate(startOfDay(ws)) : f.start;
    const end = f.allDay ? fromWallDate(addDays(startOfDay(we), sameDay(ws, we) ? 1 : 0)) : f.end;
    const body = {
      calendarId: f.calendarId, title: f.title, description: f.description, location: f.location, allDay: f.allDay,
      startsAt: start.toISOString(), endsAt: end.toISOString(),
      timezone: zone(), // repeats are expanded on this zone's clock rrule: f.rrule || null, reminderMinutes: f.reminder === "" ? null : Number(f.reminder),
      attendees: f.attendees.split(/[,;\s]+/).filter(Boolean).map((email) => ({ email, status: "needs_action" })),
    };
    try {
      await api(isNew ? "calendar/events" : `calendar/events/${initial.id}`, { method: isNew ? "POST" : "PUT", body });
      onSaved();
      toast({ text: isNew ? "Event created" : "Event updated" });
    } catch (e) { setError(e instanceof ApiError ? e.message : String(e)); }
  }
  async function remove(onlyThis: boolean) {
    await api(`calendar/events/${initial.id}${onlyThis ? `?occurrence=${encodeURIComponent(initial.occurrence!)}` : ""}`, { method: "DELETE" });
    onSaved();
    toast({ text: "Event deleted" });
  }
  const setDate = (key: "start" | "end", v: string) => { const d = fromInput(f.allDay ? `${v}T00:00` : v); if (d) setF((x) => ({ ...x, [key]: d, ...(key === "start" && d >= x.end ? { end: new Date(d.getTime() + 3600_000) } : {}) })); };

  return (
    <Modal title={isNew ? "New event" : "Edit event"} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {ro && <div className="banner">Invitation from {initial.organizer}. You can change the calendar and your reminder; to change your response, use the invitation email.</div>}
        <input className="input" disabled={ro} placeholder="Add title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} autoFocus style={{ fontSize: 14 }} />
        <label className="row muted"><input type="checkbox" disabled={ro} className="check" checked={f.allDay} onChange={(e) => setF({ ...f, allDay: e.target.checked })} /> All day</label>
        <div className="row">
          <input className="input" disabled={ro} type={f.allDay ? "date" : "datetime-local"} value={toInput(f.start, !f.allDay)} onChange={(e) => setDate("start", e.target.value)} />
          <span className="muted">to</span>
          <input className="input" disabled={ro} type={f.allDay ? "date" : "datetime-local"} value={toInput(f.end, !f.allDay)} onChange={(e) => setDate("end", e.target.value)} />
        </div>
        {!isNew && initial.rrule && <div className="muted" style={{ fontSize: 11 }}>Editing the whole series (dates shown are the first occurrence).</div>}
        <div className="row">
          <select className="input" disabled={ro} value={f.rrule} onChange={(e) => setF({ ...f, rrule: e.target.value })}>
            {REPEAT.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            {f.rrule && !REPEAT.some(([v]) => v === f.rrule) && <option value={f.rrule}>Custom ({f.rrule})</option>}
          </select>
          <select className="input" value={f.reminder} onChange={(e) => setF({ ...f, reminder: e.target.value })}>{REMIND.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </div>
        <select className="input" value={f.calendarId} onChange={(e) => setF({ ...f, calendarId: e.target.value })}>{calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <input className="input" disabled={ro} placeholder="Location" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} />
        <input className="input" disabled={ro} placeholder="Invite guests (email addresses) — they receive an email invitation" value={f.attendees} onChange={(e) => setF({ ...f, attendees: e.target.value })} />
        <textarea className="input" disabled={ro} rows={4} placeholder="Description" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        {!isNew && (initial.attendees ?? []).length > 0 && (
          <div style={{ display: "grid", gap: 4 }}>
            <span className="muted" style={{ fontSize: 11 }}>Guest responses</span>
            {(initial.attendees ?? []).map((a) => (
              <div key={a.email} className="row" style={{ justifyContent: "space-between" }}>
                <span className="ellipsis">{a.name ? `${a.name} <${a.email}>` : a.email}</span>
                <span className={`att-status ${a.status}`}>{({ accepted: "Going", tentative: "Maybe", declined: "Not going", needs_action: "Awaiting" } as Record<string, string>)[a.status] ?? a.status}</span>
              </div>
            ))}
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            {!isNew && <button type="button" className="btn btn-danger" onClick={() => void remove(false)}>{initial.rrule ? "Delete series" : "Delete"}</button>}
            {!isNew && initial.rrule && <button type="button" className="btn btn-danger" onClick={() => void remove(true)}>Delete this occurrence</button>}
          </div>
          <div className="row"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary">Save</button></div>
        </div>
      </form>
    </Modal>
  );
}
