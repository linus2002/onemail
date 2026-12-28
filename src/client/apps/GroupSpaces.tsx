"use client";
/**
 * Group spaces in Streams: a group's shared tasks, events and notes (server: apps/group-spaces.ts), the activity
 * entries they leave in the feed, the "Group tasks" view of ToDo and the group events shown in Calendar.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, CalendarPlus, CheckCircle2, Circle, CircleDot, Download, Flag, ListTodo, MapPin, MessageCircle, MoreHorizontal, NotebookPen, Plus, Send, Trash2, X } from "lucide-react";
import { api } from "../api";
import { Modal, pressable, useMenu, useToast } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, ownZone, toInput, toWallDate } from "../time";
import { askConfirm, askPrompt, errText, useUnsavedGuard } from "./dialogs";
import { addAllDays, allDayDiff, allDayInput, allDayInstant, allDayWall, fromAllDayInput, wallToAllDay } from "./allDay";
import { NoteEditor, type Note } from "./NotesApp";
import { t as tr } from "../i18n";

export type SpaceMember = { userId: string; displayName: string; email: string; role: "moderator" | "member" };
type Status = "open" | "in_progress" | "done";
type Priority = "high" | "medium" | "low" | "none";
export interface GroupTask {
  id: string; groupId: string; groupName: string; groupColor: string; title: string; notes: string; priority: Priority; status: Status;
  dueAt: string | null; completedAt: string | null; createdAt: string; createdBy: string | null; createdByName: string | null;
  assignees: { userId: string; name: string; email: string }[]; commentCount: number; canDelete: boolean;
}
export type Rsvp = "accepted" | "tentative" | "declined";
interface GroupEvent {
  id: string; groupId: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean; rrule: string | null;
  next: { startsAt: string; endsAt: string } | null; rsvps: { userId: string; name: string; status: Rsvp }[]; myRsvp: Rsvp | null; canEdit: boolean; createdByName: string | null;
}
interface NoteSummary { id: string; title: string; snippet: string; updatedAt: string; updatedByName: string | null; canDelete: boolean }
type GroupNote = Note & { createdByName: string | null; updatedByName: string | null; canDelete: boolean };
export type Activity = { kind: "task" | "event" | "note"; action: "created" | "assigned" | "status" | "changed" | "deleted"; id: string; title: string; status?: Status };

const I = { size: 18, strokeWidth: 1.6 } as const;
const PRIO_LABEL: Record<Priority, string> = { high: "High", medium: "Medium", low: "Low", none: "None" };
const PRIO_ARIA: Record<Priority, string> = { high: "High priority", medium: "Medium priority", low: "Low priority", none: "" };
/** "Open" as a task status (the shared "Open" text is the verb), as in ToDo. */
const openLabel = () => { const s = tr("Open (task status)"); return s === "Open (task status)" ? "Open" : s; };
const statusLabel = (s: Status) => (s === "open" ? openLabel() : s === "in_progress" ? tr("In progress") : tr("Done"));
const RSVP_LABEL: Record<Rsvp, string> = { accepted: "Going", tentative: "Maybe", declined: "Not going" };
const REPEAT: [string, string][] = [["", "Does not repeat"], ["FREQ=DAILY", "Daily"], ["FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", "Every weekday (Mon–Fri)"], ["FREQ=WEEKLY", "Weekly"], ["FREQ=MONTHLY", "Monthly"], ["FREQ=YEARLY", "Yearly"]];
const untitled = (s: string) => s.trim() || tr("(untitled)");
/** When an event happens, in the chosen time zone (all-day events by their own dates). */
export function eventWhen(e: { startsAt: string; endsAt: string; allDay: boolean }) {
  if (e.allDay) {
    const days = allDayDiff(e.startsAt, e.endsAt);
    const first = fmtDate(fromWallDate(allDayWall(e.startsAt)), "dateLong");
    return days > 1 ? `${first} – ${fmtDate(fromWallDate(allDayWall(addAllDays(e.endsAt, -1))), "dateLong")}` : `${first} · ${tr("All day")}`;
  }
  return `${fmtDate(e.startsAt, "dateTimeLong")} – ${fmtDate(e.endsAt, "time")}`;
}

