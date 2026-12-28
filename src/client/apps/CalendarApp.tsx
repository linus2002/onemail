"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, CalendarPlus, ChevronLeft, ChevronRight, MoreVertical, Plus } from "lucide-react";
import { api } from "../api";
import { Modal, useMenu, useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, hourLabel, overrideZone, ownZone, toInput, toWallDate, weekStart, zone } from "../time";
import { askChoice, askConfirm, askPrompt, errText, useUnsavedGuard } from "./dialogs";
import { addAllDays, addWallDays, allDayDiff, allDayInput, allDayInstant, allDayWall, fromAllDayInput, wallDayDiff, wallMinutes, wallToAllDay } from "./allDay";
import { t as tr } from "../i18n";
import { decodeTextFile } from "../../lib/decode-text";
import { GroupEventInfo, type GroupOccurrence } from "./GroupSpaces";
import { ApprovalsButton, BookingStates, EventFiles, useEventExtras } from "./CalendarExtras";

interface Calendar { id: string; name: string; color: string; isDefault: boolean; visible: boolean; access?: "owner" | "edit" | "view" | "free_busy"; owner?: { name: string; email: string }; group?: boolean; feed?: { detail: "full" | "busy" } | null }
interface Occ {
  id: string; calendarId: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean;
  rrule: string | null; reminderMinutes: number | null; showAs?: "busy" | "free" | "out_of_office"; attendees: { email: string; name?: string; status: string }[]; organizer?: string | null; resourceIds?: string[]; occurrence: string; color: string; seriesStartsAt?: string; seriesEndsAt?: string;
  access?: "owner" | "edit" | "view" | "free_busy";
  proposals?: { email: string; name?: string; startsAt: string; endsAt: string; comment?: string }[];
  /** An event of a Streams group the person is in (GroupSpaces.tsx), shown over their calendars. */
  streamGroupId?: string;
}
/**
 * Layout works on "wall dates": browser-local Date objects whose fields show
 * the clock in the chosen time zone (Settings → Language & region). ws/we are
 * an occurrence's start/end as wall dates; API calls convert back. All-day events are stored as UTC midnights
 * (allDay.ts), so their wall dates are their UTC dates in every time zone.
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
/** An occurrence's start and end as wall dates: timed events on the chosen zone's clock, all-day events by their UTC date. */
const occWall = (e: Pick<Occ, "startsAt" | "endsAt" | "allDay">) => (e.allDay
  ? { ws: allDayWall(e.startsAt), we: allDayWall(e.endsAt) }
  : { ws: toWallDate(e.startsAt), we: toWallDate(e.endsAt) });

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

