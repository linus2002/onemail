"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarPlus, ChevronLeft, ChevronRight, MoreVertical, Plus } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, hourLabel, overrideZone, toInput, toWallDate, weekStart, zone } from "../time";
import { askChoice, askConfirm, askPrompt, errText } from "./dialogs";

interface Calendar { id: string; name: string; color: string; isDefault: boolean; visible: boolean; access?: "owner" | "edit" | "view" | "free_busy"; owner?: { name: string; email: string }; group?: boolean; feed?: { detail: "full" | "busy" } | null }
interface Occ {
  id: string; calendarId: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean;
  rrule: string | null; reminderMinutes: number | null; showAs?: "busy" | "free" | "out_of_office"; attendees: { email: string; name?: string; status: string }[]; organizer?: string | null; occurrence: string; color: string; seriesStartsAt?: string; seriesEndsAt?: string;
  access?: "owner" | "edit" | "view" | "free_busy";
  proposals?: { email: string; name?: string; startsAt: string; endsAt: string; comment?: string }[];
}
/**
 * Layout works on "wall dates": browser-local Date objects whose fields show
 * the clock in the chosen time zone (Settings → Language & region). ws/we are
 * an occurrence's start/end as wall dates; API calls convert back.
 */
type WOcc = Occ & { ws: Date; we: Date };
type ViewKind = "day" | "workweek" | "week" | "month" | "year" | "agenda";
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
  // Work week: Monday to Friday of the cursor's week, whatever the first day of the week is.
  if (view === "workweek") { const f = addDays(startOfDay(cursor), -((cursor.getDay() + 6) % 7)); return { from: f, to: addDays(f, 5), days: Array.from({ length: 5 }, (_, i) => addDays(f, i)) }; }
  if (view === "year") { const f = new Date(cursor.getFullYear(), 0, 1); return { from: f, to: new Date(cursor.getFullYear() + 1, 0, 1), days: [] }; }
  if (view === "agenda") { const f = startOfDay(cursor); return { from: f, to: addDays(f, 60), days: [] }; }
  const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const f = addDays(first, -((first.getDay() - weekStart() + 7) % 7));
  return { from: f, to: addDays(f, 42), days: Array.from({ length: 42 }, (_, i) => addDays(f, i)) };
}

