"use client";
import { language, t } from "../i18n";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chipText } from "./colour";
import { Archive, Clock, Flag, Mail, MailOpen, Paperclip, Trash2 } from "lucide-react";
import { EmptyState, LoadingList } from "./ui";
import { displayFrom, formatSize, type ListItem, type Preferences, type Tag } from "./types";
import { highlight, type Matchers } from "./highlight";
import { dayDiff, dayKey, fmt as fmtDate, regionNow, zone } from "../time";
import { onServerClock, serverNow } from "./server-clock";

const ROW_H = { classic: 74, compact: 58, super_compact: 40 } as const;
const GROUP_H = 34;
const OVERSCAN_PX = 600;

export interface ListProps {
  grouped?: boolean;
  items: ListItem[];
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
  selected: Set<string>;
  openId: string | null;
  tags: Tag[];
  prefs: Preferences;
  emptyText: string;
  /** Which picture the empty list shows (search results or a folder). */
  emptyKind?: "search" | "inbox";
  /** Changes when another folder or search is shown: the list scrolls back to the top. */
  resetKey?: string;
  onSelect: (ids: Set<string>, anchorId: string) => void;
  onOpen: (item: ListItem) => void;
  onContextMenu: (e: React.MouseEvent, item: ListItem) => void;
  onToggleFlag: (item: ListItem, e: React.MouseEvent) => void;
  onQuickAction: (item: ListItem, op: "trash" | "archive" | "delete_forever") => void;
  /** Showing Trash or Spam: the row's Delete button deletes permanently. */
  inTrash?: boolean;
  /** Read-only mailbox: no Archive / Delete buttons on the rows. */
  readOnly?: boolean;
  /** No Archive (a folder shared with me) or no Delete (not allowed there) button on the rows. */
  noArchive?: boolean;
  noDelete?: boolean;
  /** Search matches to mark in sender, subject and snippet. */
  highlight?: Matchers | null;
}

/** Date buckets shown as section headers: Today, Yesterday, Last 7 days, This month, then month names. */
function bucketOf(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = dayDiff(now, d); // calendar days in the chosen time zone
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Last 7 days";
  if (dayKey(d).slice(0, 7) === dayKey(now).slice(0, 7)) return "Earlier this month";
  return fmtDate(d, "monthYear");
}

function rowDate(iso: string, bucket: string, _time24h: boolean): string {
  if (bucket === "Today") return fmtDate(iso, "time");
  return `${fmtDate(iso, "weekdayShort")}, ${fmtDate(iso, "dayMonth")} ${fmtDate(iso, "time")}`;
}

/** Outbox rows: still there this long after the send time means something is holding it up. */
const OVERDUE_MS = 2 * 60_000;
/** By the server's clock (server-clock.ts): this device's may be off. */
const sendOverdue = (iso: string) => Date.parse(iso) < serverNow() - OVERDUE_MS;
function sendsLabel(iso: string): string {
  if (sendOverdue(iso)) return t("Sending overdue");
  // Separate texts for a time today and a day and time, so each language can word them ("um 14:30", "am Mo., 23. Dez. um 14:30").
  if (dayKey(new Date(iso)) === dayKey(new Date(serverNow()))) return t("Sends at {time}", { time: fmtDate(iso, "time") });
  return t("Sends {date} at {time}", { date: `${fmtDate(iso, "weekdayShort")}, ${fmtDate(iso, "dayMonth")}`, time: fmtDate(iso, "time") });
}

type Entry = { kind: "group"; label: string; top: number; h: number } | { kind: "item"; item: ListItem; bucket: string; top: number; h: number };