/** Option labels are English keys, translated where shown. */
const REPEAT: [string, string][] = [["", "Does not repeat"], ["FREQ=DAILY", "Daily"], ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "Every weekday (Mon–Fri)"], ["FREQ=WEEKLY", "Weekly"], ["FREQ=MONTHLY", "Monthly"], ["FREQ=YEARLY", "Yearly"]];
const REMIND: [string, string][] = [["", "No reminder"], ["0", "At start time"], ["5", "5 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["1440", "1 day before"]];
const ATTENDEE_STATUS: Record<string, string> = { accepted: "Going", tentative: "Maybe", declined: "Not going", needs_action: "Awaiting" };
const VIEW_LABEL: Record<ViewKind, string> = { day: "Day", workweek: "Work week", week: "Week", month: "Month", year: "Year", agenda: "Agenda" };
const VIEWS: ViewKind[] = ["day", "workweek", "week", "month", "year", "agenda"];

/**
 * A timed event's part on one day: events past midnight are cut into one piece per day. `s`/`en` are minutes on
 * that day's clock (0–1440), so a day with a daylight saving change (23 or 25 hours) still lines up with the hour rows.
 * `last`: the event ends on this day.
 */
type Seg = { e: WOcc; s: number; en: number; col: number; cols: number; first: boolean; last: boolean };
/**
 * Timed events of one day, laid out side by side where they overlap: events that overlap (directly or through
 * a chain) form a cluster; each gets the first free column, and every event of a cluster shares its column count.
 */
function daySegments(events: WOcc[], d: Date): Seg[] {
  const day0 = startOfDay(d).getTime(), day1 = addDays(startOfDay(d), 1).getTime();
  const segs: Seg[] = [];
  for (const e of events) {
    if (e.allDay) continue;
    const s = e.ws.getTime(), en = e.we.getTime();
    if (s >= day1 || (en <= day0 && !(s === en && s >= day0))) continue;
    const first = s >= day0, last = en <= day1;
    const sm = first ? wallMinutes(e.ws) : 0;
    const em = !last ? 1440 : en <= s ? sm : en === day1 ? 1440 : wallMinutes(e.we);
    segs.push({ e, s: sm, en: Math.max(em, sm), col: 0, cols: 1, first, last });
  }
  // Short events are drawn at least 22px tall, so they take that much room when placed.
  const minMin = (22 / HOUR_H) * 60;
  const visEnd = (g: Seg) => Math.max(g.en, g.s + minMin);
  segs.sort((a, b) => a.s - b.s || b.en - a.en);
  let cluster: Seg[] = [], colEnds: number[] = [], clusterEnd = -Infinity;
  const flush = () => { for (const g of cluster) g.cols = colEnds.length; cluster = []; colEnds = []; };
  for (const g of segs) {
    if (g.s >= clusterEnd) { flush(); clusterEnd = -Infinity; }
    let col = colEnds.findIndex((end) => end <= g.s);
    if (col < 0) { col = colEnds.length; colEnds.push(visEnd(g)); } else colEnds[col] = visEnd(g);
    g.col = col;
    cluster.push(g);
    clusterEnd = Math.max(clusterEnd, visEnd(g));
  }
  flush();
  return segs;
}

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
  // On a phone the month grid is unreadable: start in Day view there, from the first render (the calendar is only shown
  // in the browser, after Mail has loaded, so this doesn't differ from a server render).
  const [view, setView] = useState<ViewKind>(() => (typeof window !== "undefined" && window.matchMedia("(max-width: 600px)").matches ? "day" : "month"));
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
  const [bookingOpen, setBookingOpen] = useState(false);
  // Events of the person's Streams groups, shown over their calendars (each group can be turned off).
  const [streamGroups, setStreamGroups] = useState<{ id: string; name: string; color: string; visible: boolean }[]>([]);
  const [groupOcc, setGroupOcc] = useState<GroupOccurrence | null>(null);
  const setEdit = (e: (Partial<Occ> & { startsAt: string; endsAt: string }) | null) => {
    if (e?.streamGroupId) { setGroupOcc(e as unknown as GroupOccurrence); return; }
    if (e?.access === "free_busy") { toast({ text: tr("Busy {start}–{end}", { start: fmtDate(e.startsAt, "time"), end: fmtDate(e.endsAt, "time") }) }); return; }
    setEditRaw(e);
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const importTarget = useRef<string | null>(null);
  const { from, to, days } = useMemo(() => range(view, cursor), [view, cursor, zoneTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadCalendars = useCallback(() => api<Calendar[]>("calendars").then(setCalendars, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  // Only the latest range may fill the view: a slow answer for a range already left is dropped.
  const loadVersion = useRef(0);
  const load = useCallback(() => {
    const v = ++loadVersion.current;
    // A day more on each side: all-day events (UTC dates) can sit up to a day off the zone's midnights; the views place them by day.
    const span = `from=${new Date(fromWallDate(from).getTime() - 86400_000).toISOString()}&to=${new Date(fromWallDate(to).getTime() + 86400_000).toISOString()}`;
    // Group events come along; without them (Streams unavailable) the person's own calendars still show.
    Promise.all([api<Occ[]>(`calendar/events?${span}`), api<{ groups: typeof streamGroups; events: Occ[] }>(`streams/calendar?${span}`).catch(() => null)])
      .then(([list, overlay]) => {
        if (v !== loadVersion.current) return;
        if (overlay) setStreamGroups(overlay.groups);
        setEvents([...list, ...(overlay?.events ?? [])].sort((a, b) => a.startsAt.localeCompare(b.startsAt)).map((e) => ({ ...e, ...occWall(e) })));
      }, (e: Error) => { if (v === loadVersion.current) toast({ text: e.message, kind: "error" }); });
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
      if (!pick) { toast({ text: tr("That event wasn't found. It may have been deleted.") }); return; }
      setCursor(occWall(pick).ws);
      setEdit(pick);
    }, (e: Error) => toast({ text: e.message, kind: "error" })).finally(() => {
      onOpenedEvent?.();
      if (urlEvent && typeof window !== "undefined") { const u = new URL(window.location.href); u.searchParams.delete("event"); window.history.replaceState(window.history.state, "", u); }
    });
  }, [wantedId, openAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const title = view === "day" ? `${fmtWall(cursor, "weekday")}, ${fmtWall(cursor, "dateLong")}`
    : view === "week" || view === "workweek" ? `${fmtWall(days[0]!, "dayMonth")} – ${fmtWall(days[days.length - 1]!, "dateLong")}`
      : view === "year" ? String(cursor.getFullYear())
      : view === "agenda" ? tr("Next 60 days") : fmtWall(cursor, "monthYear");
  const step = (dir: number) => setCursor((c) => view === "month" ? new Date(c.getFullYear(), c.getMonth() + dir, 1)
    : view === "year" ? new Date(c.getFullYear() + dir, c.getMonth(), 1)
    : addDays(c, dir * (view === "week" || view === "workweek" ? 7 : view === "agenda" ? 60 : 1)));

  /** `start` is a wall date. */
  const newEvent = (start: Date, allDay = false) => {
    const s = allDay ? wallToAllDay(start) : fromWallDate(start);
    const e = allDay ? addAllDays(s, 1) : new Date(s.getTime() + 3600_000);
    setEdit({ calendarId: calendars.find((c) => c.isDefault && c.access !== "view" && c.access !== "free_busy")?.id ?? calendars.find((c) => !c.access || c.access === "owner")?.id ?? calendars[0]?.id, title: "", description: "", location: "", allDay, rrule: null, reminderMinutes: 15, attendees: [],
      startsAt: s.toISOString(), endsAt: e.toISOString() });
  };

  const dayEvents = (d: Date) => events.filter((e) => {
    const s = e.ws, en = e.we;
    return s < addDays(startOfDay(d), 1) && (en > startOfDay(d) || (sameDay(s, d) && s.getTime() === en.getTime()));
  });

  async function onImport(file: File) {
    try {
      const r = await api<{ imported: number; skipped?: number }>(`calendars/${importTarget.current}/import`, { body: { text: decodeTextFile(await file.arrayBuffer()) } });
      toast({ text: r.skipped ? tr("Imported {n} events ({skipped} skipped: already in this calendar or unreadable)", { n: r.imported, skipped: r.skipped }) : tr(r.imported === 1 ? "Imported {n} event" : "Imported {n} events", { n: r.imported }) });
      load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => { const w = toWallDate(new Date()); w.setHours(w.getHours() + 1, 0, 0, 0); newEvent(w); }}><CalendarPlus size={16} strokeWidth={1.6} />{tr("New Event")}</button>
        <div className="section-title">{tr("My calendars")}<button className="icon-btn sm" title={tr("New calendar")} onClick={async () => {
          const name = await askPrompt(tr("Calendar name"));
          if (!name) return;
          const colors = ["#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2", "#2563eb"];
          try { await api("calendars", { body: { name, color: colors[calendars.length % colors.length] } }); await loadCalendars(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
        }}><Plus size={16} strokeWidth={1.6} /></button></div>
        <div className="cal-list">
          {calendars.filter((c) => !c.access || c.access === "owner").map((c) => (
            <label key={c.id}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.name}</span>
              <button className="icon-btn sm" title={tr("Calendar options")} onClick={(e) => { e.preventDefault(); menu.openAt(e.currentTarget, [
                { label: tr("Export as .ics"), onClick: () => { window.location.href = `/api/calendars/${c.id}/export`; } },
                { label: tr("Import .ics file…"), onClick: () => { importTarget.current = c.id; fileRef.current?.click(); } },
                { label: tr("Rename…"), onClick: async () => { const name = (await askPrompt(tr("Calendar name"), c.name))?.trim(); if (name) { try { await api(`calendars/${c.id}`, { method: "PATCH", body: { name } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } } } },
                { label: tr("Share…"), onClick: () => setSharing(c) },
                { label: c.feed ? tr("Subscription link (on)…") : tr("Subscription link…"), onClick: () => setFeedFor(c) },
                ...(c.isDefault ? [] : [{ label: tr("Delete calendar"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete \"{name}\" and all its events?", { name: c.name }), { ok: "Delete calendar", danger: true })) { await api(`calendars/${c.id}`, { method: "DELETE" }).then(loadCalendars, (err) => toast({ text: errText(err), kind: "error" })); } } }]),
              ]); }}><MoreVertical size={17} strokeWidth={1.6} /></button>
            </label>
          ))}
        </div>
        {calendars.some((c) => c.group) && <div className="section-title">{tr("Group calendars")}</div>}
        <div className="cal-list">
          {calendars.filter((c) => c.group).map((c) => (
            <label key={c.id} title={tr(c.access === "edit" ? "Calendar of the group {email} · you can add and change events" : "Calendar of the group {email} · you can view it", { email: c.owner?.email ?? "" })}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}/shared-visibility`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.name}</span>
            </label>
          ))}
        </div>
        {streamGroups.length > 0 && <div className="section-title">{tr("Streams groups")}</div>}
        <div className="cal-list">
          {streamGroups.map((g) => (
            <label key={g.id} title={tr("Events of the Streams group {name}", { name: g.name })}>
              <input type="checkbox" className="check" checked={g.visible} style={{ accentColor: g.color }} onChange={async (e) => { try { await api(`streams/groups/${g.id}/calendar-visibility`, { method: "PUT", body: { visible: e.target.checked } }); load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{g.name}</span>
            </label>
          ))}
        </div>
        {calendars.some((c) => c.access && c.access !== "owner" && !c.group) && <div className="section-title">{tr("Shared with me")}</div>}
        <div className="cal-list">
          {calendars.filter((c) => c.access && c.access !== "owner" && !c.group).map((c) => (
            <label key={c.id} title={tr(c.access === "free_busy" ? "{owner} · busy times only" : c.access === "edit" ? "{owner} · can edit" : "{owner} · can view", { owner: `${c.owner?.name ?? ""} <${c.owner?.email ?? ""}>` })}>
              <input type="checkbox" className="check" checked={c.visible} style={{ accentColor: c.color }} onChange={async (e) => { try { await api(`calendars/${c.id}/shared-visibility`, { method: "PATCH", body: { visible: e.target.checked } }); await loadCalendars(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }} />
              <span className="grow ellipsis" style={{ flex: 1 }}>{c.owner?.name}: {c.name}</span>
              <button className="icon-btn sm" title={tr("Options")} onClick={(e) => { e.preventDefault(); menu.openAt(e.currentTarget, [
                { label: tr("Remove from my list"), onClick: async () => { if (await askConfirm(tr("Stop seeing \"{name}\"?", { name: c.name }), { ok: "Remove from my list", danger: true })) { await api(`calendars/${c.id}/shares/me`, { method: "DELETE" }).catch((err) => toast({ text: errText(err), kind: "error" })); await loadCalendars(); } } },
              ]); }}><MoreVertical size={17} strokeWidth={1.6} /></button>
            </label>
          ))}
        </div>
      </aside>
      {/* Dialogs live outside the sidebar: on narrow screens it's a drawer that hides (and closes on any button). */}
      {sharing && <ShareCalendar calendar={sharing} onClose={() => setSharing(null)} />}
      {feedFor && <FeedLink calendar={feedFor} onClose={() => { setFeedFor(null); void loadCalendars(); }} />}
      {bookingOpen && <BookingPages calendars={calendars.filter((c) => !c.access || c.access === "owner")} onClose={() => setBookingOpen(false)} />}
      <input ref={fileRef} type="file" accept=".ics,text/calendar" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void onImport(f); e.target.value = ""; }} />

      <div className="app-main">
        <div className="app-toolbar cal-toolbar">
          <button className="btn" onClick={() => setCursor(toWallDate(new Date()))}>{tr("Today")}</button>
          <button className="btn" title={tr("Public links where people pick a free time with you")} onClick={() => setBookingOpen(true)}><CalendarClock size={16} strokeWidth={1.6} />{tr("Booking pages")}</button>
          <ApprovalsButton onDecided={() => void load()} />
          <span className="muted" style={{ fontSize: 11 }} title={tr("Change it in Settings → Language & region")}>{zone()}</span>
          <button className="icon-btn" onClick={() => step(-1)} aria-label={tr("Previous")}><ChevronLeft size={16} strokeWidth={1.6} /></button>
          <button className="icon-btn" onClick={() => step(1)} aria-label={tr("Next")}><ChevronRight size={16} strokeWidth={1.6} /></button>
          <h2>{title}</h2>
          <select className="input" style={{ width: "auto", marginLeft: "auto", maxWidth: 200 }} title={tr("View the calendar in another time zone (just here)")} value={viewZone ?? ""} onChange={(e) => setViewZone(e.target.value || null)}>
            <option value="">{tr("{zone} (yours)", { zone: homeZone })}</option>
            {zoneList().filter((z) => z !== homeZone).map((z) => <option key={z} value={z}>{z}</option>)}
          </select>
          <div className="seg cal-view-seg" role="group" aria-label={tr("View")}>
            {VIEWS.map((v) => <button key={v} className={view === v ? "on" : ""} aria-pressed={view === v} onClick={() => setView(v)}>{tr(VIEW_LABEL[v])}</button>)}
          </div>
          {/* Narrow screens: the six buttons don't fit, so the view is a menu there (CSS shows one or the other). */}
          <select className="input cal-view-select" aria-label={tr("View")} value={view} onChange={(e) => setView(e.target.value as ViewKind)}>
            {VIEWS.map((v) => <option key={v} value={v}>{tr(VIEW_LABEL[v])}</option>)}
          </select>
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
                      {/* The day number is the keyboard way in (the cell itself stays a plain container, so its event buttons are announced). */}
                      <button type="button" className="num" aria-label={tr("New event on {date}", { date: fmtWall(d, "dateLong") })} onClick={(ev) => { ev.stopPropagation(); newEvent(addDays(d, 0), true); }}>{d.getDate()}</button>
                      {list.slice(0, 4).map((e) => (
                        <button key={e.id + e.occurrence} className={`ev-chip${e.allDay ? "" : " timed"}`} style={{ ["--ev" as string]: e.color, ["--dot" as string]: e.color }} onClick={(ev) => { ev.stopPropagation(); setEdit(e); }}>
                          {!e.allDay && (sameDay(e.ws, d) ? fmtDate(e.startsAt, "time") + " " : "→ ")}{e.title}
                        </button>
                      ))}
                      {list.length > 4 && <button className="ev-chip timed" style={{ ["--dot" as string]: "transparent" }} onClick={(ev) => { ev.stopPropagation(); setCursor(d); setView("day"); }}>{tr("+{n} more", { n: list.length - 4 })}</button>}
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
                        <span style={{ width: 160 }} className="muted">{e.allDay ? tr("All day") : `${fmtDate(e.startsAt, "time")} – ${fmtDate(e.endsAt, "time")}`}</span>
                        <span className="grow ellipsis">{e.title}{e.location && <span className="muted"> · {e.location}</span>}</span>
                      </div>
                    ))}
                  </div>
                );
              })}
              {!Array.from({ length: 60 }, (_, i) => addDays(from, i)).some((d) => dayEvents(d).length) && <div className="empty">{tr("No events in the next 60 days.")}</div>}
            </div>
          )}
        </div>
      </div>
      {groupOcc && <GroupEventInfo key={groupOcc.id + groupOcc.startsAt} occ={groupOcc} onClose={() => setGroupOcc(null)} onChanged={load} />}
      {edit && <EventEditor key={`${edit.id ?? "new"}:${edit.occurrence ?? edit.startsAt}`} calendars={calendars} initial={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
      {menu.node}
    </div>
  );
}

function TimeGrid({ days, events, onSlot, onAllDay, onOpen }: { days: Date[]; events: WOcc[]; onSlot: (d: Date) => void; onAllDay: (d: Date) => void; onOpen: (e: Occ) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = HOUR_H * 7.5; }, []);
  // The now-line moves with the clock, not only when something else re-renders the grid.
  const [, setClock] = useState(0);
  useEffect(() => { const i = setInterval(() => setClock((n) => n + 1), 60_000); return () => clearInterval(i); }, []);
  const now = toWallDate(new Date());
  // One hour slot is in the Tab order (today's or the first day, 9:00); the arrow keys move between slots
  // (up/down an hour, left/right a day) and Enter or Space creates an event there.
  const firstSlot = () => ({ d: Math.max(0, days.findIndex((d) => sameDay(d, toWallDate(new Date())))), h: 9 });
  const [slot, setSlot] = useState<{ d: number; h: number }>(firstSlot);
  // Another week or view: start again at today's (or the first day's) 9:00.
  const shown = `${days[0]?.getTime() ?? 0}|${days.length}`;
  const [slotFor, setSlotFor] = useState(shown);
  if (slotFor !== shown) { setSlotFor(shown); setSlot(firstSlot()); }
  const cur = { d: Math.min(slot.d, days.length - 1), h: slot.h };
  const grid = useRef<HTMLDivElement>(null);
  const onSlotKey = (ev: React.KeyboardEvent, di: number, h: number) => {
    const move: Record<string, [number, number]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0], Home: [0, -h], End: [0, 23 - h] };
    const m = move[ev.key];
    if (!m) return;
    ev.preventDefault();
    const next = { d: Math.min(days.length - 1, Math.max(0, di + m[0])), h: Math.min(23, Math.max(0, h + m[1])) };
    setSlot(next);
    grid.current?.querySelector<HTMLButtonElement>(`[data-slot="${next.d}-${next.h}"]`)?.focus();
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="cal-week-head" style={{ ["--days" as string]: days.length }}>
        <div style={{ borderLeft: 0 }} />
        {days.map((d) => (
          <div key={d.toISOString()} className={sameDay(d, now) ? "today" : ""}>
            <div className="muted" style={{ fontSize: 11 }}>{dowName(d)}</div><div className="d">{d.getDate()}</div>
            <div style={{ minHeight: 24 }} onClick={() => onAllDay(d)}>
              <button type="button" className="sr-only-focusable" onClick={(ev) => { ev.stopPropagation(); onAllDay(d); }}>{tr("New all-day event on {date}", { date: fmtWall(d, "dateLong") })}</button>
              {events.filter((e) => e.allDay && e.ws < addDays(d, 1) && e.we > d).map((e) => (
                <button key={e.id + e.occurrence} className="ev-chip" style={{ ["--ev" as string]: e.color }} onClick={(ev) => { ev.stopPropagation(); onOpen(e); }}>{e.title}</button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div ref={scroller} style={{ flex: 1, overflowY: "auto" }}>
        <div className="cal-week" ref={grid} style={{ ["--days" as string]: days.length }}>
          <div>{Array.from({ length: 24 }, (_, h) => <div key={h} className="hour">{h === 0 ? "" : hourLabel(h)}</div>)}</div>
          {days.map((d, di) => (
            <div key={d.toISOString()} className="col">
              {Array.from({ length: 24 }, (_, h) => <button type="button" key={h} className="slot" data-slot={`${di}-${h}`} tabIndex={cur.d === di && cur.h === h ? 0 : -1}
                aria-label={tr("New event on {date} at {time}", { date: fmtWall(d, "dateLong"), time: hourLabel(h) })}
                onFocus={() => { if (cur.d !== di || cur.h !== h) setSlot({ d: di, h }); }} onKeyDown={(ev) => onSlotKey(ev, di, h)}
                onClick={() => onSlot(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h))} />)}
              {sameDay(d, now) && <div className="now-line" style={{ top: (now.getHours() + now.getMinutes() / 60) * HOUR_H }} />}
              {daySegments(events, d).map(({ e, s, en, col, cols, first, last }) => {
                const top = (s / 60) * HOUR_H;
                const h = Math.max(22, ((en - s) / 60) * HOUR_H - 2);
                // A later day of a long event: when it ends, or the date and time it ends if that's on a later day still.
                const when = first ? fmtDate(e.startsAt, "time") : last ? `→ ${fmtDate(e.endsAt, "time")}` : `→ ${fmtDate(e.endsAt, "dayMonth")} ${fmtDate(e.endsAt, "time")}`;
                return (
                  <button key={e.id + e.occurrence} className="ev" style={{ top, height: h, ["--ev" as string]: e.color, left: `calc(${(col / cols) * 100}% + 2px)`, width: `calc(${100 / cols}% - 4px)`, right: "auto" }} onClick={() => onOpen(e)}>
                    <div style={{ fontWeight: 500 }}>{e.title}</div>
                    <div>{when}{e.location ? ` · ${e.location}` : ""}</div>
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
  // The editor shows the clicked occurrence's dates; saving for the whole series moves the series by the same change.
  // All-day events are UTC midnights (allDay.ts) and end at the midnight after the last day (exclusive); the form
  // shows and edits the last day itself.
  const [f0] = useState(() => ({
    calendarId: initial.calendarId ?? calendars[0]?.id ?? "", title: initial.title ?? "", description: initial.description ?? "", location: initial.location ?? "",
    allDay: Boolean(initial.allDay), start: initial.allDay ? allDayInstant(initial.startsAt) : new Date(initial.startsAt), end: initial.allDay ? allDayInstant(initial.endsAt) : new Date(initial.endsAt), rrule: initial.rrule ?? "",
    reminder: initial.reminderMinutes === null || initial.reminderMinutes === undefined ? "" : String(initial.reminderMinutes),
    attendees: (initial.attendees ?? []).map(formatGuest).join(", "),
    showAs: initial.showAs ?? "busy",
    resourceIds: initial.resourceIds ?? [],
  }));
  const [f, setF] = useState(f0);
  // Files on the event and its rooms' approval state (CalendarExtras.tsx).
  const extras = useEventExtras(initial.id);
  const dirty = JSON.stringify(f) !== JSON.stringify(f0) || extras.changed;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Leaving the calendar, reloading or signing out with the event half filled in asks first.
  useUnsavedGuard(() => dirty && !busy);

  async function save() {
    if (busy) return;
    setError(null);
    // All-day events run from UTC midnight to UTC midnight of their dates, whatever the time zone (allDay.ts).
    const start = f.allDay ? allDayInstant(f.start) : f.start;
    const end = f.allDay ? (allDayDiff(start, f.end) > 0 ? allDayInstant(f.end) : addAllDays(start, 1)) : f.end;
    const body = {
      calendarId: f.calendarId, title: f.title, description: f.description, location: f.location, allDay: f.allDay,
      startsAt: start.toISOString(), endsAt: end.toISOString(),
      // Repeats are expanded on this zone's clock: the person's own, even while viewing the calendar in another zone
      // (a weekly 09:00 made while looking at Tokyo time stays at the same local time across their own DST change).
      timezone: ownZone(),
      rrule: f.rrule || null, reminderMinutes: f.reminder === "" ? null : Number(f.reminder), showAs: f.showAs,
      attendees: parseGuests(f.attendees).map((g) => ({ ...g, status: "needs_action" })),
      ...(ro ? {} : { resourceIds: f.resourceIds }),
      ...(ro || !extras.ids ? {} : { attachmentIds: extras.ids }),
    };
    // A repeating event: change only this date, or the whole series?
    let onlyThis = false;
    // An invitation copy: only personal settings (calendar, reminder, show as) can change, and they're for the whole series.
    if (!isNew && initial.rrule && initial.occurrence && !initial.organizer) {
      const which = await askChoice(tr("This event repeats. Which events do you want to change?"), [
        { value: "one", label: tr("Only this event") },
        { value: "all", label: tr("All events in the series"), primary: true },
      ], { title: tr("Change repeating event") });
      if (!which) return;
      onlyThis = which === "one";
      if (onlyThis) body.rrule = null;
      else if (initial.seriesStartsAt) {
        // The editor shows this occurrence; move the series by the same change (whole days for all-day events).
        const back = (iso: string) => {
          // All-day series made timed: move back by its whole days on the user's clock, so a daylight saving
          // change in between doesn't shift the time by an hour (the gap between UTC midnights is N × 24 h).
          if (!f.allDay && initial.allDay) return addWallDays(iso, -allDayDiff(initial.seriesStartsAt!, initial.startsAt), toWallDate, fromWallDate).toISOString();
          if (!f.allDay) return new Date(new Date(iso).getTime() - (new Date(initial.startsAt).getTime() - new Date(initial.seriesStartsAt!).getTime())).toISOString();
          // Still timed (being made all-day): count the days between the dates on the user's own clock, not UTC.
          const days = initial.allDay ? allDayDiff(initial.seriesStartsAt!, initial.startsAt) : wallDayDiff(initial.seriesStartsAt!, initial.startsAt, toWallDate);
          return addAllDays(iso, -days).toISOString();
        };
        body.startsAt = back(body.startsAt);
        body.endsAt = back(body.endsAt);
      }
    }
    setBusy(true);
    try {
      await api(isNew ? "calendar/events" : `calendar/events/${initial.id}${onlyThis ? `?occurrence=${encodeURIComponent(initial.occurrence!)}` : ""}`, { method: isNew ? "POST" : "PUT", body });
      onSaved();
      toast({ text: isNew ? tr("Event created") : tr("Event updated") });
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  }
  async function remove(onlyThis: boolean) {
    if (busy) return;
    const name = initial.title || tr("(no title)");
    const question = onlyThis ? tr("Delete this occurrence of \"{title}\"?", { title: name }) : initial.rrule ? tr("Delete every event in the series \"{title}\"?", { title: name }) : tr("Delete \"{title}\"?", { title: name });
    const guests = (initial.attendees ?? []).length > 0 && !initial.organizer ? ` ${tr("Guests are told it's cancelled.")}` : "";
    if (!await askConfirm(question + guests, { ok: onlyThis ? tr("Delete occurrence") : initial.rrule ? tr("Delete series") : tr("Delete"), danger: true })) return;
    setBusy(true);
    setError(null);
    try {
      await api(`calendar/events/${initial.id}${onlyThis ? `?occurrence=${encodeURIComponent(initial.occurrence!)}` : ""}`, { method: "DELETE" });
      onSaved();
      toast({ text: tr("Event deleted") });
    } catch (e) { setError(errText(e)); toast({ text: tr("Couldn't delete the event: {error}", { error: errText(e) }), kind: "error" }); }
    finally { setBusy(false); }
  }
  // All-day: the end field shows the last day, stored as the midnight after it.
  const setDate = (key: "start" | "end", v: string) => {
    const picked = f.allDay ? fromAllDayInput(v) : fromInput(v);
    if (!picked) return;
    const d = f.allDay && key === "end" ? addAllDays(picked, 1) : picked;
    setF((x) => ({ ...x, [key]: d, ...(key === "start" && d >= x.end ? { end: x.allDay ? addAllDays(d, 1) : new Date(d.getTime() + 3600_000) } : {}) }));
  };
  const setAllDay = (on: boolean) => setF((x) => {
    if (!on) {
      // Back to a timed event: midnight of the first day on the zone's clock, an hour long unless it spanned several days.
      const start = fromWallDate(allDayWall(x.start));
      return { ...x, allDay: false, start, end: allDayDiff(x.start, x.end) <= 1 ? new Date(start.getTime() + 3600_000) : fromWallDate(allDayWall(x.end)) };
    }
    const ws = startOfDay(toWallDate(x.start)), we = toWallDate(x.end);
    const last = we.getHours() || we.getMinutes() ? startOfDay(we) : addDays(startOfDay(we), -1);
    return { ...x, allDay: true, start: wallToAllDay(ws), end: addAllDays(wallToAllDay(last < ws ? ws : last), 1) };
  });
  const shownEnd = f.allDay ? addAllDays(f.end, -1) : f.end;
  const dateValue = (d: Date) => (f.allDay ? allDayInput(d) : toInput(d, true));
  // The time the event takes on the zone's clock (all-day: the zone's midnights of its dates), for busy checks.
  const span = f.allDay ? { start: fromWallDate(allDayWall(f.start)), end: fromWallDate(allDayWall(f.end)) } : { start: f.start, end: f.end };

  return (
    <Modal title={isNew ? tr("New event") : tr("Edit event")} onClose={onClose} dirty={dirty && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {ro && <div className="banner">{tr("Invitation from {organizer}. You can change the calendar and your reminder; to change your response, use the invitation email.", { organizer: initial.organizer ?? "" })}{initial.organizer && initial.rrule ? ` ${tr("Your reminder and calendar apply to every date of this repeating event.")}` : ""}</div>}
        <input className="input" disabled={ro} placeholder={tr("Add title")} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} autoFocus style={{ fontSize: 14 }} />
        <label className="row muted"><input type="checkbox" disabled={ro} className="check" checked={f.allDay} onChange={(e) => setAllDay(e.target.checked)} /> {tr("All day")}</label>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <input className="input" disabled={ro} type={f.allDay ? "date" : "datetime-local"} value={dateValue(f.start)} onChange={(e) => setDate("start", e.target.value)} />
          <span className="muted">{tr("to")}</span>
          <input className="input" disabled={ro} type={f.allDay ? "date" : "datetime-local"} value={dateValue(shownEnd)} min={f.allDay ? allDayInput(f.start) : undefined} onChange={(e) => setDate("end", e.target.value)} />
        </div>
        {!isNew && initial.rrule && !initial.organizer && <div className="muted" style={{ fontSize: 11 }}>{tr("This event repeats. The dates shown are this occurrence; when you save, you choose whether to change only it or the whole series.")}</div>}
        <div className="row" style={{ flexWrap: "wrap" }}>
          <select className="input" disabled={ro} value={f.rrule} onChange={(e) => setF({ ...f, rrule: e.target.value })}>
            {REPEAT.map(([v, l]) => <option key={v} value={v}>{tr(l)}</option>)}
            {f.rrule && !REPEAT.some(([v]) => v === f.rrule) && <option value={f.rrule}>{tr("Custom ({rule})", { rule: f.rrule })}</option>}
          </select>
          <select className="input" value={f.reminder} onChange={(e) => setF({ ...f, reminder: e.target.value })}>{REMIND.map(([v, l]) => <option key={v} value={v}>{tr(l)}</option>)}</select>
          <select className="input" disabled={viewOnly} value={f.showAs} title={tr("How this time shows. Out of office can turn on your vacation reply (Settings → Vacation reply).")} aria-label={tr("Show as")}
            onChange={(e) => setF({ ...f, showAs: e.target.value as typeof f.showAs })}>
            <option value="busy">{tr("Show as busy")}</option><option value="free">{tr("Show as free")}</option><option value="out_of_office">{tr("Out of office")}</option>
          </select>
        </div>
        <select className="input" disabled={viewOnly} value={f.calendarId} onChange={(e) => setF({ ...f, calendarId: e.target.value })}>{(viewOnly ? calendars.filter((c) => c.id === f.calendarId) : writable).map((c) => <option key={c.id} value={c.id}>{c.group ? tr("{name} (group)", { name: c.name }) : c.owner ? `${c.owner.name}: ${c.name}` : c.name}</option>)}</select>
        <input className="input" disabled={ro} placeholder={tr("Location")} value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} />
        {calendars.find((c) => c.id === f.calendarId)?.group
          ? <div className="muted" style={{ fontSize: 11.5 }}>{tr("Every member of the group sees this event. Group calendars don't invite guests or send reminders.")}</div>
          : calendars.find((c) => c.id === f.calendarId)?.access === "edit"
          ? <div className="muted" style={{ fontSize: 11.5 }}>{tr("Guests can only be invited by the calendar's owner.")}</div>
          : <input className="input" disabled={ro} placeholder={tr("Invite guests (email addresses) — they receive an email invitation")} value={f.attendees} onChange={(e) => setF({ ...f, attendees: e.target.value })} />}
        {!ro && f.attendees.trim() && <Availability emails={parseGuests(f.attendees).map((g) => g.email)} start={span.start} end={span.end} />}
        <ResourcePicker selected={f.resourceIds} start={span.start} end={span.end} eventId={initial.id} disabled={ro} onChange={(resourceIds) => setF({ ...f, resourceIds })} />
        <BookingStates bookings={extras.bookings} />
        <textarea className="input" disabled={ro} rows={4} placeholder={tr("Description")} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        <EventFiles files={extras.files} disabled={ro} onChange={extras.setFiles} />
        {!isNew && (initial.attendees ?? []).length > 0 && (
          <div style={{ display: "grid", gap: 4 }}>
            <span className="muted" style={{ fontSize: 11 }}>{tr("Guest responses")}</span>
            {(initial.attendees ?? []).map((a) => (
              <div key={a.email} className="row" style={{ justifyContent: "space-between" }}>
                <span className="ellipsis">{a.name ? `${a.name} <${a.email}>` : a.email}</span>
                <span className={`att-status ${a.status}`}>{a.status in ATTENDEE_STATUS ? tr(ATTENDEE_STATUS[a.status]!) : a.status}</span>
              </div>
            ))}
          </div>
        )}
        {!isNew && !ro && (initial.proposals ?? []).length > 0 && (
          <div className="banner" style={{ display: "grid", gap: 6 }}>
            <strong>{tr("Proposed new times")}</strong>
            {(initial.proposals ?? []).map((pr) => (
              <div key={pr.email} className="row" style={{ flexWrap: "wrap", justifyContent: "space-between" }}>
                <span>{pr.name ?? pr.email}: {fmtDate(pr.startsAt)} – {fmtDate(pr.endsAt, "time")}{pr.comment ? ` · “${pr.comment}”` : ""}</span>
                <span className="row">
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={async () => { setBusy(true); try { await api(`calendar/events/${initial.id}/proposals/accept`, { body: { email: pr.email } }); toast({ text: tr("Moved; everyone gets the update") }); onSaved(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } }}>{tr("Accept")}</button>
                  <button type="button" className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await api(`calendar/events/${initial.id}/proposals/decline`, { body: { email: pr.email } }); toast({ text: tr("Kept the time; they've been told") }); onSaved(); } catch (e) { setError(errText(e)); } finally { setBusy(false); } }}>{tr("Decline")}</button>
                </span>
              </div>
            ))}
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            {!isNew && !viewOnly && <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(false)}>{initial.rrule ? tr("Delete series") : tr("Delete")}</button>}
            {!isNew && !viewOnly && initial.rrule && <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void remove(true)}>{tr("Delete this occurrence")}</button>}
          </div>
          <div className="row"><button type="button" className="btn" onClick={async () => { if (viewOnly || !dirty || await askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: tr("Discard changes?"), ok: "Discard changes", danger: true })) onClose(); }}>{viewOnly ? tr("Close") : tr("Cancel")}</button>{!viewOnly && <button className="btn btn-primary" disabled={busy}>{busy ? tr("Saving…") : tr("Save")}</button>}</div>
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
                  <button key={i} className={`day${n ? " busy" : ""}${sameDay(d, today) ? " today" : ""}`} title={n ? tr(n === 1 ? "{n} event" : "{n} events", { n }) : undefined} onClick={() => onDay(d)}>{i + 1}</button>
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
    <Modal title={tr("Share \"{name}\"", { name: calendar.name })} onClose={onClose}>
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        try { await api(`calendars/${calendar.id}/shares`, { body: { email, permission } }); setEmail(""); await load(); toast({ text: tr("Shared") }); }
        catch (err) { toast({ text: errText(err), kind: "error" }); }
        finally { setBusy(false); }
      }}>
        <input className="input" style={{ flex: 1, minWidth: 200 }} type="email" required placeholder={tr("Colleague's email")} value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="input" style={{ width: "auto" }} value={permission} onChange={(e) => setPermission(e.target.value as typeof permission)}>
          {(Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => <option key={k} value={k}>{tr(LABEL[k])}</option>)}
        </select>
        <button className="btn btn-primary" disabled={busy}>{busy ? tr("Sharing now…") : tr("Share")}</button>
      </form>
      <div style={{ display: "grid", gap: 6, marginTop: 12 }}>
        {list.length === 0 && <div className="muted">{tr("Not shared with anyone.")}</div>}
        {list.map((s) => (
          <div key={s.userId} className="row" style={{ justifyContent: "space-between" }}>
            <span>{s.displayName} <span className="muted">{s.email}</span></span>
            <span className="row">
              <select className="input" style={{ width: "auto" }} value={s.permission} onChange={async (e) => { try { await api(`calendars/${calendar.id}/shares`, { body: { email: s.email, permission: e.target.value } }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }}>
                {(Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => <option key={k} value={k}>{tr(LABEL[k])}</option>)}
              </select>
              <button className="btn btn-ghost" onClick={async () => { if (!await askConfirm(tr("Stop sharing \"{name}\" with {person}?", { name: calendar.name, person: s.displayName }), { ok: "Stop sharing", danger: true })) return; try { await api(`calendars/${calendar.id}/shares/${s.userId}`, { method: "DELETE" }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); } }}>{tr("Remove")}</button>
            </span>
          </div>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 11.5 }}>{tr("Only people in your organization. \"Make changes\" lets them add, edit and delete events, but only you can invite guests.")}</p>
    </Modal>
  );
}

type BookingPage = { id: string; slug: string; title: string; description: string; durationMinutes: number; bufferMinutes: number; hours: Record<string, { start: string; end: string }[]>; timezone: string; minNoticeHours: number; maxDaysAhead: number; location: string; calendarId: string | null; active: boolean };
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The person's booking pages (public scheduling links): list, create, edit, copy the link. */
function BookingPages({ calendars, onClose }: { calendars: Calendar[]; onClose: () => void }) {
  const toast = useToast();
  const [pages, setPages] = useState<BookingPage[] | null>(null);
  const [edit, setEditRaw] = useState<BookingPage | null>(null);
  // What the form held when opened: a stray click outside doesn't throw away changes, it asks first.
  const [opened, setOpened] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [slugError, setSlugError] = useState<string | null>(null);
  const startEdit = (p: BookingPage | null) => { setEditRaw(p); setOpened(p ? JSON.stringify(p) : ""); setSlugError(null); };
  const setEdit = (p: BookingPage) => { setFormError(null); setEditRaw(p); };
  const [formError, setFormError] = useState<string | null>(null);
  useUnsavedGuard(() => edit !== null && JSON.stringify(edit) !== opened && !saving);
  const load = useCallback(() => { void api<BookingPage[]>("calendar/booking-pages").then(setPages, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  const fresh = (): BookingPage => ({ id: "", slug: "", title: tr("Meeting"), description: "", durationMinutes: 30, bufferMinutes: 0,
    hours: Object.fromEntries([1, 2, 3, 4, 5].map((d) => [String(d), [{ start: "09:00", end: "17:00" }]])), timezone: ownZone(), minNoticeHours: 4, maxDaysAhead: 30, location: "", calendarId: null, active: true });
  const link = (p: BookingPage) => `${window.location.origin}/book/${p.slug}`;
  const save = async () => {
    if (!edit || saving) return;
    const slug = edit.slug.trim();
    if (!/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/.test(slug)) {
      setSlugError(tr("The link needs 3–50 lowercase letters, numbers or dashes, and can't start or end with a dash."));
      return;
    }
    setSlugError(null);
    const problem = bookingProblem(edit);
    if (problem) { setFormError(problem); return; }
    const { id, ...body } = { ...edit, slug };
    setSaving(true);
    try { await api(id ? `calendar/booking-pages/${id}` : "calendar/booking-pages", { method: id ? "PATCH" : "POST", body }); startEdit(null); load(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSaving(false); }
  };
  if (edit) {
    const setDay = (d: number, on: boolean) => setEdit({ ...edit, hours: { ...edit.hours, [String(d)]: on ? [{ start: "09:00", end: "17:00" }] : [] } });
    // A day can have several time ranges (e.g. 9–12 and 14–17): each is edited, added or removed on its own.
    const wins = (d: number) => edit.hours[String(d)] ?? [];
    const setWin = (d: number, i: number, k: "start" | "end", v: string) => setEdit({ ...edit, hours: { ...edit.hours, [String(d)]: wins(d).map((w, j) => (j === i ? { ...w, [k]: v } : w)) } });
    const addWin = (d: number) => { const last = wins(d)[wins(d).length - 1]; setEdit({ ...edit, hours: { ...edit.hours, [String(d)]: [...wins(d), { start: last && last.end < "22:00" ? last.end : "13:00", end: last && last.end < "22:00" ? `${String(Math.min(23, Number(last.end.slice(0, 2)) + 1)).padStart(2, "0")}${last.end.slice(2)}` : "17:00" }] } }); };
    const removeWin = (d: number, i: number) => setEdit({ ...edit, hours: { ...edit.hours, [String(d)]: wins(d).filter((_, j) => j !== i) } });
    return (
      <Modal title={edit.id ? tr("Edit booking page") : tr("New booking page")} onClose={() => { if (!saving) startEdit(null); }} dirty={JSON.stringify(edit) !== opened}>
        <label className="muted">{tr("Title")}<input className="input" maxLength={120} value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></label>
        <label className="muted">{tr("Link")}<div className="row"><span className="muted">/book/</span><input className="input" maxLength={50} placeholder="ann-30min" aria-invalid={Boolean(slugError)} aria-describedby={slugError ? "booking-slug-error" : undefined} value={edit.slug} onChange={(e) => { setSlugError(null); setEdit({ ...edit, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") }); }} /></div></label>
        {slugError && <div id="booking-slug-error" className="error" role="alert">{slugError}</div>}
        <label className="muted">{tr("Description")}<textarea className="input" rows={2} maxLength={2000} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>{tr("Length (minutes)")}<input className="input" type="number" min={5} max={480} value={edit.durationMinutes} onChange={(e) => setEdit({ ...edit, durationMinutes: Number(e.target.value) })} /></label>
          <label className="muted" style={{ flex: 1 }}>{tr("Gap between meetings (minutes)")}<input className="input" type="number" min={0} max={240} value={edit.bufferMinutes} onChange={(e) => setEdit({ ...edit, bufferMinutes: Number(e.target.value) })} /></label>
        </div>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>{tr("Notice needed (hours)")}<input className="input" type="number" min={0} max={720} value={edit.minNoticeHours} onChange={(e) => setEdit({ ...edit, minNoticeHours: Number(e.target.value) })} /></label>
          <label className="muted" style={{ flex: 1 }}>{tr("Bookable up to (days ahead)")}<input className="input" type="number" min={1} max={180} value={edit.maxDaysAhead} onChange={(e) => setEdit({ ...edit, maxDaysAhead: Number(e.target.value) })} /></label>
        </div>
        <label className="muted">{tr("Location or meeting link")}<input className="input" maxLength={500} value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} /></label>
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 4 }}>
          <legend className="muted" style={{ fontSize: 11 }}>{tr("Available hours ({zone})", { zone: edit.timezone })}</legend>
          {WEEKDAYS.map((name, d) => {
            const list = wins(d);
            return (
              <div key={d} className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "flex-start" }}>
                <label className="row" style={{ width: 130, gap: 6 }}><input type="checkbox" checked={list.length > 0} onChange={(e) => setDay(d, e.target.checked)} />{tr(name)}</label>
                {list.length > 0 && <div style={{ display: "grid", gap: 4 }}>
                  {list.map((w, i) => (
                    <div key={i} className="row" style={{ gap: 6 }}>
                      <input className="input" type="time" style={{ width: "auto" }} aria-label={tr("{day}: from", { day: tr(name) })} value={w.start} onChange={(e) => setWin(d, i, "start", e.target.value)} /><span>–</span>
                      <input className="input" type="time" style={{ width: "auto" }} aria-label={tr("{day}: until", { day: tr(name) })} value={w.end} onChange={(e) => setWin(d, i, "end", e.target.value)} />
                      {list.length > 1 && <button type="button" className="icon-btn sm" title={tr("Remove these hours")} aria-label={tr("Remove these hours")} onClick={() => removeWin(d, i)}>×</button>}
                    </div>
                  ))}
                  {list.length < 4 && <button type="button" className="btn btn-ghost" style={{ justifySelf: "start", fontSize: 11.5 }} onClick={() => addWin(d)}>{tr("+ Add hours")}</button>}
                </div>}
              </div>
            );
          })}
        </fieldset>
        {formError && <div className="error" role="alert">{formError}</div>}
        {calendars.length > 1 && <label className="muted">{tr("Add bookings to")}<select className="input" value={edit.calendarId ?? ""} onChange={(e) => setEdit({ ...edit, calendarId: e.target.value || null })}><option value="">{tr("Default calendar")}</option>{calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>}
        <label className="row"><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> {tr("Page is on")}</label>
        <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn" disabled={saving} onClick={async () => { if (JSON.stringify(edit) === opened || await askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: tr("Discard changes?"), ok: "Discard changes", danger: true })) startEdit(null); }}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={saving} onClick={() => void save()}>{saving ? tr("Saving…") : tr("Save")}</button></div>
      </Modal>
    );
  }
  return (
    <Modal title={tr("Booking pages")} onClose={onClose}>
      <div className="muted" style={{ fontSize: 12.5 }}>{tr("Share a link where people pick a free time with you. Times you're busy in your calendar are never offered. A booking goes into your calendar once the visitor confirms it from the email we send them.")}</div>
      {pages?.map((p) => (
        <div key={p.id} className="row" style={{ justifyContent: "space-between", gap: 8 }}>
          <div style={{ minWidth: 0 }}><strong>{p.title}</strong>{!p.active && <span className="muted"> · {tr("off")}</span>}<div className="muted ellipsis" style={{ fontSize: 11.5 }}>{link(p)}</div></div>
          <div className="row" style={{ gap: 4 }}>
            <button className="btn" onClick={() => void navigator.clipboard.writeText(link(p)).then(() => toast({ text: tr("Link copied") }), () => toast({ text: tr("Couldn't copy the link. Select it and copy it yourself."), kind: "error" }))}>{tr("Copy link")}</button>
            <button className="btn" onClick={() => startEdit(p)}>{tr("Edit")}</button>
            <button className="btn btn-ghost btn-danger" onClick={async () => { if (await askConfirm(tr("Delete the booking page \"{name}\"? Its link stops working; booked events stay.", { name: p.title }), { ok: tr("Delete"), danger: true })) { await api(`calendar/booking-pages/${p.id}`, { method: "DELETE" }).catch((e) => toast({ text: errText(e), kind: "error" })); load(); } }}>{tr("Delete")}</button>
          </div>
        </div>
      ))}
      {pages && !pages.length && <div className="muted">{tr("No booking pages yet.")}</div>}
      <div className="row" style={{ justifyContent: "space-between" }}><button className="btn btn-primary" onClick={() => startEdit(fresh())}>{tr("New booking page")}</button><button className="btn" onClick={onClose}>{tr("Close")}</button></div>
    </Modal>
  );
}

type BookableResource = { id: string; name: string; kind: "room" | "equipment"; capacity: number | null; location: string; archivedAt?: string | null; requiresApproval?: boolean; busy: { startsAt: string; endsAt: string; tentative?: boolean }[] };

/** Rooms and equipment for the event, each marked free or taken at the chosen time (the server refuses a clash too). */
function ResourcePicker({ selected, start, end, eventId, disabled, onChange }: { selected: string[]; start: Date; end: Date; eventId?: string; disabled: boolean; onChange: (ids: string[]) => void }) {
  const [list, setList] = useState<BookableResource[] | null>(null);
  const s = start.getTime(), e = end.getTime();
  useEffect(() => {
    let cancelled = false;
    const q = new URLSearchParams({ from: new Date(s - 86400_000).toISOString(), to: new Date(Math.max(e, s) + 86400_000).toISOString(), ...(eventId ? { except: eventId } : {}) });
    api<BookableResource[]>(`calendar/resources?${q}`).then((r) => { if (!cancelled) setList(r); }, () => { if (!cancelled) setList([]); });
    return () => { cancelled = true; };
  }, [s, e, eventId]);
  if (!list?.length) return null;
  const clash = (r: BookableResource) => r.busy.filter((b) => Date.parse(b.startsAt) < e && Date.parse(b.endsAt) > s);
  const taken = (r: BookableResource) => clash(r).length > 0;
  return (
    <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 4 }}>
      <legend className="muted" style={{ fontSize: 11 }}>{tr("Rooms and equipment")}</legend>
      {list.map((r) => {
        const on = selected.includes(r.id), busy = taken(r), archived = Boolean(r.archivedAt);
        // An archived room the event already has: shown so it can be removed, but it can't be picked again.
        return (
          <label key={r.id} className="row" style={{ fontSize: 12.5, gap: 6 }}>
            <input type="checkbox" disabled={disabled || ((busy || archived) && !on)} checked={on} onChange={(ev) => onChange(ev.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id))} />
            <span>{r.name}{r.capacity ? ` · ${tr("{n} people", { n: r.capacity })}` : ""}{r.location ? ` · ${r.location}` : ""}</span>
            <span className={busy ? "error" : "muted"} style={{ fontSize: 11 }}>{archived ? tr("No longer bookable") : busy ? (clash(r).every((b) => b.tentative) ? tr("Requested at this time (awaiting approval)") : tr("Booked at this time")) : tr("Free")}{r.requiresApproval && !archived ? ` · ${tr("Needs approval")}` : ""}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** Guests' busy times on the event's day (colleagues only), with clashes marked. */
function Availability({ emails, start, end }: { emails: string[]; start: Date; end: Date }) {
  const [data, setData] = useState<Record<string, { start: string; end: string }[] | null> | null>(null);
  const key = emails.join(",") + start.toISOString() + end.toISOString();
  useEffect(() => {
    setData(null);
    // The day's own bounds on the zone's clock (23 or 25 hours on a DST change day), not 24 hours from midnight.
    const day = startOfDay(toWallDate(start));
    const from = fromWallDate(day), to = fromWallDate(addDays(day, 1));
    const t = setTimeout(() => { void api<Record<string, { start: string; end: string }[] | null>>(`calendar/freebusy?emails=${encodeURIComponent(emails.join(","))}&from=${from.toISOString()}&to=${to.toISOString()}`).then(setData).catch(() => setData({})); }, 400);
    return () => clearTimeout(t);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return <div className="muted" style={{ fontSize: 11.5 }}>{tr("Checking availability…")}</div>;
  return (
    <div style={{ display: "grid", gap: 2, fontSize: 11.5 }}>
      {Object.entries(data).map(([email, busy]) => {
        if (busy === null) return <div key={email} className="muted">{tr("{email}: availability not shared (outside your organization)", { email })}</div>;
        const clash = busy.some((b) => new Date(b.start) < end && new Date(b.end) > start);
        return (
          <div key={email} style={{ color: clash ? "#d92d20" : undefined }}>
            {email}: {busy.length ? busy.map((b) => `${fmtDate(b.start, "time")}–${fmtDate(b.end, "time")}`).join(", ") : tr("free all day")}{clash ? ` · ${tr("busy at this time")}` : ""}
          </div>
        );
      })}
    </div>
  );
}

/** A guest as typed in the invite field: "Ann Lee <ann@x.com>" (the name kept), or just the address. */
function formatGuest(a: { email: string; name?: string }): string {
  return a.name ? `"${a.name.replace(/"/g, "")}" <${a.email}>` : a.email;
}

/**
 * The invite field as guests: commas, semicolons or new lines between them; "Name <address>" keeps the name (quoted
 * names may hold commas). A part without angle brackets may hold several addresses separated by spaces.
 */
export function parseGuests(text: string): { email: string; name?: string }[] {
  const split = (honourQuotes: boolean) => {
    const parts: string[] = [];
    let cur = "", quoted = false, angle = false;
    for (const ch of text) {
      if (ch === '"' && !angle && honourQuotes) quoted = !quoted;
      else if (ch === "<" && !quoted) angle = true;
      else if (ch === ">" && !quoted) angle = false;
      if (!quoted && !angle && (ch === "," || ch === ";" || ch === "\n")) { parts.push(cur); cur = ""; } else cur += ch;
    }
    parts.push(cur);
    return { parts, open: quoted || angle };
  };
  // A quote left open ("Ann ann@x.com, bob@y.com) would swallow the rest of the field: then quotes don't group.
  const first = split(true);
  const parts = first.open ? split(false).parts : first.parts;
  const out: { email: string; name?: string }[] = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.*)<\s*([^<>\s]+)\s*>\s*$/.exec(part);
    if (m) {
      const name = m[1]!.trim().replace(/^"(.*)"$/, "$1").trim();
      out.push(name ? { email: m[2]!, name: name.slice(0, 200) } : { email: m[2]! });
    } else {
      // "Ann Lee ann@x.com": words before an address are its name. Words left over without one stay as typed, so the
      // form says which entry isn't an address.
      let name: string[] = [];
      for (const word of part.split(/\s+/).filter(Boolean)) {
        if (!word.includes("@")) { name.push(word.replace(/^"|"$/g, "")); continue; }
        const n = name.join(" ").trim();
        out.push(n ? { email: word.replace(/^<|>$/g, ""), name: n.slice(0, 200) } : { email: word.replace(/^<|>$/g, "") });
        name = [];
      }
      if (name.length) out.push({ email: name.join(" ") });
    }
  }
  const seen = new Set<string>();
  return out.filter((g) => { const k = g.email.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** What's wrong with a booking page's numbers or hours (null when it can be saved). */
function bookingProblem(p: BookingPage): string | null {
  const nums: [number, number, number, string][] = [
    [p.durationMinutes, 5, 480, "Length (minutes)"], [p.bufferMinutes, 0, 240, "Gap between meetings (minutes)"],
    [p.minNoticeHours, 0, 720, "Notice needed (hours)"], [p.maxDaysAhead, 1, 180, "Bookable up to (days ahead)"],
  ];
  for (const [v, min, max, label] of nums) if (!Number.isInteger(v) || v < min || v > max) return tr("{field}: enter a whole number from {min} to {max}.", { field: tr(label), min, max });
  for (const [d, list] of Object.entries(p.hours)) {
    const day = tr(WEEKDAYS[Number(d)] ?? "");
    const sorted = [...list].sort((a, b) => a.start.localeCompare(b.start));
    for (const w of sorted) if (!w.start || !w.end || w.end <= w.start) return tr("{day}: each time range has to end after it starts.", { day });
    for (let i = 1; i < sorted.length; i++) if (sorted[i]!.start < sorted[i - 1]!.end) return tr("{day}: the time ranges overlap.", { day });
  }
  return null;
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
  /** What the link that is on shows: changing "The link shows" only applies to a new link. */
  const [linkDetail, setLinkDetail] = useState<"full" | "busy" | null>(calendar.feed?.detail ?? null);
  const make = async () => {
    if (on && !await askConfirm(tr("Make a new link? The current link stops working, and apps subscribed to it need the new one."), { ok: "Make a new link", danger: true })) return;
    try { const r = await api<{ url: string }>(`calendars/${calendar.id}/feed`, { body: { detail } }); setUrl(r.url); setOn(true); setLinkDetail(detail); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const off = async () => {
    if (!await askConfirm(tr("Turn the link off? Apps subscribed to it stop getting updates."), { ok: "Turn off", danger: true })) return;
    try { await api(`calendars/${calendar.id}/feed`, { method: "DELETE" }); setOn(false); setUrl(null); setLinkDetail(null); toast({ text: tr("Subscription link turned off") }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  return (
    <Modal title={tr("Subscription link: {name}", { name: calendar.name })} onClose={onClose}>
      <div style={{ display: "grid", gap: 10, fontSize: 13 }}>
        <div className="muted">{tr("Add this calendar to Google Calendar, Outlook or Apple Calendar (\"Add calendar from URL\" / \"Subscribe\"). They check it for changes every few hours. Anyone with the link can see what it shows, so keep it private.")}</div>
        <label className="muted">{tr("The link shows")}<select className="input" value={detail} onChange={(e) => setDetail(e.target.value as "full" | "busy")}><option value="full">{tr("All event details")}</option><option value="busy">{tr("Busy times only")}</option></select></label>
        {url && <div className="row"><input className="input" readOnly value={url} onFocus={(e) => e.target.select()} style={{ flex: 1 }} /><button className="btn" onClick={() => void navigator.clipboard.writeText(url).then(() => toast({ text: tr("Link copied") }), () => toast({ text: tr("Couldn't copy; select the link and copy it"), kind: "error" }))}>{tr("Copy")}</button></div>}
        {url && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Copy it now: for safety it isn't shown again. You can always make a new one.")}</div>}
        {on && linkDetail && detail !== linkDetail && <div className="banner" style={{ margin: 0, fontSize: 11.5 }}>{tr("The link that's on still shows {what}. Make a new link to change what it shows.", { what: linkDetail === "busy" ? tr("busy times only") : tr("all event details") })}</div>}
        {on && !url && <div className="muted" style={{ fontSize: 11.5 }}>{linkDetail === "busy" ? tr("A link is on (busy times only). Make a new one to see a link again; the old one then stops working.") : tr("A link is on (all details). Make a new one to see a link again; the old one then stops working.")}</div>}
        <div className="row">
          <button className="btn btn-primary" onClick={() => void make()}>{on ? tr("Make a new link") : tr("Make a link")}</button>
          {on && <button className="btn" onClick={() => void off()}>{tr("Turn off")}</button>}
          <button className="btn btn-ghost" onClick={onClose} style={{ marginLeft: "auto" }}>{tr("Done")}</button>
        </div>
      </div>
    </Modal>
  );
}