const REPEAT: [string, string][] = [["", "Does not repeat"], ["FREQ=DAILY", "Daily"], ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "Every weekday (Mon–Fri)"], ["FREQ=WEEKLY", "Weekly"], ["FREQ=MONTHLY", "Monthly"], ["FREQ=YEARLY", "Yearly"]];
const REMIND: [string, string][] = [["", "No reminder"], ["0", "At start time"], ["5", "5 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["1440", "1 day before"]];

/**
 * `openEventId` (or `?event=<id>` in the page URL) opens that event's editor once loaded, e.g. from
 * a calendar notification. `openAt` (ISO start of the occurrence) picks the occurrence of a repeating
 * event; without it the next occurrence from now is used. `onOpenedEvent` is called once handled,
 * so the parent can clear the prop.
 */
export function CalendarApp({ openEventId, openAt, onOpenedEvent }: { openEventId?: string | null; openAt?: string | null; onOpenedEvent?: () => void } = {}) {
  const toast = useToast();
  const menu = useMenu();
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [view, setView] = useState<ViewKind>("month");
  // View in another time zone (just here, not a setting); restored when leaving the calendar.
  const [homeZone] = useState(() => zone());
  const [viewZone, setViewZone] = useState<string | null>(null);
  const [zoneTick, setZoneTick] = useState(0);
  useEffect(() => { overrideZone(viewZone); setZoneTick((n) => n + 1); }, [viewZone]);
  useEffect(() => () => overrideZone(null), []);
  const [cursor, setCursor] = useState(() => toWallDate(new Date()));
  const [events, setEvents] = useState<WOcc[]>([]);
  const [edit, setEditRaw] = useState<Partial<Occ> & { startsAt: string; endsAt: string } | null>(null);
  const [sharing, setSharing] = useState<Calendar | null>(null);
  const [feedFor, setFeedFor] = useState<Calendar | null>(null);
  const setEdit = (e: (Partial<Occ> & { startsAt: string; endsAt: string }) | null) => {
    if (e?.access === "free_busy") { toast({ text: `Busy ${fmtDate(e.startsAt, "time")}–${fmtDate(e.endsAt, "time")}` }); return; }
    setEditRaw(e);
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const importTarget = useRef<string | null>(null);
  const { from, to, days } = useMemo(() => range(view, cursor), [view, cursor, zoneTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadCalendars = useCallback(() => api<Calendar[]>("calendars").then(setCalendars, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  const load = useCallback(() => {
    api<Occ[]>(`calendar/events?from=${fromWallDate(from).toISOString()}&to=${fromWallDate(to).toISOString()}`)
      .then((list) => setEvents(list.map((e) => ({ ...e, ws: toWallDate(e.startsAt), we: toWallDate(e.endsAt) }))), (e: Error) => toast({ text: e.message, kind: "error" }));
  }, [from, to, toast]);
  useEffect(() => { void loadCalendars(); }, [loadCalendars]);
  useEffect(() => { load(); }, [load, calendars]);

  // Open a given event (notification link). The list endpoint is searched around the occurrence.
  const [urlEvent] = useState(() => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("event")));
  const wantedId = openEventId ?? urlEvent;
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (!wantedId || handled.current === wantedId + (openAt ?? "")) return;
    handled.current = wantedId + (openAt ?? "");
    const around = openAt ? new Date(openAt) : new Date();
    const from = new Date(around.getTime() - (openAt ? 2 : 31) * 86400_000), to = new Date(around.getTime() + (openAt ? 2 : 400) * 86400_000);
    void api<Occ[]>(`calendar/events?from=${from.toISOString()}&to=${to.toISOString()}`).then((list) => {
      const mine = list.filter((e) => e.id === wantedId);
      const pick = openAt ? mine.find((e) => e.occurrence === openAt || e.startsAt === openAt) ?? mine[0]
        : mine.find((e) => new Date(e.endsAt).getTime() >= Date.now()) ?? mine[mine.length - 1];
      if (!pick) { toast({ text: "That event wasn't found. It may have been deleted." }); return; }
      setCursor(toWallDate(pick.startsAt));
      setEdit(pick);
    }, (e: Error) => toast({ text: e.message, kind: "error" })).finally(() => {
      onOpenedEvent?.();
      if (urlEvent && typeof window !== "undefined") { const u = new URL(window.location.href); u.searchParams.delete("event"); window.history.replaceState(window.history.state, "", u); }
    });
  }, [wantedId, openAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = view === "day" ? `${fmtWall(cursor, "weekday")}, ${fmtWall(cursor, "dateLong")}`
    : view === "week" || view === "workweek" ? `${fmtWall(days[0]!, "dayMonth")} – ${fmtWall(days[days.length - 1]!, "dateLong")}`
      : view === "year" ? String(cursor.getFullYear())
      : view === "agenda" ? "Next 60 days" : fmtWall(cursor, "monthYear");
  const step = (dir: number) => setCursor((c) => view === "month" ? new Date(c.getFullYear(), c.getMonth() + dir, 1)
    : view === "year" ? new Date(c.getFullYear() + dir, c.getMonth(), 1)
    : addDays(c, dir * (view === "week" || view === "workweek" ? 7 : view === "agenda" ? 60 : 1)));

  /** `start` is a wall date. */
  const newEvent = (start: Date, allDay = false) => {
    const s = allDay ? startOfDay(start) : start;
    const e = allDay ? addDays(s, 1) : new Date(s.getTime() + 3600_000);
    setEdit({ calendarId: calendars.find((c) => c.isDefault && c.access !== "view" && c.access !== "free_busy")?.id ?? calendars.find((c) => !c.access || c.access === "owner")?.id ?? calendars[0]?.id, title: "", description: "", location: "", allDay, rrule: null, reminderMinutes: 15, attendees: [],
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
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  }

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => { const w = toWallDate(new Date()); w.setHours(w.getHours() + 1, 0, 0, 0); newEvent(w); }}><CalendarPlus size={16} strokeWidth={1.6} />New Event</button>
        <div className="section-title">My calendars<button className="icon-btn sm" title="New calendar" onClick={async () => {
          const name = await askPrompt("Calendar name");
          if (!name) return;
          const colors = ["#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2", "#2563eb"];
          try { await api("calendars", { body: { name, color: colors[calendars.length % colors.length] } }); await loadCalendars(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
        }}><Plus size={16} strokeWidth={1.6} /></button></div>
        <div className="cal-list">
          {calendars.filter((c) => !c.access || c.access === "owner").map((c) => (
            <label key={c.id}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.name}</span>
              <button className="icon-btn sm" title="Calendar options" onClick={(e) => { e.preventDefault(); menu.openAt(e.currentTarget, [
                { label: "Export as .ics", onClick: () => { window.location.href = `/api/calendars/${c.id}/export`; } },
                { label: "Import .ics file…", onClick: () => { importTarget.current = c.id; fileRef.current?.click(); } },
                { label: "Rename…", onClick: async () => { const name = (await askPrompt("Calendar name", c.name))?.trim(); if (name) { try { await api(`calendars/${c.id}`, { method: "PATCH", body: { name } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                { label: "Share…", onClick: () => setSharing(c) },
                { label: c.feed ? "Subscription link (on)…" : "Subscription link…", onClick: () => setFeedFor(c) },
                ...(c.isDefault ? [] : [{ label: "Delete calendar", danger: true, onClick: async () => { if (await askConfirm(`Delete "${c.name}" and all its events?`)) { await api(`calendars/${c.id}`, { method: "DELETE" }).then(loadCalendars, (err) => toast({ text: errText(err), kind: "error" })); } } }]),
              ]); }}><MoreVertical size={17} strokeWidth={1.6} /></button>
            </label>
          ))}
        </div>
        {calendars.some((c) => c.group) && <div className="section-title">Group calendars</div>}
        <div className="cal-list">
          {calendars.filter((c) => c.group).map((c) => (
            <label key={c.id} title={`Calendar of the group ${c.owner?.email ?? ""} · ${c.access === "edit" ? "you can add and change events" : "you can view it"}`}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}/shared-visibility`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.name}</span>
            </label>
          ))}
        </div>
        {calendars.some((c) => c.access && c.access !== "owner" && !c.group) && <div className="section-title">Shared with me</div>}
        <div className="cal-list">
          {calendars.filter((c) => c.access && c.access !== "owner" && !c.group).map((c) => (
            <label key={c.id} title={`${c.owner?.name ?? ""} <${c.owner?.email ?? ""}> · ${c.access === "free_busy" ? "busy times only" : c.access === "edit" ? "can edit" : "can view"}`}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}/shared-visibility`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.owner?.name}: {c.name}</span>
              <button className="icon-btn sm" title="Options" onClick={(e) => { e.preventDefault(); menu.openAt(e.currentTarget, [
                { label: "Remove from my list", onClick: async () => { if (await askConfirm(`Stop seeing "${c.name}"?`)) { await api(`calendars/${c.id}/shares/me`, { method: "DELETE" }).catch((err) => toast({ text: errText(err), kind: "error" })); await loadCalendars(); load(); } } },
              ]); }}><MoreVertical size={17} strokeWidth={1.6} /></button>
            </label>
          ))}
        </div>
        {sharing && <ShareCalendar calendar={sharing} onClose={() => setSharing(null)} />}
        {feedFor && <FeedLink calendar={feedFor} onClose={() => { setFeedFor(null); void loadCalendars(); }} />}
        <input ref={fileRef} type="file" accept=".ics,text/calendar" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImport(f); e.target.value = ""; }} />
      </aside>

      <div className="app-main">
        <div className="app-toolbar">
          <button className="btn" onClick={() => setCursor(toWallDate(new Date()))}>Today</button>
          <span className="muted" style={{ fontSize: 11 }} title="Change it in Settings → Language & region">{zone()}</span>
          <button className="icon-btn" onClick={() => step(-1)} aria-label="Previous"><ChevronLeft size={16} strokeWidth={1.6} /></button>
          <button className="icon-btn" onClick={() => step(1)} aria-label="Next"><ChevronRight size={16} strokeWidth={1.6} /></button>
          <h2>{title}</h2>
          <select className="input" style={{ width: "auto", marginLeft: "auto", maxWidth: 200 }} title="View the calendar in another time zone (just here)" value={viewZone ?? ""} onChange={(e) => setViewZone(e.target.value || null)}>
            <option value="">{homeZone} (yours)</option>
            {zoneList().filter((z) => z !== homeZone).map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
          <div className="seg">
            {(["day", "workweek", "week", "month", "year", "agenda"] as ViewKind[]).map((v) => <button key={v} className={view === v ? "on" : ""} onClick={() => setView(v)}>{v === "workweek" ? "Work week" : v[0]!.toUpperCase() + v.slice(1)}</button>)}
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
          {view === "year" && <YearView year={cursor.getFullYear()} events={events} onDay={(d) => { setCursor(d); setView("day"); }} />}
          {(view === "week" || view === "workweek" || view === "day") && <TimeGrid days={days} events={events} onSlot={(d) => newEvent(d)} onAllDay={(d) => newEvent(d, true)} onOpen={setEdit} />}
          {view === "agenda" && (
            <div>
              {Array.from({ length: 60 }, (_, i) => addDays(from, i)).map((d) => {
                const list = dayEvents(d);
                if (!list.length) return null;
                return (
                  <div key={d.toISOString()}>
                    <div className="group-head" style={{ position: "static" }}>{fmtWall(d, "weekday")}, {fmtWall(d, "dateLong")}</div>
                    {list.map((e) => (
                      <div key={e.id + e.occurrence} className="item-row" {...pressable(() => setEdit(e))}>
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
  const viewOnly = initial.access === "view";
  const ro = Boolean(initial.organizer) || viewOnly;
  const writable = calendars.filter((c) => !c.access || c.access === "owner" || c.access === "edit");
  // For recurring events, edit the series using its original first occurrence time.
  const [f, setF] = useState({
    calendarId: initial.calendarId ?? calendars[0]?.id ?? "", title: initial.title ?? "", description: initial.description ?? "", location: initial.location ?? "",
    allDay: Boolean(initial.allDay), start: new Date(initial.seriesStartsAt ?? initial.startsAt), end: new Date(initial.seriesEndsAt ?? initial.endsAt), rrule: initial.rrule ?? "",
    reminder: initial.reminderMinutes === null || initial.reminderMinutes === undefined ? "" : String(initial.reminderMinutes),
    attendees: (initial.attendees ?? []).map((a) => a.email).join(", "),
    showAs: initial.showAs ?? "busy",
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (busy) return;
    setError(null);
    // All-day events run from midnight to midnight on the wall clock of the chosen zone.
    const ws = toWallDate(f.start), we = toWallDate(f.end);
    const start = f.allDay ? fromWallDate(startOfDay(ws)) : f.start;
    const end = f.allDay ? fromWallDate(addDays(startOfDay(we), sameDay(ws, we) ? 1 : 0)) : f.end;
    const body = {
      calendarId: f.calendarId, title: f.title, description: f.description, location: f.location, allDay: f.allDay,
      startsAt: start.toISOString(), endsAt: end.toISOString(),
      timezone: zone(), // repeats are expanded on this zone's clock
      rrule: f.rrule || null, reminderMinutes: f.reminder === "" ? null : Number(f.reminder), showAs: f.showAs,
      attendees: f.attendees.split(/[,;\s]+/).filter(Boolean).map((email) => ({ email, status: "needs_action" })),
    };
    // A repeating event: change only this date, or the whole series?
    let onlyThis = false;
    if (!isNew && initial.rrule && initial.occurrence) {
      const which = await askChoice("This event repeats. Which events do you want to change?", [
        { value: "one", label: "Only this event" },
        { value: "all", label: "All events in the series", primary: true },
      ], { title: "Change repeating event" });
      if (!which) return;
      onlyThis = which === "one";
      if (onlyThis) {
        body.rrule = null;
        // The editor shows the series' first date; move the changes onto the chosen occurrence.
        const shift = new Date(initial.occurrence!).getTime() - new Date(initial.seriesStartsAt ?? initial.startsAt).getTime();
        body.startsAt = new Date(new Date(body.startsAt).getTime() + shift).toISOString();
        body.endsAt = new Date(new Date(body.endsAt).getTime() + shift).toISOString();
      }
    }
    setBusy(true);
    try {
      await api(isNew ? "calendar/events" : `calendar/events/${initial.id}${onlyThis ? `?occurrence=${encodeURIComponent(initial.occurrence!)}` : ""}`, { method: isNew ? "POST" : "PUT", body });
      onSaved();
      toast({ text: isNew ? "Event created" : "Event updated" });
    } catch (e) { setError(e instanceof ApiError ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  async function remove(onlyThis: boolean) {
    if (busy) return;
    const what = onlyThis ? `this occurrence of "${initial.title || "(no title)"}"` : initial.rrule ? `every event in the series "${initial.title || "(no title)"}"` : `"${initial.title || "(no title)"}"`;
    const guests = (initial.attendees ?? []).length > 0 && !initial.organizer ? " Guests are told it's cancelled." : "";
    if (!await askConfirm(`Delete ${what}?${guests}`, { ok: onlyThis ? "Delete occurrence" : initial.rrule ? "Delete series" : "Delete", danger: true })) return;
    setBusy(true);
    setError(null);
    try {
      await api(`calendar/events/${initial.id}${onlyThis ? `?occurrence=${encodeURIComponent(initial.occurrence!)}` : ""}`, { method: "DELETE" });
      onSaved();
      toast({ text: "Event deleted" });
    } catch (e) { setError(errText(e)); toast({ text: `Couldn't delete the event: ${errText(e)}`, kind: "error" }); }
    finally { setBusy(false); }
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
          <select className="input" disabled={viewOnly} value={f.showAs} title="How this time shows. Out of office can turn on your vacation reply (Settings → Vacation reply)." aria-label="Show as"
            onChange={(e) => setF({ ...f, showAs: e.target.value as typeof f.showAs })}>
            <option value="busy">Show as busy</option><option value="free">Show as free</option><option value="out_of_office">Out of office</option>
          </select>
        </div>
        <select className="input" disabled={viewOnly} value={f.calendarId} onChange={(e) => setF({ ...f, calendarId: e.target.value })}>{(viewOnly ? calendars.filter((c) => c.id === f.calendarId) : writable).map((c) => <option key={c.id} value={c.id}>{c.group ? `${c.name} (group)` : c.owner ? `${c.owner.name}: ${c.name}` : c.name}</option>)}</select>
        <input className="input" disabled={ro} placeholder="Location" value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} />
        {calendars.find((c) => c.id === f.calendarId)?.group
          ? <div className="muted" style={{ fontSize: 11.5 }}>Every member of the group sees this event. Group calendars don&apos;t invite guests or send reminders.</div>
          : calendars.find((c) => c.id === f.calendarId)?.access === "edit"
          ? <div className="muted" style={{ fontSize: 11.5 }}>Guests can only be invited by the calendar&apos;s owner.</div>
          : <input className="input" disabled={ro} placeholder="Invite guests (email addresses) — they receive an email invitation" value={f.attendees} onChange={(e) => setF({ ...f, attendees: e.target.value })} />}
        {!ro && f.attendees.trim() && <Availability emails={f.attendees.split(/[,;\s]+/).filter(Boolean)} start={f.start} end={f.end} />}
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
        {!isNew && !ro && (initial.proposals ?? []).length > 0 && (
          <div className="banner" style={{ display: "grid", gap: 6 }}>
            <strong>Proposed new times</strong>
            {(initial.proposals ?? []).map((pr) => (
              <div key={pr.email} className="row" style={{ flexWrap: "wrap", justifyContent: "space-between" }}>
                <span>{pr.name ?? pr.email}: {fmtDate(pr.startsAt)} – {fmtDate(pr.endsAt, "time")}{pr.comment ? ` · “${pr.comment}”` : ""}</span>
                <span className="row">
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={async () => { setBusy(true); try { await api(`calendar/events/${initial.id}/proposals/accept`, { body: { email: pr.email } }); toast({ text: "Moved; everyone gets the update" }); onSaved(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }}>Accept</button>
                  <button type="button" className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await api(`calendar/events/${initial.id}/proposals/decline`, { body: { email: pr.email } }); toast({ text: "Kept the time; they've been told" }); onSaved(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }}>Decline</button>
                </span>
              </div>
            ))}
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            {!isNew && !viewOnly && <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(false)}>{initial.rrule ? "Delete series" : "Delete"}</button>}
            {!isNew && !viewOnly && initial.rrule && <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(true)}>Delete this occurrence</button>}
          </div>
          <div className="row"><button type="button" className="btn" onClick={onClose}>{viewOnly ? "Close" : "Cancel"}</button>{!viewOnly && <button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>}</div>
        </div>
      </form>
    </Modal>
  );
}

/** Twelve small months; days with events are marked; clicking a day opens it. */
function YearView({ year, events, onDay }: { year: number; events: WOcc[]; onDay: (d: Date) => void }) {
  const busy = new Map<string, number>();
  for (const e of events) {
    for (let d = startOfDay(e.ws); d < e.we || sameDay(d, e.ws); d = addDays(d, 1)) {
      if (d.getFullYear() !== year) { if (d.getFullYear() > year) break; continue; }
      busy.set(d.toDateString(), (busy.get(d.toDateString()) ?? 0) + 1);
      if (sameDay(d, e.we)) break;
    }
  }
  const today = toWallDate(new Date());
  return (
    <div className="cal-year">
      {Array.from({ length: 12 }, (_, m) => {
        const first = new Date(year, m, 1);
        const lead = (first.getDay() - weekStart() + 7) % 7;
        const count = new Date(year, m + 1, 0).getDate();
        return (
          <div key={m} className="cal-year-month">
            <div className="cal-year-title">{fmtWall(first, "monthYear")}</div>
            <div className="cal-year-grid">
              {weekdayNames().map((d) => <span key={d} className="dow">{d.slice(0, 2)}</span>)}
              {Array.from({ length: lead }, (_, i) => <span key={`b${i}`} />)}
              {Array.from({ length: count }, (_, i) => {
                const d = new Date(year, m, i + 1);
                const n = busy.get(d.toDateString()) ?? 0;
                return (
                  <button key={i} className={`day${n ? " busy" : ""}${sameDay(d, today) ? " today" : ""}`} title={n ? `${n} event${n === 1 ? "" : "s"}` : undefined} onClick={() => onDay(d)}>{i + 1}</button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Share a calendar with people in the organization. */
function ShareCalendar({ calendar, onClose }: { calendar: Calendar; onClose: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<{ userId: string; permission: string; displayName: string; email: string }[]>([]);
  const [email, setEmail] = useState("");
  const [permission, setPermission] = useState<"free_busy" | "view" | "edit">("view");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<typeof list>(`calendars/${calendar.id}/shares`).then(setList, (e: Error) => toast({ text: e.message, kind: "error" })), [calendar.id, toast]);
  useEffect(() => { void load(); }, [load]);
  const LABEL = { free_busy: "Busy times only", view: "See all details", edit: "Make changes" } as const;
  return (
    <Modal title={`Share "${calendar.name}"`} onClose={onClose}>
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try { await api(`calendars/${calendar.id}/shares`, { body: { email, permission } }); setEmail(""); await load(); toast({ text: "Shared" }); }
        catch (err) { toast({ text: err instanceof ApiError ? err.message : String(err) }); }
        finally { setBusy(false); }
      }}>
        <input className="input" style={{ flex: 1, minWidth: 200 }} type="email" required placeholder="Colleague's email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="input" style={{ width: "auto" }} value={permission} onChange={(e) => setPermission(e.target.value as typeof permission)}>
          {(Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => <option key={k} value={k}>{LABEL[k]}</option>)}
        </select>
        <button className="btn btn-primary" disabled={busy}>{busy ? "Sharing…" : "Share"}</button>
      </form>
      <div style={{ display: "grid", gap: 6, marginTop: 12 }}>
        {list.length === 0 && <div className="muted">Not shared with anyone.</div>}
        {list.map((s) => (
          <div key={s.userId} className="row" style={{ justifyContent: "space-between" }}>
            <span>{s.displayName} <span className="muted">{s.email}</span></span>
            <span className="row">
              <select className="input" style={{ width: "auto" }} value={s.permission} onChange={async (e) => { try { await api(`calendars/${calendar.id}/shares`, { body: { email: s.email, permission: e.target.value } }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }}>
                {(Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => <option key={k} value={k}>{LABEL[k]}</option>)}
              </select>
              <button className="btn btn-ghost" onClick={async () => { if (!await askConfirm(`Stop sharing "${calendar.name}" with ${s.displayName}?`, { ok: "Stop sharing" })) return; try { await api(`calendars/${calendar.id}/shares/${s.userId}`, { method: "DELETE" }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }}>Remove</button>
            </span>
          </div>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 11.5 }}>Only people in your organization. &quot;Make changes&quot; lets them add, edit and delete events, but only you can invite guests.</p>
    </Modal>
  );
}

/** Guests' busy times on the event's day (colleagues only), with clashes marked. */
function Availability({ emails, start, end }: { emails: string[]; start: Date; end: Date }) {
  const [data, setData] = useState<Record<string, { start: string; end: string }[] | null> | null>(null);
  const key = emails.join(",") + start.toISOString() + end.toISOString();
  useEffect(() => {
    setData(null);
    const from = fromWallDate(startOfDay(toWallDate(start))), to = new Date(from.getTime() + 86400_000);
    const t = setTimeout(() => { void api<Record<string, { start: string; end: string }[] | null>>(`calendar/freebusy?emails=${encodeURIComponent(emails.join(","))}&from=${from.toISOString()}&to=${to.toISOString()}`).then(setData).catch(() => setData({})); }, 400);
    return () => clearTimeout(t);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return <div className="muted" style={{ fontSize: 11.5 }}>Checking availability…</div>;
  return (
    <div style={{ display: "grid", gap: 2, fontSize: 11.5 }}>
      {Object.entries(data).map(([email, busy]) => {
        if (busy === null) return <div key={email} className="muted">{email}: availability not shared (outside your organization)</div>;
        const clash = busy.some((b) => new Date(b.start) < end && new Date(b.end) > start);
        return (
          <div key={email} style={{ color: clash ? "#d92d20" : undefined }}>
            {email}: {busy.length ? busy.map((b) => `${fmtDate(b.start, "time")}–${fmtDate(b.end, "time")}`).join(", ") : "free all day"}{clash ? " · busy at this time" : ""}
          </div>
        );
      })}
    </div>
  );
}

/** Time zones the browser knows (falls back to a short list on older browsers). */
function zoneList(): string[] {
  try { return (Intl as unknown as { supportedValuesOf: (k: string) => string[] }).supportedValuesOf("timeZone"); }
  catch { return ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Chicago", "America/Los_Angeles", "Asia/Manila", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney"]; }
}

/** A secret .ics address other calendar apps can subscribe to. */
function FeedLink({ calendar, onClose }: { calendar: Calendar; onClose: () => void }) {
  const toast = useToast();
  const [detail, setDetail] = useState<"full" | "busy">(calendar.feed?.detail ?? "full");
  const [url, setUrl] = useState<string | null>(null);
  const [on, setOn] = useState(Boolean(calendar.feed));
  const make = async () => {
    if (on && !await askConfirm("Make a new link? The current link stops working, and apps subscribed to it need the new one.")) return;
    try { const r = await api<{ url: string }>(`calendars/${calendar.id}/feed`, { body: { detail } }); setUrl(r.url); setOn(true); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  };
  const off = async () => {
    if (!await askConfirm("Turn the link off? Apps subscribed to it stop getting updates.")) return;
    try { await api(`calendars/${calendar.id}/feed`, { method: "DELETE" }); setOn(false); setUrl(null); toast({ text: "Subscription link turned off" }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <Modal title={`Subscription link: ${calendar.name}`} onClose={onClose}>
      <div style={{ display: "grid", gap: 10, fontSize: 13 }}>
        <div className="muted">Add this calendar to Google Calendar, Outlook or Apple Calendar (&quot;Add calendar from URL&quot; / &quot;Subscribe&quot;). They check it for changes every few hours. Anyone with the link can see what it shows, so keep it private.</div>
        <label className="muted">The link shows<select className="input" value={detail} onChange={(e) => setDetail(e.target.value as "full" | "busy")}><option value="full">All event details</option><option value="busy">Busy times only</option></select></label>
        {url && <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} style={{ flex: 1 }} /><button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => toast({ text: "Link copied" }), () => toast({ text: "Couldn't copy; select the link and copy it" }))}>Copy</button></div>}
        {url && <div className="muted" style={{ fontSize: 11.5 }}>Copy it now: for safety it isn&apos;t shown again. You can always make a new one.</div>}
        {on && !url && <div className="muted" style={{ fontSize: 11.5 }}>A link is on ({calendar.feed?.detail === "busy" ? "busy times only" : "all details"}). Make a new one to see a link again; the old one then stops working.</div>}
        <div className="row">
          <button className="btn btn-primary" onClick={() => void make()}>{on ? "Make a new link" : "Make a link"}</button>
          {on && <button className="btn" onClick={() => void off()}>Turn off</button>}
          <button className="btn btn-ghost" onClick={onClose} style={{ marginLeft: "auto" }}>Done</button>
        </div>
      </div>
    </Modal>
  );
}
