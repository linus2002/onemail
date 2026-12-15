"use client";
/**
 * Folder sharing.
 *  - ShareFolderDialog: the mailbox owner shares one folder with colleagues (read / read and organize / and delete).
 *  - SharedFolderView: a folder someone shared with you. Everything goes through /api/shared-folders/:shareId,
 *    which only reaches that one folder; actions are offered according to the permission.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CornerUpRight, Flag, Mail, MailOpen, RefreshCw, Trash2, X } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, EmptyState, type MenuItem, LoadingMail } from "./ui";
import { MessageList } from "./MessageList";
import { MessageBody } from "./Reader";
import { displayFrom, type Folder, type ListItem, type MessageDetail, type Preferences } from "./types";
import { fmt as fmtDate } from "../time";
import { askConfirm } from "../apps/dialogs";
import { t as tr } from "../i18n";

export type FolderSharePermission = "read" | "write" | "delete";
export interface SharedFolder { id: string; permission: FolderSharePermission; folderName: string; ownerName: string; ownerAddress: string; unread: number }
type ShareRow = { id: string; userId: string; permission: FolderSharePermission; name: string; email: string };

export const PERMISSION_LABEL: Record<FolderSharePermission, string> = {
  read: "Can read",
  write: "Can read and organize",
  delete: "Can read, organize and delete",
};
const PERMISSION_HELP: Record<FolderSharePermission, string> = {
  read: "Open messages and download attachments.",
  write: "Also mark read or unread and flag.",
  delete: "Also move messages to your Trash.",
};
const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

export function ShareFolderDialog({ mailboxId, folder, onClose, onChanged }: { mailboxId: string; folder: Folder; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<ShareRow[] | null>(null);
  const [email, setEmail] = useState("");
  const [permission, setPermission] = useState<FolderSharePermission>("read");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<ShareRow[]>(`mailboxes/${mailboxId}/folders/${folder.id}/shares`).then(setRows, (e) => { toast({ text: errText(e), kind: "error" }); setRows([]); }), [mailboxId, folder.id, toast]);
  useEffect(() => { void load(); }, [load]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/folders/${folder.id}/shares`, { body: { email: email.trim(), permission } });
      setEmail("");
      toast({ text: tr("Shared; they've been notified") });
      await load(); onChanged();
    } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
  };
  const change = async (r: ShareRow, p: FolderSharePermission) => {
    try { await api(`mailboxes/${mailboxId}/folder-shares/${r.id}`, { method: "PATCH", body: { permission: p } }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
  };
  const remove = async (r: ShareRow) => {
    try { await api(`mailboxes/${mailboxId}/folder-shares/${r.id}`, { method: "DELETE" }); await load(); onChanged(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
  };

  return (
    <Modal title={tr("Share “{name}”", { name: folder.name })} onClose={onClose}>
      <div style={{ display: "grid", gap: 12, minWidth: "min(480px, 80vw)" }}>
        <p className="muted" style={{ margin: 0 }}>{tr("People in your organization see this folder under “Shared with me”. Subfolders, tags and the rest of your mailbox stay private.")}</p>
        <form onSubmit={add} style={{ display: "grid", gap: 8 }}>
          <label className="muted">{tr("Colleague’s email address")}
            <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@yourcompany.com" autoFocus />
          </label>
          <label className="muted">{tr("Permission")}
            <select className="input" value={permission} onChange={(e) => setPermission(e.target.value as FolderSharePermission)}>
              {(Object.keys(PERMISSION_LABEL) as FolderSharePermission[]).map((p) => <option key={p} value={p}>{tr(PERMISSION_LABEL[p])}</option>)}
            </select>
          </label>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr(PERMISSION_HELP[permission])}</div>
          <div><button className="btn btn-primary" disabled={busy || !email.trim()}>{tr("Share")}</button></div>
        </form>
        <div>
          <div style={{ fontWeight: 500, marginBottom: 6 }}>{tr("Shared with")}</div>
          {rows === null ? <LoadingMail compact /> : rows.length === 0 ? <div className="muted">{tr("Nobody yet.")}</div> : (
            <div style={{ display: "grid", gap: 6 }}>
              {rows.map((r) => (
                <div key={r.id} className="row" style={{ justifyContent: "space-between" }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.name}</div>
                    <div className="muted" style={{ fontSize: 11.5 }}>{r.email}</div>
                  </div>
                  <div className="row">
                    <select className="input" style={{ width: "auto" }} value={r.permission} aria-label={tr("Permission for {name}", { name: r.name })} onChange={(e) => void change(r, e.target.value as FolderSharePermission)}>
                      {(Object.keys(PERMISSION_LABEL) as FolderSharePermission[]).map((p) => <option key={p} value={p}>{tr(PERMISSION_LABEL[p])}</option>)}
                    </select>
                    <button className="icon-btn sm" title={tr("Stop sharing with {name}", { name: r.name })} aria-label={tr("Stop sharing with {name}", { name: r.name })} onClick={() => void remove(r)}><X size={15} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

const I = { size: 18, strokeWidth: 1.6 } as const;
const RANK: Record<FolderSharePermission, number> = { read: 0, write: 1, delete: 2 };

export function SharedFolderView({ share, prefs, onLeave, onChanged, liveTick = 0, initialQuery = "" }: {
  share: SharedFolder; prefs: Preferences; onLeave: () => void; onChanged: () => void;
  /** Bumped when the server says this person's shared folders changed (live updates). */
  liveTick?: number;
  /** A search carried over from the main search box. */
  initialQuery?: string;
}) {
  const toast = useToast();
  const menu = useMenu();
  const base = `shared-folders/${share.id}`;
  const canWrite = RANK[share.permission] >= RANK.write;
  const canDelete = share.permission === "delete";
  const [items, setItems] = useState<ListItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MessageDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useRef(0);
  const [q, setQ] = useState(initialQuery);
  const [activeQ, setActiveQ] = useState(initialQuery);

  const load = useCallback(async (more = false) => {
    const v = ++version.current;
    setLoading(true);
    try {
      const qs = new URLSearchParams({ limit: "50", ...(more && cursor ? { cursor } : {}), ...(activeQ ? { q: activeQ } : {}) });
      const r = await api<{ items: ListItem[]; nextCursor: string | null }>(`${base}/messages?${qs}`);
      if (v !== version.current) return;
      setItems((list) => (more ? [...list, ...r.items] : r.items));
      setCursor(r.nextCursor);
      setError(null);
    } catch (e) { if (v === version.current) setError(errText(e)); } finally { if (v === version.current) setLoading(false); }
  }, [base, cursor, activeQ]);

  useEffect(() => { setItems([]); setCursor(null); setSelected(new Set()); setOpenId(null); setDetail(null); void load(); }, [share.id, activeQ]); // eslint-disable-line react-hooks/exhaustive-deps
  // Live update: reload the first page (selection and the open message stay).
  const firstTick = useRef(liveTick);
  useEffect(() => {
    if (liveTick === firstTick.current) return;
    void load();
    if (openId) api<MessageDetail>(`${base}/messages/${openId}`).then(setDetail, () => setOpenId(null));
  }, [liveTick]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    let cancelled = false;
    api<MessageDetail>(`${base}/messages/${openId}`).then((m) => !cancelled && setDetail(m), (e) => { if (!cancelled) { toast({ text: errText(e), kind: "error" }); setOpenId(null); } });
    return () => { cancelled = true; };
  }, [base, openId, toast]);

  type SharedAction = { op: "mark_read" } | { op: "mark_unread" } | { op: "flag"; flag: ListItem["flag"] } | { op: "trash" };
  const act = async (ids: string[], action: SharedAction, label: string) => {
    try {
      await api(`${base}/actions`, { body: { ids, action } });
      if (label) toast({ text: label });
      if (action.op === "trash") { setSelected(new Set()); if (openId && ids.includes(openId)) setOpenId(null); }
      await load(); onChanged();
      if (openId && action.op !== "trash") setDetail((d) => d && ids.includes(d.id) ? { ...d, isRead: action.op === "mark_read" ? true : action.op === "mark_unread" ? false : d.isRead, flag: action.op === "flag" ? action.flag : d.flag } : d);
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  /** Deleting moves the owner's mail to their Trash, with no Undo here: ask first. */
  const trash = async (ids: string[]) => {
    const q = ids.length === 1 ? tr("Move this message to {name}'s Trash?", { name: share.ownerName }) : tr("Move {n} messages to {name}'s Trash?", { n: ids.length, name: share.ownerName });
    if (await askConfirm(q, { title: "Delete", ok: "Delete", danger: true })) await act(ids, { op: "trash" }, tr("Moved to {name}'s Trash", { name: share.ownerName }));
  };
  const flagItems = (ids: string[]): MenuItem[] => [
    { label: tr("Flag: Important"), onClick: () => void act(ids, { op: "flag", flag: "important" }, tr("Flagged")) },
    { label: tr("Flag: Info"), onClick: () => void act(ids, { op: "flag", flag: "info" }, tr("Flagged")) },
    { label: tr("Flag: Follow-up"), onClick: () => void act(ids, { op: "flag", flag: "followup" }, tr("Flagged")) },
    { label: tr("Clear flag"), onClick: () => void act(ids, { op: "flag", flag: "none" }, tr("Flag cleared")) },
  ];
  const rowMenu = (e: React.MouseEvent, item: ListItem) => {
    const ids = selected.has(item.id) ? [...selected] : [item.id];
    menu.open(e, [
      { label: tr("Open"), onClick: () => setOpenId(item.id) },
      ...(canWrite ? [
        { label: tr("Mark as read"), onClick: () => void act(ids, { op: "mark_read" }, tr("Marked as read")) },
        { label: tr("Mark as unread"), onClick: () => void act(ids, { op: "mark_unread" }, tr("Marked as unread")) },
        ...flagItems(ids),
      ] : []),
      ...(canDelete ? [{ label: tr("Delete"), danger: true, onClick: () => void trash(ids) }] : []),
    ]);
  };
  const sel = [...selected];

  return (
    <div className={`mailview ${prefs.appearance.readingPane === "horizontal" ? "horizontal" : "vertical"}${openId ? " has-open" : ""}`}>
      <div className="listpane">
        <div className="list-head">
          <div className="title" title={share.ownerAddress}>{share.folderName} <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>· {share.ownerName}</span></div>
          <div className="tools">
            <form role="search" onSubmit={(e) => { e.preventDefault(); setActiveQ(q.trim()); }} style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <input className="input" style={{ width: 180, height: 30 }} placeholder={tr("Search {name}", { name: share.folderName })} aria-label={tr("Search {name}", { name: share.folderName })} value={q} onChange={(e) => setQ(e.target.value)} />
              {activeQ && <button type="button" className="icon-btn sm" title={tr("Clear search")} aria-label={tr("Clear search")} onClick={() => { setQ(""); setActiveQ(""); }}><X size={15} /></button>}
            </form>
            <button className="icon-btn" title={tr("Refresh")} aria-label={tr("Refresh")} onClick={() => void load()}><RefreshCw {...I} /></button>
            <button className="icon-btn" title={tr("Remove from my list")} aria-label={tr("Remove from my list")} onClick={async () => { if (await askConfirm(tr("Remove “{folder}” from your list? {name} can share it with you again.", { folder: share.folderName, name: share.ownerName }), { title: "Remove from my list", ok: "Remove" })) void api(base, { method: "DELETE" }).then(onLeave, (e) => toast({ text: errText(e), kind: "error" })); }}><X {...I} /></button>
          </div>
        </div>
        <div className="listtools">
          <span className="muted" style={{ fontSize: 12 }}>{tr(PERMISSION_LABEL[share.permission])}</span>
          {selected.size > 0 && (
            <>
              {canWrite && <button className="tool" onClick={() => void act(sel, { op: "mark_read" }, tr("Marked as read"))}><MailOpen size={16} strokeWidth={1.6} />{tr("Read")}</button>}
              {canWrite && <button className="tool" onClick={() => void act(sel, { op: "mark_unread" }, tr("Marked as unread"))}><Mail size={16} strokeWidth={1.6} />{tr("Unread")}</button>}
              {canWrite && <button className="tool" onClick={(e) => menu.openAt(e.currentTarget, flagItems(sel))}><Flag size={16} strokeWidth={1.6} />{tr("Flag")}</button>}
              {canDelete && <button className="tool" onClick={() => void trash(sel)}><Trash2 size={16} strokeWidth={1.6} />{tr("Delete")}</button>}
            </>
          )}
        </div>
        {error && <div className="banner error" style={{ margin: "8px 24px" }}>{error}</div>}
        <MessageList items={items} loading={loading} hasMore={Boolean(cursor)} loadMore={() => void load(true)} selected={selected} openId={openId} tags={[]} prefs={prefs}
          emptyText={activeQ ? tr("Nothing in {folder} matches “{query}”.", { folder: share.folderName, query: activeQ }) : tr("No messages in {name}.", { name: share.folderName })}
          onSelect={(s) => setSelected(s)} onOpen={(item) => setOpenId(item.id)} onContextMenu={rowMenu}
          onToggleFlag={(item, e) => { if (!canWrite) { toast({ text: tr("You can read this folder but not flag messages in it") }); return; } if (item.flag === "none") menu.open(e, flagItems([item.id])); else void act([item.id], { op: "flag", flag: "none" }, ""); }}
          readOnly={!canWrite} noArchive noDelete={!canDelete}
          onQuickAction={(item, op) => { if (op === "trash" && canDelete) void trash([item.id]); else toast({ text: op === "trash" ? tr("You can't delete messages in this folder") : tr("Archiving isn't available in a shared folder") }); }} />
      </div>
      {openId && detail ? (
        <div className="reader">
          <div className="reader-toolbar">
            <button className="icon-btn" onClick={() => setOpenId(null)} title={tr("Close")} aria-label={tr("Close")}><X size={16} strokeWidth={1.6} /></button>
            {canWrite && <button className="btn" onClick={() => void act([detail.id], detail.isRead ? { op: "mark_unread" } : { op: "mark_read" }, detail.isRead ? tr("Marked as unread") : tr("Marked as read"))}>{detail.isRead ? <><Mail {...I} />{tr("Mark unread")}</> : <><MailOpen {...I} />{tr("Mark read")}</>}</button>}
            {canWrite && <button className="btn" onClick={(e) => menu.openAt(e.currentTarget, flagItems([detail.id]))}><Flag {...I} />{tr("Flag")}</button>}
            {canDelete && <button className="btn" onClick={() => void trash([detail.id])}><Trash2 {...I} />{tr("Delete")}</button>}
            <span className="muted" style={{ marginLeft: "auto", fontSize: 11.5, display: "flex", alignItems: "center", gap: 4 }}><CornerUpRight size={14} />{tr("Shared by {name}", { name: share.ownerName })}</span>
          </div>
          <div className="msg" style={{ borderBottom: 0, paddingBottom: 0 }}><h2>{detail.subject || tr("(no subject)")}</h2></div>
          <article className="msg">
            <div className="hdr">
              <div className="avatar" aria-hidden style={{ width: 40, height: 40 }}>{displayFrom(detail).slice(0, 1).toUpperCase()}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div><strong>{displayFrom(detail)}</strong> {detail.fromName && <span className="muted">&lt;{detail.fromAddress}&gt;</span>}</div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {tr("To:")} {detail.toList.map((a) => a.name || a.address).join(", ") || "—"}
                  {detail.ccList.length > 0 && <> · {tr("Cc:")} {detail.ccList.map((a) => a.name || a.address).join(", ")}</>}
                </div>
              </div>
              <div className="muted" style={{ fontSize: 11, whiteSpace: "nowrap" }}>{fmtDate(detail.sentAt ?? detail.receivedAt)}</div>
            </div>
            <MessageBody mailboxId="" m={detail} prefs={prefs} attachmentBase={`/api/${base}/attachments`} />
          </article>
        </div>
      ) : <div className="reader">{openId ? <LoadingMail text={tr("Opening message…")} /> : <EmptyState kind="reader" text={tr("Select a message to read it.")} />}</div>}
    </div>
  );
}
