"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff, CalendarDays, CheckCircle2, Circle, CircleDot, Flag, ListPlus, ListTodo, Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { AppFiles } from "./AppFiles";
import { useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, toInput, toWallDate } from "../time";
import { askConfirm, askPrompt, errText, useUnsavedGuard } from "./dialogs";
import { useEmptyNames } from "./emptyNames";
import { t as tr } from "../i18n";
import { MyGroupTasks } from "./GroupSpaces";

interface Task {
  id: string; parentId: string | null; list: string; title: string; notes: string; priority: "high" | "medium" | "low" | "none";
  status: "open" | "in_progress" | "completed"; dueAt: string | null; completedAt: string | null; reminderAt: string | null; reminderVia: "both" | "notification" | "email"; sourceMessageId: string | null; createdAt: string;
  repeat?: "daily" | "weekdays" | "weekly" | "monthly" | "yearly" | null;
  /** Mine = I created it; otherwise it was assigned to me (I can change its status only). */
  mine?: boolean; owner?: { name: string; email: string } | null; assignee?: { name: string; email: string } | null;
}
type Filter = { kind: "all" | "today" | "upcoming" | "overdue" | "completed" | "assigned" | "group" } | { kind: "list"; list: string };
const REPEAT_LABEL = { daily: "Every day", weekdays: "Every weekday", weekly: "Every week", monthly: "Every month", yearly: "Every year" } as const;
const PRIO_LABEL = { high: "High", medium: "Medium", low: "Low", none: "None" } as const;
const PRIO_ARIA = { high: "High priority", medium: "Medium priority", low: "Low priority", none: "" } as const;
/** "Open" as a task status (the shared "Open" text is the verb). */
const openLabel = () => { const s = tr("Open (task status)"); return s === "Open (task status)" ? "Open" : s; };
const STATUS_LABEL = { in_progress: "In progress", completed: "Completed" } as const;
const statusLabel = (s: Task["status"]) => (s === "open" ? openLabel() : tr(STATUS_LABEL[s]));
/** The default list is named "Personal" on the server; show it in the interface language. */
const listName = (l: string) => (l === "Personal" ? tr("Personal") : l);
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const I = { size: 19, strokeWidth: 1.6 } as const;

/**
 * `openItemId` opens that task's details once the tasks are loaded (e.g. from a search result);
 * `onOpenedItem` is called once handled, so the parent can clear the prop.
 */
