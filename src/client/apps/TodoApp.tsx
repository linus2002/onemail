"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Bell, BellOff, CalendarDays, CheckCircle2, Circle, CircleDot, Flag, ListPlus, ListTodo, Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { AppFiles } from "./AppFiles";
import { useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, fromWallDate, toInput, toWallDate } from "../time";
import { askConfirm, askPrompt, errText } from "./dialogs";
import { useEmptyNames } from "./emptyNames";

interface Task {
  id: string; parentId: string | null; list: string; title: string; notes: string; priority: "high" | "medium" | "low" | "none";
  status: "open" | "in_progress" | "completed"; dueAt: string | null; completedAt: string | null; reminderAt: string | null; reminderVia: "both" | "notification" | "email"; sourceMessageId: string | null; createdAt: string;
  repeat?: "daily" | "weekdays" | "weekly" | "monthly" | "yearly" | null;
  /** Mine = I created it; otherwise it was assigned to me (I can change its status only). */
  mine?: boolean; owner?: { name: string; email: string } | null; assignee?: { name: string; email: string } | null;
}
type Filter = { kind: "all" | "today" | "upcoming" | "overdue" | "completed" | "assigned" } | { kind: "list"; list: string };
const REPEAT_LABEL = { daily: "Every day", weekdays: "Every weekday", weekly: "Every week", monthly: "Every month", yearly: "Every year" } as const;
const PRIO_LABEL = { high: "High", medium: "Medium", low: "Low", none: "None" } as const;
const I = { size: 19, strokeWidth: 1.6 } as const;