/** Windowed list: only rows near the viewport render, so large folders stay fast. */
function MessageListView(p: ListProps) {
  const ref = useRef<HTMLDivElement>(null);
  // The list element comes and goes (skeleton, empty state): a callback ref attaches the size observer whenever it appears.
  const [listEl, setListEl] = useState<HTMLDivElement | null>(null);
  const setRef = useCallback((el: HTMLDivElement | null) => { ref.current = el; setListEl(el); }, []);
  const [scroll, setScroll] = useState({ top: 0, height: 800 });
  const anchor = useRef<string | null>(null);
  /** Keyboard cursor (the list is one tab stop; arrow keys move this, Enter opens, Space selects). */
  const [cursor, setCursor] = useState<string | null>(null);
  const cursorId = cursor && p.items.some((i) => i.id === cursor) ? cursor : p.openId ?? p.items[0]?.id ?? null;
  const rowH = ROW_H[p.prefs.appearance.density];
  const grouped = p.grouped !== false; // date-bucket headers (Today / Yesterday / Last 7 days …); off when sorted by size
  // Today's date (in the chosen time zone): the buckets are worked out again when it changes, so a list left open
  // past midnight doesn't keep yesterday's mail under "Today". Checked every minute (cheap; no re-render unless the
  // day changed), which also follows a change of time zone or the device waking from sleep.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow((cur) => (dayKey(new Date(cur)) === dayKey(new Date()) ? cur : Date.now())), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // The zone and date format the buckets are worked out in (Settings → Language & region): a change regroups the
  // list straight away rather than at the next day change.
  const regionKey = `${zone()}|${regionNow().locale ?? ""}|${language()}`;
  const { entries, total } = useMemo(() => {
    void regionKey; // recomputed when it changes (bucketOf reads the zone and language itself)
    const out: Entry[] = [];
    let y = 0;
    let last = "";
    for (const item of p.items) {
      const b = bucketOf(item.receivedAt, new Date(now));
      if (grouped && b !== last) {
        out.push({ kind: "group", label: b, top: y, h: GROUP_H });
        y += GROUP_H;
        last = b;
      }
      out.push({ kind: "item", item, bucket: b, top: y, h: rowH });
      y += rowH;
    }
    return { entries: out, total: y };
  }, [p.items, rowH, grouped, now, regionKey]);

  useEffect(() => {
    const el = listEl;
    if (!el) return;
    const ro = new ResizeObserver(() => setScroll({ top: el.scrollTop, height: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [listEl]);
  useEffect(() => {
    const el = ref.current;
    if (el) { el.scrollTop = 0; setScroll((s) => ({ ...s, top: 0 })); }
    anchor.current = null; // a Shift+click range starts again in the new folder or search
  }, [p.resetKey]);
  // Outbox rows ("Sends at …" / "Sending overdue") are judged by the server's clock: drawn again when its offset is
  // learnt or changes, and every 30 seconds while any row has a send time (a row turns overdue as time passes).
  const [, setClockTick] = useState(0);
  const hasSendTimes = p.items.some((i) => i.scheduledSendAt);
  useEffect(() => {
    const redraw = () => setClockTick((n) => n + 1);
    const off = onServerClock(redraw);
    const timer = hasSendTimes ? window.setInterval(redraw, 30_000) : undefined;
    return () => { off(); if (timer !== undefined) window.clearInterval(timer); };
  }, [hasSendTimes]);
  /** Where a Shift range starts: the anchor row, if it is still listed (it may have been moved or deleted). */
  const anchorAt = () => (anchor.current ? p.items.findIndex((x) => x.id === anchor.current) : -1);

  const reveal = (id: string | null) => {
    // Keep the opened (or keyboard-focused) row visible.
    const el = ref.current;
    const e = entries.find((x) => x.kind === "item" && x.item.id === id);
    if (!el || !e) return;
    if (e.top < el.scrollTop) el.scrollTop = e.top;
    else if (e.top + e.h > el.scrollTop + el.clientHeight) el.scrollTop = e.top + e.h - el.clientHeight;
  };
  useEffect(() => { reveal(p.openId); }, [p.openId, entries]); // eslint-disable-line react-hooks/exhaustive-deps

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
    const i = p.items.findIndex((x) => x.id === cursorId);
    let next = -1;
    if (e.key === "ArrowDown") next = Math.min(i + 1, p.items.length - 1);
    else if (e.key === "ArrowUp") next = Math.max(i - 1, 0);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = p.items.length - 1;
    else if (e.key === "PageDown") next = Math.min(i + Math.max(1, Math.floor((ref.current?.clientHeight ?? 400) / rowH) - 1), p.items.length - 1);
    else if (e.key === "PageUp") next = Math.max(i - Math.max(1, Math.floor((ref.current?.clientHeight ?? 400) / rowH) - 1), 0);
    else if (e.key === "Enter" && i >= 0) {
      e.preventDefault(); e.stopPropagation();
      const item = p.items[i]!;
      anchor.current = item.id;
      p.onSelect(new Set([item.id]), item.id);
      p.onOpen(item);
      return;
    } else if (e.key === " " && i >= 0) { e.preventDefault(); e.stopPropagation(); toggle(p.items[i]!); return; }
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation(); // the arrows move the cursor here rather than opening the next message
    const id = p.items[next]!.id;
    setCursor(id);
    reveal(id);
    const a = e.shiftKey ? anchorAt() : -1;
    if (a >= 0) {
      const [lo, hi] = a < next ? [a, next] : [next, a];
      p.onSelect(new Set(p.items.slice(lo, hi + 1).map((x) => x.id)), anchor.current!);
    } else if (e.shiftKey) { anchor.current = p.items[i]?.id ?? id; const b = Math.max(0, i); const [lo, hi] = b < next ? [b, next] : [next, b]; p.onSelect(new Set(p.items.slice(lo, hi + 1).map((x) => x.id)), anchor.current); }
    if (next >= p.items.length - 5 && p.hasMore && !p.loading) p.loadMore();
  }

  const onScroll = () => {
    const el = ref.current!;
    setScroll({ top: el.scrollTop, height: el.clientHeight });
    if (p.hasMore && !p.loading && el.scrollTop + el.clientHeight > el.scrollHeight - rowH * 10) p.loadMore();
  };

  const visible = entries.filter((e) => e.top + e.h >= scroll.top - OVERSCAN_PX && e.top <= scroll.top + scroll.height + OVERSCAN_PX);
  // The keyboard row is only named as active while it is rendered (the list is windowed): an id that isn't in the
  // page would point assistive technology at nothing.
  const activeRendered = cursorId !== null && visible.some((e) => e.kind === "item" && e.item.id === cursorId);
  const tagById = new Map(p.tags.map((t) => [t.id, t]));

  function click(e: React.MouseEvent, item: ListItem) {
    const a = e.shiftKey ? anchorAt() : -1;
    if (a >= 0) {
      const b = p.items.findIndex((i) => i.id === item.id);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      p.onSelect(new Set(p.items.slice(lo, hi + 1).map((i) => i.id)), anchor.current!);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      toggle(item);
      return;
    }
    anchor.current = item.id;
    p.onSelect(new Set([item.id]), item.id);
    p.onOpen(item);
  }

  function toggle(item: ListItem) {
    const next = new Set(p.selected);
    if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
    anchor.current = item.id;
    p.onSelect(next, item.id);
  }

  function dragStart(e: React.DragEvent, item: ListItem) {
    const ids = p.selected.has(item.id) ? [...p.selected] : [item.id];
    e.dataTransfer.setData("application/x-relaymail-ids", JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";
  }

  if (p.loading && p.items.length === 0) return <div className="list"><LoadingList rowHeight={rowH} rows={Math.min(10, Math.max(4, Math.round(scroll.height / rowH)))} /></div>;
  if (!p.loading && p.items.length === 0) return <div className="list"><EmptyState kind={p.emptyKind ?? "inbox"} text={p.emptyText} /></div>;

  return (
    <div className={`list density-${p.prefs.appearance.density}`} ref={setRef} onScroll={onScroll} role="listbox" aria-multiselectable="true" aria-label={t("Messages")}
      tabIndex={0} aria-activedescendant={activeRendered ? `mrow-${cursorId}` : undefined} onKeyDown={onKeyDown}>
      <div style={{ height: total, position: "relative" }}>
        {visible.map((e) => {
          if (e.kind === "group") return <div key={`g-${e.label}-${e.top}`} className="group-head" role="presentation" style={{ top: e.top }}>{t(e.label)}</div>;
          const { item } = e;
          const sel = p.selected.has(item.id);
          const isOpen = p.openId === item.id;
          return (
            <div
              key={item.id}
              id={`mrow-${item.id}`}
              role="option"
              aria-selected={sel}
              aria-label={`${item.isRead ? "" : `${t("Unread")}. `}${displayFrom(item)}: ${item.subject || t("(no subject)")}`}
              className={`mrow${item.isRead ? "" : " unread"}${sel ? " selected" : ""}${isOpen ? " open" : ""}${cursorId === item.id ? " kbd" : ""}`}
              style={{ top: e.top, height: e.h }}
              onClick={(ev) => { setCursor(item.id); click(ev, item); }}
              onContextMenu={(ev) => { if (!p.selected.has(item.id)) p.onSelect(new Set([item.id]), item.id); p.onContextMenu(ev, item); }}
              draggable
              onDragStart={(ev) => dragStart(ev, item)}
            >
              <input className="check c-check" type="checkbox" tabIndex={-1} checked={sel} onClick={(ev) => { ev.stopPropagation(); toggle(item); }} onChange={() => {}} aria-label={t("Select message")} />
              <span className="c-env" title={t(item.isRead ? "Read" : "Unread")}>{item.isRead ? <MailOpen size={17} strokeWidth={1.6} /> : <Mail size={17} strokeWidth={1.6} />}</span>
              <div className="c-from">
                <span className="name" dir="auto">{highlight(displayFrom(item), p.highlight?.from)}</span>
                {item.threadCount > 1 && <span className="count-badge">{item.threadCount}</span>}
                {item.hasAttachments && <Paperclip size={15} strokeWidth={1.6} className="muted" aria-label={t("Has attachments")} />}
                {item.snoozedUntil && <span title={t("Snoozed until {date}", { date: fmtDate(item.snoozedUntil) })}><Clock size={15} strokeWidth={1.6} className="muted" /></span>}
              </div>
              {/* Mouse shortcuts: the same actions are on the keyboard (shortcuts, context menu), so screen readers skip them inside the option. */}
              {!p.readOnly && !(p.noDelete && (p.noArchive || p.inTrash)) && <div className="c-hover" aria-hidden="true" onClick={(ev) => ev.stopPropagation()}>
                {!p.inTrash && !p.noArchive && <button className="icon-btn sm" tabIndex={-1} title={t("Archive")} onClick={() => p.onQuickAction(item, "archive")}><Archive size={16} strokeWidth={1.6} /></button>}
                {!p.noDelete && <button className="icon-btn sm" tabIndex={-1} title={t(p.inTrash ? "Delete permanently" : "Delete")} onClick={() => p.onQuickAction(item, p.inTrash ? "delete_forever" : "trash")}><Trash2 size={16} strokeWidth={1.6} /></button>}
              </div>}
              {item.flag !== "none" && <span className="sr-only">{t("Flagged")}. </span>}
              <button tabIndex={-1} aria-hidden="true" disabled={p.readOnly} className={`flagbtn c-flag flag-${item.flag}`} title={item.flag === "none" ? t("Flag") : t("Flag: {flag}", { flag: t(({ important: "Important", info: "Info", followup: "Follow-up" } as Record<string, string>)[item.flag] ?? item.flag) })} onClick={(ev) => { ev.stopPropagation(); p.onToggleFlag(item, ev); }}>
                <Flag size={16} strokeWidth={1.6} fill={item.flag === "none" ? "none" : "currentColor"} />
              </button>
              <div className="c-subj">
                {item.priority === "high" && <span title={t("High priority")} className="error">! </span>}
                {item.tagIds.map((t) => tagById.get(t)).filter(Boolean).map((t) => <span key={t!.id} className="chip" style={{ background: t!.color, color: chipText(t!.color) }}>{t!.name}</span>)}
                <span dir="auto">{item.subject ? highlight(item.subject, p.highlight?.subject) : t("(no subject)")}</span>
                {p.prefs.appearance.showSnippet && item.snippet && <span className="snip"> — <span dir="auto">{highlight(item.snippet, p.highlight?.body)}</span></span>}
              </div>
              <span className="c-size">{formatSize(item.sizeBytes)}</span>
              {item.scheduledSendAt
                ? <span className={`c-date${sendOverdue(item.scheduledSendAt) ? " error" : ""}`} title={t("Scheduled to send {time}", { time: fmtDate(item.scheduledSendAt) })}>{sendsLabel(item.scheduledSendAt)}</span>
                : <span className="c-date" title={fmtDate(item.receivedAt)}>{rowDate(item.receivedAt, e.bucket, p.prefs.reading.time24h)}</span>}
            </div>
          );
        })}
      </div>
      {p.loading && <LoadingList rowHeight={rowH} rows={2} />}
    </div>
  );
}

/** Memoized: typing in the search box and other shell changes don't redraw the list (MailApp passes stable handlers). */
export const MessageList = memo(MessageListView);