export function TodoApp({ openItemId, onOpenedItem }: { openItemId?: string | null; onOpenedItem?: () => void } = {}) {
  const toast = useToast();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [openId, setOpenId] = useState<string | null>(null);
  const [quick, setQuick] = useState("");
  const [extraLists, setExtraLists] = useEmptyNames("todo-lists");
  const [adding, setAdding] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(() => api<Task[]>("tasks").then((r) => { setTasks(r); setLoaded(true); }, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  useEffect(() => { void load(); }, [load]);
  // Open a given task (e.g. a search result), in a view that lists it.
  const handled = useRef<string | null>(null);
  const [groupOpenId, setGroupOpenId] = useState<string | null>(null);
  useEffect(() => {
    if (!openItemId || !loaded || handled.current === openItemId) return;
    handled.current = openItemId;
    const task = tasks.find((x) => x.id === openItemId);
    if (task) { setFilter(task.status === "completed" ? { kind: "completed" } : { kind: "list", list: task.list }); setOpenId(task.id); }
    else { setFilter({ kind: "group" }); setGroupOpenId(openItemId); } // not a personal task: maybe a Streams group task
    onOpenedItem?.();
  }, [openItemId, loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  // A remembered empty list that now has tasks on the server doesn't need remembering any more.
  useEffect(() => { if (tasks.length) setExtraLists((x) => x.filter((l) => !tasks.some((t) => t.list === l))); }, [tasks, setExtraLists]);

  const lists = useMemo(() => [...new Set(["Personal", ...tasks.map((t) => t.list), ...extraLists])].sort(), [tasks, extraLists]);
  // Days in the time zone chosen in Settings (the one due dates are written and shown in), not the browser's.
  const wallToday = toWallDate(new Date()); wallToday.setHours(0, 0, 0, 0);
  const today = fromWallDate(wallToday);
  const wallTomorrow = new Date(wallToday); wallTomorrow.setDate(wallTomorrow.getDate() + 1);
  const tomorrow = fromWallDate(wallTomorrow);
  const top = tasks.filter((t) => !t.parentId);
  const shown = top.filter((t) => {
    const due = t.dueAt ? new Date(t.dueAt) : null;
    switch (filter.kind) {
      case "all": return t.status !== "completed";
      case "today": return t.status !== "completed" && due !== null && due < tomorrow;
      case "upcoming": return t.status !== "completed" && due !== null && due >= tomorrow;
      case "overdue": return t.status !== "completed" && due !== null && due < today;
      case "completed": return t.status === "completed";
      case "list": return t.list === filter.list;
      case "assigned": return t.status !== "completed" && (t.mine === false || Boolean(t.assignee));
      case "group": return false; // Streams group tasks: their own view (GroupSpaces.tsx)
    }
  });
  const [board, setBoard] = useState(false);
  const count = (f: Filter) => top.filter((t) => t.status !== "completed" && (f.kind === "list" ? t.list === f.list : f.kind === "all" ? true : f.kind === "today" ? t.dueAt && new Date(t.dueAt) < tomorrow : f.kind === "overdue" ? t.dueAt && new Date(t.dueAt) < today : f.kind === "upcoming" ? t.dueAt && new Date(t.dueAt) >= tomorrow : false)).length;

  const patch = async (id: string, body: Partial<Task>) => {
    setTasks((cur) => cur.map((t) => (t.id === id ? { ...t, ...body } : t)));
    try { await api(`tasks/${id}`, { method: "PATCH", body }); } catch (e) { toast({ text: errText(e), kind: "error" }); }
    void load();
  };
  /** A subtask goes into its parent's list, with no due date of its own; a task into the list being shown. */
  /** True once added; the typed text is kept (for another try) when it wasn't. */
  const add = async (title: string, parent: Task | null = null): Promise<boolean> => {
    if (!title.trim() || adding) return false;
    const list = parent ? parent.list : filter.kind === "list" ? filter.list : "Personal";
    const due = new Date(wallToday); due.setHours(17, 0, 0, 0);
    const dueAt = !parent && filter.kind === "today" ? fromWallDate(due).toISOString() : null;
    setAdding(true);
    try { await api("tasks", { body: { title, parentId: parent?.id ?? null, list, dueAt } }); void load(); return true; }
    catch (e) { toast({ text: errText(e), kind: "error" }); return false; } finally { setAdding(false); }
  };
  const toggle = (t: Task) => void patch(t.id, { status: t.status === "completed" ? "open" : "completed" });
  const open = tasks.find((t) => t.id === openId) ?? null;
  const filterTitle = filter.kind === "list" ? listName(filter.list) : tr({ all: "All tasks", today: "Due today", upcoming: "Upcoming", overdue: "Overdue", completed: "Completed", assigned: "Assigned", group: "Group tasks" }[filter.kind]);
  const nav = (f: Filter, label: string) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => { setFilter(f); setOpenId(null); }}>
      <span>{label}</span>{f.kind !== "completed" && count(f) > 0 && <span className="count">{count(f)}</span>}
    </button>
  );

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => document.getElementById("todo-quick")?.focus()}><Plus {...I} />{tr("New Task")}</button>
        <div className="section-title">{tr("My tasks")}</div>
        {nav({ kind: "all" }, tr("All tasks"))}{nav({ kind: "today" }, tr("Due today"))}{nav({ kind: "upcoming" }, tr("Upcoming"))}{nav({ kind: "overdue" }, tr("Overdue"))}{nav({ kind: "assigned" }, tr("Assigned"))}{nav({ kind: "group" }, tr("Group tasks"))}{nav({ kind: "completed" }, tr("Completed"))}
        <div className="section-title">{tr("Lists")}<button className="icon-btn sm" title={tr("New list")} onClick={async () => { const n = (await askPrompt(tr("List name")))?.trim(); if (n) { setExtraLists((l) => [...l, n.slice(0, 60)]); setFilter({ kind: "list", list: n.slice(0, 60) }); } }}><ListPlus size={16} strokeWidth={1.6} /></button></div>
        {lists.map((l) => nav({ kind: "list", list: l }, listName(l)))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar"><h2>{filterTitle}</h2>{filter.kind === "group" ? <span className="muted">{tr("Assigned to you in your Streams groups")}</span> : <span className="muted">{tr(shown.length === 1 ? "{n} task" : "{n} tasks", { n: shown.length })}</span>}
          {filter.kind !== "group" && <span className="seg" style={{ marginLeft: "auto" }}><button className={board ? "" : "on"} onClick={() => setBoard(false)}>{tr("List")}</button><button className={board ? "on" : ""} onClick={() => setBoard(true)}>{tr("Board")}</button></span>}
        </div>
        {filter.kind === "group" ? <MyGroupTasks openTaskId={groupOpenId} /> : <div className={open ? "split-view" : ""} style={{ flex: 1, minHeight: 0 }}>
          {board ? (
            <div className="todo-board">
              {(["open", "in_progress", "completed"] as const).map((st) => {
                const col = (filter.kind === "completed" || st !== "completed" ? shown : top.filter((t) => t.status === "completed" && (filter.kind !== "list" || t.list === filter.list))).filter((t) => t.status === st);
                return (
                  <div key={st} className="todo-col" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const id = e.dataTransfer.getData("text/task"); if (id) void patch(id, { status: st }); }}>
                    <div className="todo-col-title">{statusLabel(st)} <span className="muted">{col.length}</span></div>
                    {col.map((t) => (
                      <div key={t.id} className="card" draggable onDragStart={(e) => e.dataTransfer.setData("text/task", t.id)} {...pressable(() => setOpenId(t.id))}>
                        <div className={t.status === "completed" ? "done" : undefined}>{t.title}</div>
                        <div className="muted" style={{ fontSize: 11 }}>{listName(t.list)}{t.dueAt ? ` · ${fmtDate(t.dueAt, "dayMonth")}` : ""}{t.assignee ? ` · ${t.assignee.name}` : t.mine === false && t.owner ? ` · ${tr("from {name}", { name: t.owner.name })}` : ""}{t.repeat ? ` · ${tr("repeats")}` : ""}</div>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : (
          <div className="app-body">
            {filter.kind !== "completed" && (
              <form className="item-row" style={{ cursor: "default" }} onSubmit={async (e) => { e.preventDefault(); if (adding) return; const typed = quick; if (await add(typed)) setQuick((cur) => (cur === typed ? "" : cur)); }}>
                <Plus {...I} className="muted" />
                <input id="todo-quick" className="input" style={{ border: 0, padding: 0 }} placeholder={tr("Add a task to {list} — press Enter", { list: listName(filter.kind === "list" ? filter.list : "Personal") })} value={quick} onChange={(e) => setQuick(e.target.value)} />
              </form>
            )}
            {shown.map((t) => {
              const subs = tasks.filter((s) => s.parentId === t.id);
              const overdue = t.dueAt && t.status !== "completed" && new Date(t.dueAt) < today;
              return (
                <div key={t.id} className={`item-row${openId === t.id ? " on" : ""}`} {...pressable(() => setOpenId(t.id))}>
                  <button className="icon-btn sm" title={t.status === "completed" ? tr("Mark as open") : tr("Mark as completed")} onClick={(e) => { e.stopPropagation(); toggle(t); }}>
                    {t.status === "completed" ? <CheckCircle2 {...I} color="var(--flag-followup)" /> : t.status === "in_progress" ? <CircleDot {...I} color="var(--accent)" /> : <Circle {...I} />}
                  </button>
                  <div className="grow">
                    <div className={`ellipsis${t.status === "completed" ? " done" : ""}`}>{t.title}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {listName(t.list)}{subs.length > 0 && ` · ${tr("{done}/{total} subtasks", { done: subs.filter((s) => s.status === "completed").length, total: subs.length })}`}{t.sourceMessageId && ` · ${tr("from email")}`}
                      {t.assignee && ` · ${tr("assigned to {name}", { name: t.assignee.name })}`}{t.mine === false && t.owner && ` · ${tr("from {name}", { name: t.owner.name })}`}{t.repeat && ` · ${lowerFirst(tr(REPEAT_LABEL[t.repeat]))}`}
                    </div>
                  </div>
                  {t.reminderAt && t.status !== "completed" && new Date(t.reminderAt).getTime() > Date.now() && <span className="muted" title={tr("Reminder {date}", { date: fmtDate(t.reminderAt) })} style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 10 }}><Bell size={14} strokeWidth={1.6} />{fmtDate(t.reminderAt, "dateTimeLong")}</span>}
                  {t.priority !== "none" && <Flag size={16} strokeWidth={1.6} className={`prio-${t.priority}`} aria-label={tr(PRIO_ARIA[t.priority])} />}
                  {t.dueAt && <span className={overdue ? "error" : "muted"} style={{ fontSize: 11, display: "flex", gap: 4, alignItems: "center" }}><CalendarDays size={15} strokeWidth={1.6} />{fmtDate(t.dueAt, "dayMonth")}</span>}
                </div>
              );
            })}
            {shown.length === 0 && <div className="empty"><ListTodo size={34} strokeWidth={1.4} /><div>{tr("No tasks here.")}</div></div>}
          </div>
          )}
          {open && <TaskDetail key={open.id} task={open} subs={tasks.filter((s) => s.parentId === open.id)} lists={lists} onPatch={patch} onAddSub={(title) => add(title, open)} onToggle={toggle}
            onDelete={async () => { try { await api(`tasks/${open.id}`, { method: "DELETE" }); setOpenId(null); void load(); toast({ text: tr("Task deleted") }); return true; } catch (e) { toast({ text: tr("Couldn't delete the task: {error}", { error: errText(e) }), kind: "error" }); return false; } }} onClose={() => setOpenId(null)} />}
        </div>}
      </div>
    </div>
  );
}

function TaskDetail({ task, subs, lists, onPatch, onAddSub, onToggle, onDelete, onClose }: {
  task: Task; subs: Task[]; lists: string[]; onPatch: (id: string, b: Partial<Task>) => Promise<void>; onAddSub: (t: string) => Promise<boolean>; onToggle: (t: Task) => void; onDelete: () => Promise<boolean>; onClose: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [sub, setSub] = useState("");
  const dueValue = task.dueAt ? toInput(task.dueAt, false) : "";
  const ro = task.mine === false; // assigned to me by someone else: I can change the status only
  const [assignee, setAssignee] = useState(task.assignee?.email ?? "");
  // Title and notes are saved when the field loses focus; leaving the app (or opening another task) first saves them too.
  const pending = useRef({ title, notes });
  useEffect(() => { pending.current = { title, notes }; });
  const live = useRef({ task, onPatch });
  useEffect(() => { live.current = { task, onPatch }; });
  const unsaved = () => !ro && ((pending.current.title.trim() !== "" && pending.current.title !== live.current.task.title) || pending.current.notes !== live.current.task.notes);
  useUnsavedGuard(unsaved);
  const deleted = useRef(false);
  useEffect(() => () => {
    if (ro || deleted.current) return;
    const { title: tt, notes: nn } = pending.current;
    const { task: cur, onPatch: save } = live.current;
    const body: Partial<Task> = {};
    if (tt.trim() && tt !== cur.title) body.title = tt;
    if (nn !== cur.notes) body.notes = nn;
    if (Object.keys(body).length) void save(cur.id, body);
  }, [ro]);
  return (
    <div className="detail">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="muted">{tr("Task details")}</span>
        <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><X size={17} strokeWidth={1.6} /></button>
      </div>
      {ro && task.owner && <div className="banner" style={{ margin: 0 }}>{tr("Assigned to you by {name}. You can change its status.", { name: task.owner.name })}</div>}
      <input className="input" style={{ fontSize: 14 }} disabled={ro} value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() && title !== task.title && void onPatch(task.id, { title })} />
      <label>{tr("Status")}
        <select className="input" value={task.status} onChange={(e) => void onPatch(task.id, { status: e.target.value as Task["status"] })}>
          <option value="open">{statusLabel("open")}</option><option value="in_progress">{statusLabel("in_progress")}</option><option value="completed">{statusLabel("completed")}</option>
        </select>
      </label>
      <div className="row">
        <label style={{ flex: 1 }}>{tr("Priority")}
          <select className="input" disabled={ro} value={task.priority} onChange={(e) => void onPatch(task.id, { priority: e.target.value as Task["priority"] })}>
            {(Object.keys(PRIO_LABEL) as Task["priority"][]).map((p) => <option key={p} value={p}>{tr(PRIO_LABEL[p])}</option>)}
          </select>
        </label>
        <label style={{ flex: 1 }}>{tr("Due date")}
          <input className="input" type="date" disabled={ro} value={dueValue} onChange={(e) => void onPatch(task.id, { dueAt: e.target.value ? fromInput(`${e.target.value}T17:00`)?.toISOString() ?? null : null })} />
        </label>
      </div>
      {!ro && <ReminderField task={task} onPatch={onPatch} />}
      {!ro && !task.parentId && (
        <div className="row">
          <label style={{ flex: 1 }}>{tr("Repeat")}
            <select className="input" value={task.repeat ?? ""} onChange={(e) => void onPatch(task.id, { repeat: (e.target.value || null) as Task["repeat"] })}>
              <option value="">{tr("Doesn't repeat")}</option>{(Object.keys(REPEAT_LABEL) as (keyof typeof REPEAT_LABEL)[]).map((k) => <option key={k} value={k}>{tr(REPEAT_LABEL[k])}</option>)}
            </select>
          </label>
          <label style={{ flex: 1 }}>{tr("Assigned to")}
            <input className="input" type="email" placeholder={tr("Colleague's email")} value={assignee} onChange={(e) => setAssignee(e.target.value)}
              onBlur={() => { if (assignee.trim() !== (task.assignee?.email ?? "")) void onPatch(task.id, { assignee: assignee.trim() || null } as unknown as Partial<Task>); }} />
          </label>
        </div>
      )}
      <label>{tr("List")}<select className="input" disabled={ro} value={task.list} onChange={(e) => void onPatch(task.id, { list: e.target.value })}>{lists.map((l) => <option key={l} value={l}>{listName(l)}</option>)}</select></label>
      <label>{tr("Notes")}<textarea className="input" rows={6} disabled={ro} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== task.notes && void onPatch(task.id, { notes })} /></label>
      <AppFiles kind="tasks" id={task.id} readOnly={ro} />
      <div>
        <div className="muted" style={{ fontSize: 11.5, marginBottom: 4 }}>{tr("Subtasks")}</div>
        {subs.map((s) => (
          <div key={s.id} className="row" style={{ padding: "4px 0" }}>
            <button className="icon-btn sm" onClick={() => onToggle(s)}>{s.status === "completed" ? <CheckCircle2 size={16} strokeWidth={1.6} color="var(--flag-followup)" /> : <Circle size={16} strokeWidth={1.6} />}</button>
            <span className={s.status === "completed" ? "done" : undefined}>{s.title}</span>
          </div>
        ))}
        {!ro ? <form className="row" onSubmit={async (e) => { e.preventDefault(); const typed = sub; if (await onAddSub(typed)) setSub((cur) => (cur === typed ? "" : cur)); }}>
          <input className="input" placeholder={tr("Add a subtask")} value={sub} onChange={(e) => setSub(e.target.value)} />
        </form> : subs.length === 0 && <div className="muted" style={{ fontSize: 11.5 }}>{tr("None.")}</div>}
      </div>
      <div className="muted" style={{ fontSize: 11 }}>{tr("Created {date}", { date: fmtDate(task.createdAt) })}{task.completedAt && ` · ${tr("completed {date}", { date: fmtDate(task.completedAt) })}`}</div>
      {!ro && <button className="btn btn-danger" style={{ justifySelf: "start" }} onClick={async () => { if (await askConfirm(tr("Delete this task and its subtasks?"), { ok: "Delete", danger: true })) { deleted.current = true; if (!await onDelete()) deleted.current = false; /* not deleted: its pending edits still save */ } }}><Trash2 size={17} strokeWidth={1.6} />{tr("Delete task")}</button>}
    </div>
  );
}

function ReminderField({ task, onPatch }: { task: Task; onPatch: (id: string, b: Partial<Task>) => Promise<void> }) {
  const set = (d: Date | null) => void onPatch(task.id, { reminderAt: d ? d.toISOString() : null });
  const at = (h: number, m = 0, addDays = 0) => { const d = toWallDate(new Date()); d.setDate(d.getDate() + addDays); d.setHours(h, m, 0, 0); return fromWallDate(d); }; // in the chosen time zone
  const inHour = () => new Date(Math.ceil((Date.now() + 3600_000) / 300_000) * 300_000);
  const reminder = task.reminderAt ? new Date(task.reminderAt) : null;
  const past = reminder !== null && reminder.getTime() < Date.now();
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <span className="muted" style={{ fontSize: 10.5 }}>{tr("Reminder")}</span>
      <div className="row">
        <input className="input" type="datetime-local" value={reminder ? toInput(reminder) : ""} min={toInput(new Date())}
          onChange={(e) => { const d = fromInput(e.target.value); if (d) set(d); }} />
        {reminder && <button className="icon-btn" title={tr("Remove reminder")} onClick={() => set(null)}><BellOff size={16} strokeWidth={1.6} /></button>}
      </div>
      {!reminder && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn" onClick={() => set(inHour())}>{tr("In 1 hour")}</button>
          {toWallDate(new Date()).getHours() < 17 && <button className="btn" onClick={() => set(at(18))}>{tr("This evening")}</button>}
          <button className="btn" onClick={() => set(at(9, 0, 1))}>{tr("Tomorrow morning")}</button>
          {task.dueAt && new Date(task.dueAt).getTime() - 3600_000 > Date.now() && <button className="btn" onClick={() => set(new Date(new Date(task.dueAt!).getTime() - 3600_000))}>{tr("1 hour before due")}</button>}
        </div>
      )}
      {reminder && (
        <select className="input" value={task.reminderVia} onChange={(e) => void onPatch(task.id, { reminderVia: e.target.value as Task["reminderVia"] })}>
          <option value="both">{tr("Notify me by notification and email")}</option>
          <option value="notification">{tr("Notification only")}</option>
          <option value="email">{tr("Email only")}</option>
        </select>
      )}
      {past && <span className="muted" style={{ fontSize: 10.5 }}>{tr("This reminder time has passed.")}</span>}
    </div>
  );
}