// ================================================================ activity entries in the feed
/** The line an activity entry shows, in the reader's language. */
export function activityText(a: Activity, who: string): string {
  const v = { name: who, title: untitled(a.title) };
  if (a.kind === "task") {
    if (a.action === "status") return a.status === "done" ? tr("{name} completed the task “{title}”", v) : a.status === "in_progress" ? tr("{name} started the task “{title}”", v) : tr("{name} reopened the task “{title}”", v);
    if (a.action === "assigned") return tr("{name} assigned the task “{title}”", v);
    if (a.action === "deleted") return tr("{name} deleted the task “{title}”", v);
    return tr("{name} added the task “{title}”", v);
  }
  if (a.kind === "event") {
    if (a.action === "changed") return tr("{name} changed the event “{title}”", v);
    if (a.action === "deleted") return tr("{name} deleted the event “{title}”", v);
    return tr("{name} added the event “{title}”", v);
  }
  if (a.action === "changed") return tr("{name} edited the note “{title}”", v);
  if (a.action === "deleted") return tr("{name} deleted the note “{title}”", v);
  return tr("{name} added the note “{title}”", v);
}
const ACTIVITY_ICON = { task: ListTodo, event: CalendarDays, note: NotebookPen } as const;
export function ActivityLine({ activity, who, onOpen }: { activity: Activity; who: string; onOpen?: (kind: Activity["kind"]) => void }) {
  const Icon = ACTIVITY_ICON[activity.kind];
  const text = activityText(activity, who);
  return (
    <div className="row" style={{ gap: 8, minWidth: 0 }}>
      <Icon size={16} strokeWidth={1.6} className="muted" aria-hidden="true" />
      {onOpen && activity.action !== "deleted"
        ? <button type="button" className="btn btn-ghost" style={{ padding: 0, textAlign: "start", whiteSpace: "normal" }} onClick={() => onOpen(activity.kind)}>{text}</button>
        : <span>{text}</span>}
    </div>
  );
}

// ================================================================ the tabs of a group
export type SpaceTab = "posts" | "tasks" | "events" | "notes";
const TAB_LABEL: Record<SpaceTab, string> = { posts: "Posts", tasks: "Tasks", events: "Events", notes: "Notes" };
export function SpaceTabs({ value, onChange }: { value: SpaceTab; onChange: (v: SpaceTab) => void }) {
  const tabs: SpaceTab[] = ["posts", "tasks", "events", "notes"];
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div className="seg" role="tablist" aria-label={tr("Group space")} style={{ justifySelf: "start", maxWidth: "100%", overflowX: "auto" }}
      onKeyDown={(e) => {
        const i = tabs.indexOf(value);
        const next = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i + tabs.length - 1) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
        if (next < 0) return;
        e.preventDefault();
        onChange(tabs[next]!);
        refs.current[next]?.focus();
      }}>
      {tabs.map((k, i) => (
        <button key={k} ref={(el) => { refs.current[i] = el; }} type="button" role="tab" id={`space-tab-${k}`} aria-selected={value === k} aria-controls="space-panel" tabIndex={value === k ? 0 : -1}
          className={value === k ? "on" : ""} onClick={() => onChange(k)}>{tr(TAB_LABEL[k])}</button>
      ))}
    </div>
  );
}

// ================================================================ tasks
/** A task with a change shown before the server confirms it (assignees come back from the server as people, not ids). */
const optimistic = (x: GroupTask, body: Record<string, unknown>): GroupTask => { const { assignees: _a, ...rest } = body; void _a; return { ...x, ...rest } as GroupTask; };
function StatusIcon({ status }: { status: Status }) {
  return status === "done" ? <CheckCircle2 {...I} color="var(--flag-followup)" /> : status === "in_progress" ? <CircleDot {...I} color="var(--accent)" /> : <Circle {...I} />;
}

function TaskRow({ task, on, showGroup, onOpen, onToggle }: { task: GroupTask; on: boolean; showGroup: boolean; onOpen: () => void; onToggle: () => void }) {
  const overdue = task.dueAt && task.status !== "done" && new Date(task.dueAt) < new Date();
  return (
    <div className={`item-row${on ? " on" : ""}`} {...pressable(onOpen)}>
      <button className="icon-btn sm" title={task.status === "done" ? tr("Mark as open") : tr("Mark as completed")} aria-label={task.status === "done" ? tr("Mark as open") : tr("Mark as completed")} onClick={(e) => { e.stopPropagation(); onToggle(); }}>
        <StatusIcon status={task.status} />
      </button>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className={`ellipsis${task.status === "done" ? " done" : ""}`}>{task.title}</div>
        <div className="muted ellipsis" style={{ fontSize: 11 }}>
          {showGroup && <span style={{ color: task.groupColor }}>{task.groupName} · </span>}
          {statusLabel(task.status)}
          {task.assignees.length > 0 && ` · ${tr("assigned to {name}", { name: task.assignees.map((a) => a.name).join(", ") })}`}
          {task.commentCount > 0 && <> · <MessageCircle size={11} strokeWidth={1.6} aria-hidden="true" /> {task.commentCount}</>}
        </div>
      </div>
      {task.priority !== "none" && <Flag size={16} strokeWidth={1.6} className={`prio-${task.priority}`} aria-label={tr(PRIO_ARIA[task.priority])} />}
      {task.dueAt && <span className={overdue ? "error" : "muted"} style={{ fontSize: 11, display: "flex", gap: 4, alignItems: "center" }}><CalendarDays size={15} strokeWidth={1.6} aria-hidden="true" />{fmtDate(task.dueAt, "dayMonth")}</span>}
    </div>
  );
}