export function TodoApp() {
  const toast = useToast();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [openId, setOpenId] = useState<string | null>(null);
  const [quick, setQuick] = useState("");
  const [extraLists, setExtraLists] = useEmptyNames("todo-lists");
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => api<Task[]>("tasks").then(setTasks, (e: Error) => toast({ text: e.message, kind: "error" })), [toast]);
  useEffect(() => { void load(); }, [load]);
  // A remembered empty list that now has tasks on the server doesn't need remembering any more.
  useEffect(() => { if (tasks.length) setExtraLists((x) => x.filter((l) => !tasks.some((t) => t.list === l))); }, [tasks, setExtraLists]);

  const lists = useMemo(() => [...new Set(["Personal", ...tasks.map((t) => t.list), ...extraLists])].sort(), [tasks, extraLists]);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today.getTime() + 86400_000);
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
    }
  });
  const [board, setBoard] = useState(false);
  const count = (f: Filter) => top.filter((t) => t.status !== "completed" && (f.kind === "list" ? t.list === f.list : f.kind === "all" ? true : f.kind === "today" ? t.dueAt && new Date(t.dueAt) < tomorrow : f.kind === "overdue" ? t.dueAt && new Date(t.dueAt) < today : f.kind === "upcoming" ? t.dueAt && new Date(t.dueAt) >= tomorrow : false)).length;

  const patch = async (id: string, body: Partial<Task>) => {
    setTasks((cur) => cur.map((t) => (t.id === id ? { ...t, ...body } : t)));
    try { await api(`tasks/${id}`, { method: "PATCH", body }); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
    void load();
  };
  const add = async (title: string, parentId: string | null = null) => {
    if (!title.trim() || adding) return;
    const list = filter.kind === "list" ? filter.list : "Personal";
    const dueAt = filter.kind === "today" ? new Date(today.getTime() + 17 * 3600_000).toISOString() : null;
    setAdding(true);
    try { await api("tasks", { body: { title, parentId, list, dueAt } }); await load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setAdding(false); }
  };
  const toggle = (t: Task) => void patch(t.id, { status: t.status === "completed" ? "open" : "completed" });
  const open = tasks.find((t) => t.id === openId) ?? null;
  const filterTitle = filter.kind === "list" ? filter.list : { all: "All tasks", today: "Due today", upcoming: "Upcoming", overdue: "Overdue", completed: "Completed", assigned: "Assigned" }[filter.kind];
  const nav = (f: Filter, label: string) => (
    <button key={label} className={`navitem${JSON.stringify(f) === JSON.stringify(filter) ? " active" : ""}`} onClick={() => { setFilter(f); setOpenId(null); }}>
      <span>{label}</span>{f.kind !== "completed" && count(f) > 0 && <span className="count">{count(f)}</span>}
    </button>
  );

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => document.getElementById("todo-quick")?.focus()}><Plus {...I} />New Task</button>
        <div className="section-title">My tasks</div>
        {nav({ kind: "all" }, "All tasks")}{nav({ kind: "today" }, "Due today")}{nav({ kind: "upcoming" }, "Upcoming")}{nav({ kind: "overdue" }, "Overdue")}{nav({ kind: "assigned" }, "Assigned")}{nav({ kind: "completed" }, "Completed")}
        <div className="section-title">Lists<button className="icon-btn sm" title="New list" onClick={async () => { const n = (await askPrompt("List name"))?.trim(); if (n) { setExtraLists((l) => [...l, n.slice(0, 60)]); setFilter({ kind: "list", list: n.slice(0, 60) }); } }}><ListPlus size={16} strokeWidth={1.6} /></button></div>
        {lists.map((l) => nav({ kind: "list", list: l }, l))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar"><h2>{filterTitle}</h2><span className="muted">{shown.length} {shown.length === 1 ? "task" : "tasks"}</span>
          <span className="seg" style={{ marginLeft: "auto" }}><button className={board ? "" : "on"} onClick={() => setBoard(false)}>List</button><button className={board ? "on" : ""} onClick={() => setBoard(true)}>Board</button></span>
        </div>
        <div className={open ? "split-view" : ""} style={{ flex: 1, minHeight: 0 }}>
          {board ? (
            <div className="todo-board">
              {(["open", "in_progress", "completed"] as const).map((st) => {
                const col = (filter.kind === "completed" || st !== "completed" ? shown : top.filter((t) => t.status === "completed" && (filter.kind !== "list" || t.list === filter.list))).filter((t) => t.status === st);
                return (
                  <div key={st} className="todo-col" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { const id = e.dataTransfer.getData("text/task"); if (id) void patch(id, { status: st }); }}>
                    <div className="todo-col-title">{st === "open" ? "Open" : st === "in_progress" ? "In progress" : "Completed"} <span className="muted">{col.length}</span></div>
                    {col.map((t) => (
                      <div key={t.id} className="card" draggable onDragStart={(e) => e.dataTransfer.setData("text/task", t.id)} onClick={() => setOpenId(t.id)}>
                        <div className={t.status === "completed" ? "done" : undefined}>{t.title}</div>
                        <div className="muted" style={{ fontSize: 11 }}>{t.list}{t.dueAt ? ` · ${fmtDate(t.dueAt, "dayMonth")}` : ""}{t.assignee ? ` · ${t.assignee.name}` : t.mine === false && t.owner ? ` · from ${t.owner.name}` : ""}{t.repeat ? " · repeats" : ""}</div>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : (
          <div className="app-body">
            {filter.kind !== "completed" && (
              <form className="item-row" style={{ cursor: "default" }} onSubmit={(e) => { e.preventDefault(); if (adding) return; void add(quick); setQuick(""); }}>
                <Plus {...I} className="muted" />
                <input id="todo-quick" className="input" style={{ border: 0, padding: 0 }} placeholder={`Add a task to ${filter.kind === "list" ? filter.list : "Personal"} — press Enter`} value={quick} onChange={(e) => setQuick(e.target.value)} />
              </form>
            )}
            {shown.map((t) => {
              const subs = tasks.filter((s) => s.parentId === t.id);
              const overdue = t.dueAt && t.status !== "completed" && new Date(t.dueAt) < today;
              return (
                <div key={t.id} className={`item-row${openId === t.id ? " on" : ""}`} {...pressable(() => setOpenId(t.id))}>
                  <button className="icon-btn sm" title={t.status === "completed" ? "Mark as open" : "Mark as completed"} onClick={(e) => { e.stopPropagation(); toggle(t); }}>
                    {t.status === "completed" ? <CheckCircle2 {...I} color="var(--flag-followup)" /> : t.status === "in_progress" ? <CircleDot {...I} color="var(--accent)" /> : <Circle {...I} />}
                  </button>
                  <div className="grow">
                    <div className={`ellipsis${t.status === "completed" ? " done" : ""}`}>{t.title}</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {t.list}{subs.length > 0 && ` · ${subs.filter((s) => s.status === "completed").length}/${subs.length} subtasks`}{t.sourceMessageId && " · from email"}
                      {t.assignee && ` · assigned to ${t.assignee.name}`}{t.mine === false && t.owner && ` · from ${t.owner.name}`}{t.repeat && ` · ${REPEAT_LABEL[t.repeat].toLowerCase()}`}
                    </div>
                  </div>
                  {t.reminderAt && t.status !== "completed" && new Date(t.reminderAt).getTime() > Date.now() && <span className="muted" title={`Reminder ${fmtDate(t.reminderAt)}`} style={{ display: "flex", gap: 4, alignItems: "center", fontSize: 10 }}><Bell size={14} strokeWidth={1.6} />{fmtDate(t.reminderAt, "dateTimeLong")}</span>}
                  {t.priority !== "none" && <Flag size={16} strokeWidth={1.6} className={`prio-${t.priority}`} aria-label={`${t.priority} priority`} />}
                  {t.dueAt && <span className={overdue ? "error" : "muted"} style={{ fontSize: 11, display: "flex", gap: 4, alignItems: "center" }}><CalendarDays size={15} strokeWidth={1.6} />{fmtDate(t.dueAt, "dayMonth")}</span>}
                </div>
              );
            })}
            {shown.length === 0 && <div className="empty"><ListTodo size={34} strokeWidth={1.4} /><div>No tasks here.</div></div>}
          </div>
          )}
          {open && <TaskDetail key={open.id} task={open} subs={tasks.filter((s) => s.parentId === open.id)} lists={lists} onPatch={patch} onAddSub={(title) => add(title, open.id)} onToggle={toggle}
            onDelete={async () => { try { await api(`tasks/${open.id}`, { method: "DELETE" }); setOpenId(null); await load(); toast({ text: "Task deleted" }); } catch (e) { toast({ text: `Couldn't delete the task: ${errText(e)}`, kind: "error" }); } }} onClose={() => setOpenId(null)} />}
        </div>
      </div>
    </div>
  );
}

function TaskDetail({ task, subs, lists, onPatch, onAddSub, onToggle, onDelete, onClose }: {
  task: Task; subs: Task[]; lists: string[]; onPatch: (id: string, b: Partial<Task>) => Promise<void>; onAddSub: (t: string) => Promise<void>; onToggle: (t: Task) => void; onDelete: () => void; onClose: () => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [sub, setSub] = useState("");
  const dueValue = task.dueAt ? toInput(task.dueAt, false) : "";
  const ro = task.mine === false; // assigned to me by someone else: I can change the status only
  const [assignee, setAssignee] = useState(task.assignee?.email ?? "");
  return (
    <div className="detail">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="muted">Task details</span>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><X size={17} strokeWidth={1.6} /></button>
      </div>
      {ro && task.owner && <div className="banner" style={{ margin: 0 }}>Assigned to you by {task.owner.name}. You can change its status.</div>}
      <input className="input" style={{ fontSize: 14 }} disabled={ro} value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() && title !== task.title && void onPatch(task.id, { title })} />
      <label>Status
        <select className="input" value={task.status} onChange={(e) => void onPatch(task.id, { status: e.target.value as Task["status"] })}>
          <option value="open">Open</option><option value="in_progress">In progress</option><option value="completed">Completed</option>
        </select>
      </label>
      <div className="row">
        <label style={{ flex: 1 }}>Priority
          <select className="input" value={task.priority} onChange={(e) => void onPatch(task.id, { priority: e.target.value as Task["priority"] })}>
            {(Object.keys(PRIO_LABEL) as Task["priority"][]).map((p) => <option key={p} value={p}>{PRIO_LABEL[p]}</option>)}
          </select>
        </label>
        <label style={{ flex: 1 }}>Due date
          <input className="input" type="date" value={dueValue} onChange={(e) => void onPatch(task.id, { dueAt: e.target.value ? fromInput(`${e.target.value}T17:00`)?.toISOString() ?? null : null })} />
        </label>
      </div>
      {!ro && <ReminderField task={task} onPatch={onPatch} />}
      {!ro && !task.parentId && (
        <div className="row">
          <label style={{ flex: 1 }}>Repeat
            <select className="input" value={task.repeat ?? ""} onChange={(e) => void onPatch(task.id, { repeat: (e.target.value || null) as Task["repeat"] })}>
              <option value="">Doesn&apos;t repeat</option>{(Object.keys(REPEAT_LABEL) as (keyof typeof REPEAT_LABEL)[]).map((k) => <option key={k} value={k}>{REPEAT_LABEL[k]}</option>)}
            </select>
          </label>
          <label style={{ flex: 1 }}>Assigned to
            <input className="input" type="email" placeholder="Colleague's email" value={assignee} onChange={(e) => setAssignee(e.target.value)}
              onBlur={() => { if (assignee.trim() !== (task.assignee?.email ?? "")) void onPatch(task.id, { assignee: assignee.trim() || null } as unknown as Partial<Task>); }} />
          </label>
        </div>
      )}
      <label>List<select className="input" disabled={ro} value={task.list} onChange={(e) => void onPatch(task.id, { list: e.target.value })}>{lists.map((l) => <option key={l}>{l}</option>)}</select></label>
      <label>Notes<textarea className="input" rows={6} disabled={ro} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => notes !== task.notes && void onPatch(task.id, { notes })} /></label>
      <AppFiles kind="tasks" id={task.id} />
      <div>
        <div className="muted" style={{ fontSize: 11.5, marginBottom: 4 }}>Subtasks</div>
        {subs.map((s) => (
          <div key={s.id} className="row" style={{ padding: "4px 0" }}>
            <button className="icon-btn sm" onClick={() => onToggle(s)}>{s.status === "completed" ? <CheckCircle2 size={16} strokeWidth={1.6} color="var(--flag-followup)" /> : <Circle size={16} strokeWidth={1.6} />}</button>
            <span className={s.status === "completed" ? "done" : undefined}>{s.title}</span>
          </div>
        ))}
        {!ro ? <form className="row" onSubmit={(e) => { e.preventDefault(); void onAddSub(sub); setSub(""); }}>
          <input className="input" placeholder="Add a subtask" value={sub} onChange={(e) => setSub(e.target.value)} />
        </form> : subs.length === 0 && <div className="muted" style={{ fontSize: 11.5 }}>None.</div>}
      </div>
      <div className="muted" style={{ fontSize: 11 }}>Created {fmtDate(task.createdAt)}{task.completedAt && ` · completed ${fmtDate(task.completedAt)}`}</div>
      {!ro && <button className="btn btn-danger" style={{ justifySelf: "start" }} onClick={async () => { if (await askConfirm("Delete this task and its subtasks?")) onDelete(); }}><Trash2 size={17} strokeWidth={1.6} />Delete task</button>}
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const toLocalInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

function ReminderField({ task, onPatch }: { task: Task; onPatch: (id: string, b: Partial<Task>) => Promise<void> }) {
  const set = (d: Date | null) => void onPatch(task.id, { reminderAt: d ? d.toISOString() : null });
  const at = (h: number, m = 0, addDays = 0) => { const d = toWallDate(new Date()); d.setDate(d.getDate() + addDays); d.setHours(h, m, 0, 0); return fromWallDate(d); }; // in the chosen time zone
  const inHour = () => new Date(Math.ceil((Date.now() + 3600_000) / 300_000) * 300_000);
  const reminder = task.reminderAt ? new Date(task.reminderAt) : null;
  const past = reminder !== null && reminder.getTime() < Date.now();
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <span className="muted" style={{ fontSize: 10.5 }}>Reminder</span>
      <div className="row">
        <input className="input" type="datetime-local" value={reminder ? toInput(reminder) : ""} min={toInput(new Date())}
          onChange={(e) => { const d = fromInput(e.target.value); if (d) set(d); }} />
        {reminder && <button className="icon-btn" title="Remove reminder" onClick={() => set(null)}><BellOff size={16} strokeWidth={1.6} /></button>}
      </div>
      {!reminder && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn" onClick={() => set(inHour())}>In 1 hour</button>
          {toWallDate(new Date()).getHours() < 17 && <button className="btn" onClick={() => set(at(18))}>This evening</button>}
          <button className="btn" onClick={() => set(at(9, 0, 1))}>Tomorrow morning</button>
          {task.dueAt && new Date(task.dueAt).getTime() - 3600_000 > Date.now() && <button className="btn" onClick={() => set(new Date(new Date(task.dueAt!).getTime() - 3600_000))}>1 hour before due</button>}
        </div>
      )}
      {reminder && (
        <select className="input" value={task.reminderVia} onChange={(e) => void onPatch(task.id, { reminderVia: e.target.value as Task["reminderVia"] })}>
          <option value="both">Notify me by notification and email</option>
          <option value="notification">Notification only</option>
          <option value="email">Email only</option>
        </select>
      )}
      {past && <span className="muted" style={{ fontSize: 10.5 }}>This reminder time has passed.</span>}
    </div>
  );
}
