"use client";
import { useEffect, useMemo, useState } from "react";
import { Bell, BellOff, FolderPlus, Search } from "lucide-react";
import { api } from "../api";
import { askPrompt, errText } from "../apps/dialogs";
import { folderLabel, t } from "../i18n";
import { useToast } from "./ui";
import { mailboxNotifyBlock } from "./mail-rules";
import { SmartViewSettings } from "./SmartViews";
import { conversationIn, folderNotifies, formatSize, notifiableFolder, type Folder, type Preferences } from "./types";

/** Folders the list doesn't show (the Outbox is a queue, not a place to keep mail). */
const HIDDEN = new Set(["outbox"]);

/**
 * Settings → Folders: every folder with its unread and total counts and size, and per-folder choices that are
 * the person's own (stored in their preferences, so in a shared mailbox they don't change anyone else's view):
 * whether new mail there notifies, and whether it is grouped into conversations.
 */
export function FolderSettings({ mailboxId, folders, prefs, update, canWrite, mailbox, onOpenFolder, onNotificationSettings }: {
  mailboxId: string;
  /** The mailbox's kind and the person's permission on it: a shared or delegated mailbox may never notify. */
  mailbox: { kind: string; permission: string };
  folders: Folder[];
  prefs: Preferences;
  update: (patch: Record<string, unknown>) => Promise<void>;
  /** Whether the person can make folders in this mailbox. */
  canWrite: boolean;
  onOpenFolder?: (folderId: string) => void;
  onNotificationSettings: () => void;
}) {
  const toast = useToast();
  const [find, setFind] = useState("");
  const [sizes, setSizes] = useState<Map<string, { bytes: number; total: number }> | null>(null);
  const [sizeError, setSizeError] = useState(false);
  const [busy, setBusy] = useState(false);

  // Sizes come from the server (they aren't part of the folder list); fetched again when folders are added or
  // removed, not on every live update of the counts (the server keeps them for a short while anyway).
  const folderKey = useMemo(() => folders.map((f) => f.id).sort().join(), [folders]);
  useEffect(() => {
    let live = true;
    api<{ sizes: { folderId: string; bytes: number; total: number }[] }>(`mailboxes/${mailboxId}/folders/sizes`)
      .then((r) => { if (live) { setSizes(new Map(r.sizes.map((s) => [s.folderId, { bytes: s.bytes, total: s.total }]))); setSizeError(false); } },
        () => { if (live) setSizeError(true); });
    return () => { live = false; };
  }, [mailboxId, folderKey]);

  // The same order as the folder pane: system folders first, then custom folders by manual order, nested.
  const rows = useMemo(() => {
    const shown = folders.filter((f) => !HIDDEN.has(f.kind));
    const byParent = new Map<string | null, Folder[]>();
    for (const f of shown) byParent.set(f.parentId, [...(byParent.get(f.parentId) ?? []), f]);
    const out: { f: Folder; depth: number; path: string }[] = [];
    const walk = (parent: string | null, depth: number, path: string) => {
      const children = (byParent.get(parent) ?? []).sort((a, b) => (Number(a.kind === "custom") - Number(b.kind === "custom")) || a.position - b.position || a.name.localeCompare(b.name));
      for (const f of children) {
        const p = path ? `${path} / ${folderLabel(f)}` : folderLabel(f);
        out.push({ f, depth, path: p });
        walk(f.id, depth + 1, p);
      }
    };
    walk(null, 0, "");
    return out;
  }, [folders]);
  const q = find.trim().toLowerCase();
  const visible = q ? rows.filter((r) => r.path.toLowerCase().includes(q)) : rows;

  // Changes are sent as additions and removals (not whole lists), so another tab's change to another folder stays.
  const save = async (op: "add" | "remove", list: "notify" | "quiet" | "flat", id: string) => {
    if (busy) return;
    setBusy(true);
    try { await update({ folders: { [op]: { [list]: [id] } } }); } finally { setBusy(false); }
  };
  const toggleNotify = (f: Folder) => {
    const on = folderNotifies(prefs, f);
    if (f.kind === "inbox") return save(on ? "add" : "remove", "quiet", f.id);
    return save(on ? "remove" : "add", "notify", f.id);
  };
  const toggleConversation = (f: Folder) => save(conversationIn(prefs, f.id) ? "add" : "remove", "flat", f.id);
  const block = mailboxNotifyBlock(prefs, { id: mailboxId, ...mailbox });

  const create = async () => {
    const name = await askPrompt(t("Folder name"), "", { title: t("New folder"), ok: t("Create") });
    if (!name?.trim()) return;
    try {
      await api(`mailboxes/${mailboxId}/folders`, { body: { name: name.trim(), parentId: null } });
      // The folder pane and this list reload from the live "folders changed" event.
      toast({ text: t("Folder created") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };

  return (
    <>
      <h2>{t("Folders")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{t("Notifications and conversation view are your own choices for each folder. They don't change anything for other people who use this mailbox.")}</p>
      <div className="row folder-settings-tools">
        {canWrite && <button type="button" className="btn" onClick={() => void create()}><FolderPlus size={15} />{t("New folder")}</button>}
        <span className="tb-spacer" />
        <label className="folder-settings-search">
          <Search size={15} aria-hidden />
          <input className="input" type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder={t("Search folders")} aria-label={t("Search folders")} />
        </label>
      </div>
      {block && (
        <p className="muted" role="note" style={{ fontSize: 12 }}>
          {block === "off" ? t("New-mail notifications are turned off, so no folder notifies right now.")
            : block === "shared" ? t("New mail in this shared mailbox doesn't notify you. Turn it on under Notifications first.")
            : t("New mail in a mailbox you use on someone else's behalf doesn't notify you.")}{" "}
          <button type="button" className="link-btn" onClick={onNotificationSettings}>{t("Notification settings")}</button>
        </p>
      )}
      {!prefs.conversation.enabled && (
        <p className="muted" role="note" style={{ fontSize: 12 }}>{t("Conversation view is off in Mail view options, so every folder lists single messages.")}</p>
      )}
      {sizeError && <p className="muted" role="status" style={{ fontSize: 12 }}>{t("Couldn't load folder sizes.")}</p>}
      <div className="folder-settings-wrap">
        <table className="folder-settings">
          <thead>
            <tr>
              <th scope="col">{t("Folder")}</th>
              <th scope="col" className="num">{t("Unread")}</th>
              <th scope="col" className="num">{t("Total")}</th>
              <th scope="col" className="num">{t("Size")}</th>
              <th scope="col" className="center">{t("Notifications")}</th>
              <th scope="col" className="center">{t("Conversation view")}</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && <tr><td colSpan={6} className="muted">{t("No folders match “{query}”.", { query: find.trim() })}</td></tr>}
            {visible.map(({ f, depth, path }) => {
              const label = folderLabel(f);
              // A shared mailbox not turned on under Notifications never notifies: shown off, and changed there.
              const notifies = folderNotifies(prefs, f) && block !== "shared";
              const grouped = conversationIn(prefs, f.id);
              return (
                <tr key={f.id}>
                  <th scope="row" style={{ paddingLeft: 10 + (q ? 0 : depth * 18) }}>
                    {onOpenFolder ? <button type="button" className="link-btn folder-settings-name" title={t("Open {folder}", { folder: path })} onClick={() => onOpenFolder(f.id)}>{q ? path : label}</button> : (q ? path : label)}
                  </th>
                  <td className="num">{f.unread || "—"}</td>
                  {/* Total and Size both count every message, archived ones included (the folder pane's count leaves them out). */}
                  <td className="num">{sizes ? (sizes.get(f.id)?.total || "—") : (f.total || "—")}</td>
                  <td className="num">{sizes ? formatSize(sizes.get(f.id)?.bytes ?? 0) : "…"}</td>
                  <td className="center">
                    {notifiableFolder(f) && block === "delegated" ? <span className="muted" title={t("New mail in a mailbox you use on someone else's behalf doesn't notify you.")}><BellOff size={16} aria-label={t("Notifications off for {folder}", { folder: label })} /></span>
                    : notifiableFolder(f) ? (
                      <button type="button" className={`icon-btn sm${notifies ? " on" : ""}`} disabled={busy || block === "shared"} aria-pressed={notifies}
                        aria-label={t(notifies ? "Notifications on for {folder}" : "Notifications off for {folder}", { folder: label })}
                        title={block === "shared" ? t("New mail in this shared mailbox doesn't notify you. Turn it on under Notifications first.")
                          : t(notifies ? "New mail here notifies you. Click to turn off." : "New mail here doesn't notify you. Click to turn on.")}
                        onClick={() => void toggleNotify(f)}>
                        {notifies ? <Bell size={16} /> : <BellOff size={16} />}
                      </button>
                    ) : <span className="muted" title={t("Mail in this folder never notifies.")}>—</span>}
                  </td>
                  <td className="center">
                    <input type="checkbox" checked={grouped} disabled={busy || !prefs.conversation.enabled}
                      aria-label={t("Conversation view in {folder}", { folder: label })} onChange={() => void toggleConversation(f)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <SmartViewSettings mailboxId={mailboxId} prefs={prefs} update={update} canWrite={canWrite} />
    </>
  );
}