/** The group's tasks, with a quick add line and the open task's details beside the list (keyed by group: another group starts closed). */
export function GroupTasks({ groupId, members, tick }: { groupId: string; members: SpaceMember[]; tick: number }) {
  const toast = useToast();
  const [tasks, setTasks] = useState<GroupTask[]>([]);
  const [show, setShow] = useState<"open" | "mine" | "done">("open");
  const [openId, setOpenId] = useState<string | null>(null);
  const [quick, setQuick] = useState("");
  const [adding, setAdding] = useState(false);
  const [meId, setMeId] = useState("");
  useEffect(() => { api<{ user: { id: string } }>("me").then((r) => setMeId(r.user.id), () => undefined); }, []);
  const load = useCallback(() => api<GroupTask[]>(`streams/groups/${groupId}/tasks`).then(setTasks, (e: unknown) => toast({ text: errText(e), kind: "error" })), [groupId, toast]);
  useEffect(() => { void load(); }, [load, tick]);
  const patch = async (id: string, body: Record<string, unknown>) => {
    setTasks((cur) => cur.map((x) => (x.id === id ? optimistic(x, body) : x)));
    try { await api(`streams/tasks/${id}`, { method: "PATCH", body }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
    void load();
  };
  const shown = tasks.filter((x) => (show === "done" ? x.status === "done" : x.status !== "done" && (show === "open" || x.assignees.some((a) => a.userId === meId))));
  const open = tasks.find((x) => x.id === openId) ?? null;
  return (
    <div className={open ? "split-view" : ""} style={{ minHeight: 0 }}>
      <div style={{ display: "grid", gap: 6, alignContent: "start" }}>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <div className="seg" role="group" aria-label={tr("Show")}>
            {([["open", "Open (task status)"], ["mine", "Assigned to me"], ["done", "Done"]] as const).map(([k, l]) => (
              <button key={k} type="button" className={show === k ? "on" : ""} aria-pressed={show === k} onClick={() => setShow(k)}>{k === "open" ? openLabel() : tr(l)}</button>
            ))}
          </div>
        </div>
        {show !== "done" && (
          <form className="item-row" style={{ cursor: "default" }} onSubmit={async (e) => {
            e.preventDefault();
            const title = quick.trim();
            if (!title || adding) return;
            setAdding(true);
            try { const t = await api<GroupTask>(`streams/groups/${groupId}/tasks`, { body: { title, assignees: show === "mine" && meId ? [meId] : [] } }); setQuick((cur) => (cur === quick ? "" : cur)); await load(); setOpenId(t.id); }
            catch (err) { toast({ text: errText(err), kind: "error" }); }
            finally { setAdding(false); }
          }}>
            <Plus {...I} className="muted" aria-hidden="true" />
            <input className="input" style={{ border: 0, padding: 0 }} aria-label={tr("Add a group task")} placeholder={tr("Add a task for the group — press Enter")} value={quick} onChange={(e) => setQuick(e.target.value)} />
          </form>
        )}
        {shown.map((x) => <TaskRow key={x.id} task={x} on={openId === x.id} showGroup={false} onOpen={() => setOpenId(x.id)} onToggle={() => void patch(x.id, { status: x.status === "done" ? "open" : "done" })} />)}
        {shown.length === 0 && <div className="empty"><ListTodo size={34} strokeWidth={1.4} /><div>{tr("No tasks here.")}</div></div>}
      </div>
      {open && <GroupTaskDetail key={open.id} task={open} members={members} onPatch={patch} onDeleted={() => { setOpenId(null); void load(); }} onClose={() => setOpenId(null)} />}
    </div>
  );
}

/** A group task's details: any member edits it; its author or a moderator deletes it. Used in Streams and in ToDo. */
export function GroupTaskDetail({ task, members: given, onPatch, onDeleted, onClose }: {
  task: GroupTask; members?: SpaceMember[]; onPatch: (id: string, body: Record<string, unknown>) => Promise<void>; onDeleted: () => void; onClose: () => void;
}) {
  const toast = useToast();
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [loaded, setLoaded] = useState<SpaceMember[] | null>(null);
  useEffect(() => {
    if (given) return;
    let live = true;
    api<{ members: SpaceMember[] }>(`streams/groups/${task.groupId}`).then((g) => { if (live) setLoaded(g.members); }, () => { if (live) setLoaded([]); });
    return () => { live = false; };
  }, [given, task.groupId]);
  const members = given ?? loaded ?? [];
  // Title and notes save when the field loses focus; leaving first saves them too.
  const pending = useRef({ title, notes });
  useEffect(() => { pending.current = { title, notes }; });
  const live = useRef({ task, onPatch });
  useEffect(() => { live.current = { task, onPatch }; });
  useUnsavedGuard(() => (pending.current.title.trim() !== "" && pending.current.title !== live.current.task.title) || pending.current.notes !== live.current.task.notes);
  const deleted = useRef(false);
  useEffect(() => () => {
    if (deleted.current) return;
    const { title: tt, notes: nn } = pending.current;
    const { task: cur, onPatch: save } = live.current;
    const body: Record<string, unknown> = {};
    if (tt.trim() && tt !== cur.title) body.title = tt;
    if (nn !== cur.notes) body.notes = nn;
    if (Object.keys(body).length) void save(cur.id, body);
  }, []);
  const assigned = new Set(task.assignees.map((a) => a.userId));
  const toggleAssignee = (id: string) => void onPatch(task.id, { assignees: assigned.has(id) ? [...assigned].filter((x) => x !== id) : [...assigned, id] });

  type Comment = { id: string; text: string; authorName: string | null; createdAt: string; canDelete: boolean };
  const [comments, setComments] = useState<Comment[]>([]);
  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);
  const loadComments = useCallback(() => api<Comment[]>(`streams/tasks/${task.id}/comments`).then(setComments, () => setComments([])), [task.id]);
  useEffect(() => { void loadComments(); }, [loadComments, task.commentCount]);
  const send = async () => {
    if (!comment.trim() || sending) return;
    setSending(true);
    try { await api(`streams/tasks/${task.id}/comments`, { body: { text: comment } }); setComment(""); await loadComments(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setSending(false); }
  };
  const dueValue = task.dueAt ? toInput(task.dueAt, false) : "";
  return (
    <div className="detail" aria-label={tr("Task details")} role="region">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="muted">{tr("Task details")}</span>
        <button className="icon-btn" onClick={onClose} aria-label={tr("Close")} title={tr("Close")}><X size={17} strokeWidth={1.6} /></button>
      </div>
      <input className="input" style={{ fontSize: 14 }} aria-label={tr("Title")} value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() && title !== task.title && void onPatch(task.id, { title })} />
      <div className="row">
        <label style={{ flex: 1 }}>{tr("Status")}
          <select className="input" value={task.status} onChange={(e) => void onPatch(task.id, { status: e.target.value })}>
            {(["open", "in_progress", "done"] as const).map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
          </select>
        </label>
        <label style={{ flex: 1 }}>{tr("Priority")}
          <select className="input" value={task.priority} onChange={(e) => void onPatch(task.id, { priority: e.target.value })}>
            {(Object.keys(PRIO_LABEL) as Priority[]).map((p) => <option key={p} value={p}>{tr(PRIO_LABEL[p])}</option>)}
          </select>
        </label>
      </div>
      <label>{tr("Due date")}
        <input className="input" type="date" value={dueValue} onChange={(e) => void onPatch(task.id, { dueAt: e.target.value ? fromInput(`${e.target.value}T17:00`)?.toISOString() ?? null : null })} />
      </label>
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 2 }}>
        <legend className="muted" style={{ fontSize: 11.5, marginBottom: 4 }}>{tr("Assigned to")}</legend>
        <div style={{ maxHeight: 160, overflowY: "auto", display: "grid", gap: 2 }}>
          {members.map((m) => (
            <label key={m.userId} className="row" style={{ gap: 6 }}>
              <input type="checkbox" className="check" checked={assigned.has(m.userId)} onChange={() => toggleAssignee(m.userId)} />
              <span className="ellipsis">{m.displayName} <span className="muted">{m.email}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      <label>{tr("Notes")}<textarea className="input" rows={5} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== task.notes && void onPatch(task.id, { notes })} /></label>
      <div style={{ display: "grid", gap: 6 }}>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Comments")}</div>
        {comments.map((c) => (
          <div key={c.id} className="comment">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div><strong>{c.authorName ?? tr("Former member")}</strong> <span className="muted" style={{ fontSize: 11 }}>{fmtDate(c.createdAt)}</span></div>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{c.text}</div>
            </div>
            {c.canDelete && <button className="icon-btn sm" title={tr("Delete comment")} aria-label={tr("Delete comment")} onClick={async () => { if (await askConfirm(tr("Delete this comment?"), { ok: "Delete comment", danger: true })) void api(`streams/task-comments/${c.id}`, { method: "DELETE" }).then(loadComments, (e: unknown) => toast({ text: errText(e), kind: "error" })); }}><X size={15} /></button>}
          </div>
        ))}
        <form className="row" style={{ alignItems: "flex-start" }} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <textarea className="input" rows={1} aria-label={tr("Write a comment")} placeholder={tr("Write a comment")} value={comment} onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); } }} />
          <button className="btn" disabled={!comment.trim() || sending} title={tr("Comment")} aria-label={tr("Comment")}><Send size={15} strokeWidth={1.6} /></button>
        </form>
      </div>
      <div className="muted" style={{ fontSize: 11 }}>
        {tr("Added by {name} · {date}", { name: task.createdByName ?? tr("Former member"), date: fmtDate(task.createdAt) })}
        {task.completedAt && ` · ${tr("completed {date}", { date: fmtDate(task.completedAt) })}`}
      </div>
      {task.canDelete && <button className="btn btn-danger" style={{ justifySelf: "start" }} onClick={async () => {
        if (!await askConfirm(tr("Delete this group task?"), { ok: "Delete", danger: true })) return;
        deleted.current = true;
        try { await api(`streams/tasks/${task.id}`, { method: "DELETE" }); toast({ text: tr("Task deleted") }); onDeleted(); }
        catch (e) { deleted.current = false; toast({ text: errText(e), kind: "error" }); }
      }}><Trash2 {...I} />{tr("Delete task")}</button>}
    </div>
  );
}

/** ToDo → Group tasks: the group tasks assigned to me, in every group I'm in. */
export function MyGroupTasks({ openTaskId }: { openTaskId?: string | null } = {}) {
  const toast = useToast();
  const [tasks, setTasks] = useState<GroupTask[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  // A notification's task (openTaskId) opens once the list has loaded.
  const opened = useRef<string | null>(null);
  const load = useCallback(() => api<GroupTask[]>("streams/my-tasks").then((ts) => {
    setTasks(ts);
    if (openTaskId && opened.current !== openTaskId) {
      opened.current = openTaskId;
      const t = ts.find((x) => x.id === openTaskId);
      if (t) { setOpenId(t.id); if (t.status === "done") setShowDone(true); }
      else toast({ text: tr("That task wasn't found. It may have been deleted.") });
    }
  }, (e: unknown) => { setTasks([]); toast({ text: errText(e), kind: "error" }); }), [toast, openTaskId]);
  useEffect(() => { void load(); }, [load]);
  const patch = async (id: string, body: Record<string, unknown>) => {
    setTasks((cur) => (cur ?? []).map((x) => (x.id === id ? optimistic(x, body) : x)));
    try { await api(`streams/tasks/${id}`, { method: "PATCH", body }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
    void load();
  };
  const shown = (tasks ?? []).filter((x) => (showDone ? x.status === "done" : x.status !== "done"));
  const open = (tasks ?? []).find((x) => x.id === openId) ?? null;
  return (
    <div className={open ? "split-view" : ""} style={{ flex: 1, minHeight: 0 }}>
      <div className="app-body">
        <div className="row" style={{ padding: "4px 0 8px" }}>
          <label className="row muted" style={{ gap: 6 }}><input type="checkbox" className="check" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />{tr("Show done tasks")}</label>
        </div>
        {shown.map((x) => <TaskRow key={x.id} task={x} on={openId === x.id} showGroup onOpen={() => setOpenId(x.id)} onToggle={() => void patch(x.id, { status: x.status === "done" ? "open" : "done" })} />)}
        {tasks && shown.length === 0 && <div className="empty"><ListTodo size={34} strokeWidth={1.4} /><div>{tr("No group tasks are assigned to you.")}</div></div>}
      </div>
      {open && <GroupTaskDetail key={open.id} task={open} onPatch={patch} onDeleted={() => { setOpenId(null); void load(); }} onClose={() => setOpenId(null)} />}
    </div>
  );
}

// ================================================================ events
function RsvpButtons({ eventId, value, onChanged }: { eventId: string; value: Rsvp | null; onChanged: (v: Rsvp | null) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const set = async (v: Rsvp) => {
    if (busy) return;
    const next = value === v ? null : v;
    setBusy(true);
    try { await api(`streams/events/${eventId}/rsvp`, { method: "PUT", body: { status: next } }); onChanged(next); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <div className="seg" role="group" aria-label={tr("Your answer")}>
      {(["accepted", "tentative", "declined"] as const).map((k) => <button key={k} type="button" disabled={busy} className={value === k ? "on" : ""} aria-pressed={value === k} onClick={() => void set(k)}>{tr(RSVP_LABEL[k])}</button>)}
    </div>
  );
}

const downloadIcs = (id: string) => { const a = document.createElement("a"); a.href = `/api/streams/events/${id}/ics`; a.download = "event.ics"; a.click(); };

/** The group's events: upcoming first (next date of repeating ones), then past ones. */
export function GroupEvents({ groupId, tick }: { groupId: string; tick: number }) {
  const toast = useToast();
  const menu = useMenu();
  const [events, setEvents] = useState<GroupEvent[]>([]);
  const [editing, setEditing] = useState<GroupEvent | "new" | null>(null);
  const load = useCallback(() => api<GroupEvent[]>(`streams/groups/${groupId}/events`).then(setEvents, (e: unknown) => toast({ text: errText(e), kind: "error" })), [groupId, toast]);
  useEffect(() => { void load(); }, [load, tick]);
  const upcoming = events.filter((e) => e.next), past = events.filter((e) => !e.next).slice(0, 20);
  const row = (e: GroupEvent) => {
    const when = e.next ?? { startsAt: e.startsAt, endsAt: e.endsAt };
    const going = e.rsvps.filter((r) => r.status === "accepted");
    return (
      <div key={e.id} className="post-card" style={{ gap: 6 }}>
        <div className="row" style={{ alignItems: "flex-start" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>{e.title}</strong>
            <div className="muted" style={{ fontSize: 12 }}>{eventWhen({ ...when, allDay: e.allDay })}{e.rrule ? ` · ${tr("repeats")}` : ""}</div>
            {e.location && <div className="muted" style={{ fontSize: 12 }}><MapPin size={12} strokeWidth={1.6} aria-hidden="true" /> {e.location}</div>}
          </div>
          <button className="icon-btn sm" title={tr("Event options")} aria-label={tr("Event options")} onClick={(ev) => menu.openAt(ev.currentTarget, [
            ...(e.canEdit ? [{ label: tr("Edit event"), onClick: () => setEditing(e) }] : []),
            { label: tr("Download .ics"), onClick: () => downloadIcs(e.id) },
            ...(e.canEdit ? [{ label: tr("Delete event"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete \"{title}\" for everyone in the group?", { title: e.title }), { ok: "Delete event", danger: true })) void api(`streams/events/${e.id}`, { method: "DELETE" }).then(load, (err: unknown) => toast({ text: errText(err), kind: "error" })); } }] : []),
          ])}><MoreHorizontal {...I} /></button>
        </div>
        {e.description && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{e.description}</div>}
        <div className="row" style={{ flexWrap: "wrap", justifyContent: "space-between" }}>
          {e.next ? <RsvpButtons eventId={e.id} value={e.myRsvp} onChanged={() => void load()} /> : <span />}
          <span className="muted" style={{ fontSize: 11.5 }} title={e.rsvps.map((r) => `${r.name}: ${tr(RSVP_LABEL[r.status])}`).join("\n")}>
            {tr("{going} going · {maybe} maybe · {no} not going", { going: going.length, maybe: e.rsvps.filter((r) => r.status === "tentative").length, no: e.rsvps.filter((r) => r.status === "declined").length })}
          </span>
        </div>
      </div>
    );
  };
  return (
    <div style={{ display: "grid", gap: 10, alignContent: "start" }}>
      <div className="row"><button className="btn btn-primary" onClick={() => setEditing("new")}><CalendarPlus size={16} strokeWidth={1.6} />{tr("New event")}</button>
        <span className="muted" style={{ fontSize: 11.5 }}>{tr("Group events also show in each member's Calendar.")}</span></div>
      {upcoming.map(row)}
      {past.length > 0 && <div className="section-title" style={{ padding: 0 }}>{tr("Past events")}</div>}
      {past.map(row)}
      {events.length === 0 && <div className="empty"><CalendarDays size={34} strokeWidth={1.4} /><div>{tr("No group events yet.")}</div></div>}
      {editing && <GroupEventDialog groupId={groupId} initial={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />}
      {menu.node}
    </div>
  );
}

/** Add or change a group event (the whole series; a repeating event's own first date). */
function GroupEventDialog({ groupId, initial, onClose, onSaved }: { groupId: string; initial: GroupEvent | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f0] = useState(() => {
    if (initial) return { title: initial.title, description: initial.description, location: initial.location, allDay: initial.allDay, rrule: initial.rrule ?? "",
      start: initial.allDay ? allDayInstant(initial.startsAt) : new Date(initial.startsAt), end: initial.allDay ? allDayInstant(initial.endsAt) : new Date(initial.endsAt) };
    const w = toWallDate(new Date()); w.setHours(w.getHours() + 1, 0, 0, 0);
    const start = fromWallDate(w);
    return { title: "", description: "", location: "", allDay: false, rrule: "", start, end: new Date(start.getTime() + 3600_000) };
  });
  const [f, setF] = useState(f0);
  const dirty = JSON.stringify(f) !== JSON.stringify(f0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useUnsavedGuard(() => dirty && !busy);
  const setDate = (key: "start" | "end", v: string) => {
    const picked = f.allDay ? fromAllDayInput(v) : fromInput(v);
    if (!picked) return;
    const d = f.allDay && key === "end" ? addAllDays(picked, 1) : picked;
    setF((x) => ({ ...x, [key]: d, ...(key === "start" && d >= x.end ? { end: x.allDay ? addAllDays(d, 1) : new Date(d.getTime() + 3600_000) } : {}) }));
  };
  const setAllDay = (on: boolean) => setF((x) => {
    if (!on) { const start = fromWallDate(allDayWall(x.start)); return { ...x, allDay: false, start, end: new Date(start.getTime() + 3600_000) }; }
    const day = wallToAllDay(toWallDate(x.start));
    return { ...x, allDay: true, start: day, end: addAllDays(day, 1) };
  });
  const value = (d: Date) => (f.allDay ? allDayInput(d) : toInput(d, true));
  const save = async () => {
    if (busy) return;
    setError(null);
    const start = f.allDay ? allDayInstant(f.start) : f.start;
    const end = f.allDay ? (allDayDiff(start, f.end) > 0 ? allDayInstant(f.end) : addAllDays(start, 1)) : f.end;
    const body = { title: f.title, description: f.description, location: f.location, allDay: f.allDay, startsAt: start.toISOString(), endsAt: end.toISOString(), timezone: ownZone(), rrule: f.rrule || null };
    setBusy(true);
    try {
      await api(initial ? `streams/events/${initial.id}` : `streams/groups/${groupId}/events`, { method: initial ? "PATCH" : "POST", body });
      toast({ text: initial ? tr("Event updated") : tr("Event created") });
      onSaved();
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  return (
    <Modal title={initial ? tr("Edit event") : tr("New event")} onClose={onClose} dirty={dirty && !busy}>
      <form style={{ display: "grid", gap: 10, maxWidth: 520 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <input className="input" placeholder={tr("Add title")} aria-label={tr("Title")} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} autoFocus style={{ fontSize: 14 }} required />
        <label className="row muted"><input type="checkbox" className="check" checked={f.allDay} onChange={(e) => setAllDay(e.target.checked)} /> {tr("All day")}</label>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <input className="input" aria-label={tr("Starts")} type={f.allDay ? "date" : "datetime-local"} value={value(f.start)} onChange={(e) => setDate("start", e.target.value)} />
          <span className="muted">{tr("to")}</span>
          <input className="input" aria-label={tr("Ends")} type={f.allDay ? "date" : "datetime-local"} value={value(f.allDay ? addAllDays(f.end, -1) : f.end)} min={f.allDay ? allDayInput(f.start) : undefined} onChange={(e) => setDate("end", e.target.value)} />
        </div>
        {initial?.rrule && <div className="muted" style={{ fontSize: 11 }}>{tr("Changes apply to every date of this repeating event.")}</div>}
        <select className="input" aria-label={tr("Repeat")} value={f.rrule} onChange={(e) => setF({ ...f, rrule: e.target.value })}>
          {REPEAT.map(([v, l]) => <option key={v} value={v}>{tr(l)}</option>)}
          {f.rrule && !REPEAT.some(([v]) => v === f.rrule) && <option value={f.rrule}>{tr("Custom ({rule})", { rule: f.rrule })}</option>}
        </select>
        <input className="input" placeholder={tr("Location")} aria-label={tr("Location")} value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} />
        <textarea className="input" rows={4} placeholder={tr("Description")} aria-label={tr("Description")} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Every member of the group sees this event and can answer whether they're going.")}</div>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className="btn btn-primary" disabled={busy || !f.title.trim()}>{busy ? tr("Saving…") : tr("Save")}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Calendar: a group event shown in the overlay, with the person's answer. */
export type GroupOccurrence = { id: string; streamGroupId: string; groupName: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean; rrule: string | null; myRsvp: Rsvp | null; color: string };
export function GroupEventInfo({ occ, onClose, onChanged }: { occ: GroupOccurrence; onClose: () => void; onChanged: () => void }) {
  const [rsvp, setRsvp] = useState<Rsvp | null>(occ.myRsvp);
  return (
    <Modal title={occ.title} onClose={onClose}>
      <div style={{ display: "grid", gap: 8, maxWidth: 480 }}>
        <div className="row" style={{ gap: 6 }}><span className="dot" style={{ width: 10, height: 10, borderRadius: 5, background: occ.color }} aria-hidden="true" /><span>{tr("Event of the Streams group {name}", { name: occ.groupName })}</span></div>
        <div>{eventWhen(occ)}{occ.rrule ? ` · ${tr("repeats")}` : ""}</div>
        {occ.location && <div className="muted"><MapPin size={13} strokeWidth={1.6} aria-hidden="true" /> {occ.location}</div>}
        {occ.description && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{occ.description}</div>}
        <RsvpButtons eventId={occ.id} value={rsvp} onChanged={(v) => { setRsvp(v); onChanged(); }} />
        <div className="row" style={{ justifyContent: "space-between" }}>
          <a className="btn" href={`/api/streams/events/${occ.id}/ics`}><Download size={15} strokeWidth={1.6} />{tr("Download .ics")}</a>
          <button className="btn" onClick={onClose}>{tr("Close")}</button>
        </div>
      </div>
    </Modal>
  );
}

// ================================================================ notes
/** The group's shared notes; each opens in the notes editor, saved with the same conflict guard as personal notes. */
export function GroupNotes({ groupId, tick }: { groupId: string; tick: number }) {
  const toast = useToast();
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [open, setOpen] = useState<GroupNote | null>(null);
  const load = useCallback(() => api<NoteSummary[]>(`streams/groups/${groupId}/notes`).then(setNotes, (e: unknown) => toast({ text: errText(e), kind: "error" })), [groupId, toast]);
  useEffect(() => { void load(); }, [load, tick]);
  const openNote = async (id: string) => {
    try { setOpen(await api<GroupNote>(`streams/notes/${id}`)); } catch (e) { toast({ text: errText(e), kind: "error" }); void load(); }
  };
  // "Last edited by": as the note was opened, then as each save leaves it.
  const [saved, setSaved] = useState<{ id: string; name: string | null; at: string } | null>(null);
  const history = open ? (saved?.id === open.id ? saved : { name: open.updatedByName, at: open.updatedAt }) : null;
  return (
    <div style={{ display: "grid", gap: 6, alignContent: "start" }}>
      <div className="row"><button className="btn btn-primary" onClick={async () => {
        const title = (await askPrompt(tr("Note title"), "", { title: tr("New group note") }))?.trim();
        if (!title) return;
        try { const n = await api<GroupNote>(`streams/groups/${groupId}/notes`, { body: { title } }); void load(); setOpen(n); }
        catch (e) { toast({ text: errText(e), kind: "error" }); }
      }}><Plus {...I} />{tr("New group note")}</button>
        <span className="muted" style={{ fontSize: 11.5 }}>{tr("Every member of the group can edit these notes.")}</span></div>
      {notes.map((n) => (
        <div key={n.id} className="item-row" {...pressable(() => void openNote(n.id))}>
          <NotebookPen {...I} className="muted" aria-hidden="true" />
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="ellipsis"><strong>{untitled(n.title)}</strong></div>
            {n.snippet && <div className="muted ellipsis" style={{ fontSize: 12 }}>{n.snippet}</div>}
            <div className="muted" style={{ fontSize: 11 }}>{tr("Last edited by {name} · {date}", { name: n.updatedByName ?? tr("Former member"), date: fmtDate(n.updatedAt) })}</div>
          </div>
        </div>
      ))}
      {notes.length === 0 && <div className="empty"><NotebookPen size={34} strokeWidth={1.4} /><div>{tr("No group notes yet.")}</div></div>}
      {open && <NoteEditor key={open.id} note={open} fresh={false} allBooks={[]} onClose={() => { setOpen(null); void load(); }} onDeleted={() => { setOpen(null); void load(); }}
        group={{
          path: `streams/notes/${open.id}`,
          onSaved: (n) => { const g = n as GroupNote; setSaved({ id: g.id, name: g.updatedByName, at: g.updatedAt }); },
          footer: (status) => <>
            <span className="muted" style={{ fontSize: 11 }}>{history ? tr("Last edited by {name} · {date}", { name: history.name ?? tr("Former member"), date: fmtDate(history.at) }) : ""}{status ? ` · ${status}` : ""}</span>
            {open.canDelete && <button className="btn btn-danger" onClick={async () => {
              if (!await askConfirm(tr("Delete this note for everyone in the group?"), { ok: "Delete", danger: true })) return;
              try { await api(`streams/notes/${open.id}`, { method: "DELETE" }); setOpen(null); void load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
            }}><Trash2 {...I} />{tr("Delete")}</button>}
          </>,
        }} />}
    </div>
  );
}
