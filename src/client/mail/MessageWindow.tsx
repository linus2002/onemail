"use client";
/**
 * One message (or conversation) in its own window: /mail/message?mb=…&id=…
 * Opened from the reader ("Open in new window"). Reply and forward continue in the
 * pop-out composer; moving to Trash, archiving and the like close the window.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { handOffToQuickReply, textToHtml } from "../ui/quick-reply";
import { htmlToPlain } from "./Composer";
import { applyAppearance } from "../appearance";
import { api, ApiError } from "../api";
import { configureRegion, fmt as fmtDate, fromInput, toInput, zone } from "../time";
import { Reader } from "./Reader";
import { isModalOpen, Modal, ToastProvider, useMenu, useToast, type MenuItem } from "./ui";
import { conversationIn, mailboxCan, type Action, type Folder, type Mailbox, type MessageDetail, type Preferences, type Tag } from "./types";
import { t, useT } from "../i18n";
import { errText } from "../apps/dialogs";

export default function MessageWindow() {
  return <ToastProvider><Window /></ToastProvider>;
}

type Prefill = { from: string; to: string; cc: string; subject: string; html: string; inReplyToMessageId?: string; forwardOfMessageId?: string; forwardAttachments?: { id: string }[] };

function Window() {
  const toast = useToast();
  const menu = useMenu();
  const tt = useT();
  const [st, setSt] = useState<{ box: Mailbox; prefs: Preferences; folders: Folder[]; tags: Tag[]; msg: MessageDetail } | { error: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const mb = q.get("mb"), id = q.get("id");
    (async () => {
      const me = await api<{ mailboxes: Mailbox[]; preferences: Preferences }>("me");
      const box = me.mailboxes.find((m) => m.id === mb);
      if (!box || !id) throw new Error(t("This message isn't available to you"));
      const [{ folders, tags }, msg] = await Promise.all([api<{ folders: Folder[]; tags: Tag[] }>(`mailboxes/${box.id}/folders`), api<MessageDetail>(`mailboxes/${box.id}/messages/${id}`)]);
      setSt({ box, prefs: me.preferences, folders, tags, msg });
    })().catch((e: unknown) => setSt({ error: e instanceof Error ? errText(e) : t("Couldn't open the message") }));
  }, []);

  const prefs = st && "prefs" in st ? st.prefs : null;
  useEffect(() => {
    applyAppearance(prefs?.appearance); // the same theme, accent and font size as the main window
  }, [prefs]);
  useEffect(() => { if (st && "msg" in st) document.title = `${st.msg.subject || t("(no subject)")} · Bishnoi`; }, [st]);
  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);

  // Read here counts as read, by the person's setting (as in the main window): at once, after the delay, or — with
  // "when I move to another email", there being nothing else in this window — at once too. Not with read-only access.
  const loaded = st && "msg" in st ? st : null;
  useEffect(() => {
    if (!loaded || loaded.msg.isRead || !mailboxCan(loaded.box.permission, "write")) return;
    const how = loaded.prefs.reading.markRead;
    if (how === "never") return;
    const mark = () => void api(`mailboxes/${loaded.box.id}/messages/actions`, { body: { ids: [loaded.msg.id], action: { op: "mark_read" } } }).catch(() => undefined);
    if (how !== "after_delay") { mark(); return; }
    const timer = setTimeout(mark, loaded.prefs.reading.markReadDelaySeconds * 1000);
    return () => clearTimeout(timer);
  }, [loaded]);
  /** A reply or forward being prepared: pressing r again (or holding it) doesn't start a second one. */
  const preparing = useRef(false);

  const draftUrl = (mailboxId: string, draftId: string) => `/mail/compose?mb=${encodeURIComponent(mailboxId)}&draft=${encodeURIComponent(draftId)}`;
  /** The pop-up was blocked: offer the composer from a click of its own (which browsers allow). */
  const blocked = useCallback((url: string) => {
    toast({ text: t("Your browser blocked the new window."), kind: "error", ttl: 20_000, action: { label: t("Open the message"), run: () => { if (!window.open(url, "_blank")) window.location.href = url; } } });
  }, [toast]);
  const openDraft = useCallback((mailboxId: string, draftId: string) => {
    const url = draftUrl(mailboxId, draftId);
    if (!window.open(url, "_blank", "popup,width=920,height=780")) blocked(url);
  }, [blocked]);
  /**
   * Opens the composer window at once, inside the click (pop-up blockers allow that, not a window opened after
   * waiting for the server), and points it at the draft once it exists. Closed again if preparing fails.
   */
  /** Resolves true once the draft exists and the composer has it (or is offered to be opened). */
  const withComposerWindow = async (mailboxId: string, make: () => Promise<string>, failText: string): Promise<boolean> => {
    if (preparing.current) return false;
    preparing.current = true;
    try { return await openComposerWindow(mailboxId, make, failText); } finally { preparing.current = false; }
  };
  const openComposerWindow = async (mailboxId: string, make: () => Promise<string>, failText: string): Promise<boolean> => {
    const win = window.open("", "_blank", "popup,width=920,height=780");
    if (win) { try { win.document.title = t("Opening the draft…"); win.document.body.textContent = t("Opening the draft…"); } catch { /* not ours to write to */ } }
    try {
      const url = draftUrl(mailboxId, await make());
      if (win && !win.closed) win.location.href = url; else blocked(url);
      return true;
    } catch (e) {
      win?.close();
      toast({ text: e instanceof ApiError ? errText(e) : failText, kind: "error" });
      return false;
    }
  };
  const [snoozeFor, setSnoozeFor] = useState<string[] | null>(null);
  /** The message left this folder (Trash, Archive, Spam…): what was done, and its Undo, before the window closes. */
  const [gone, setGone] = useState<{ label: string; undo: (() => Promise<void>) | null } | null>(null);

  /** Close this window; opened directly (not by the app) the browser ignores close(), so go to Mail instead. */
  const leave = () => { window.close(); if (!window.closed) window.location.href = "/mail"; };

  // Rendered on the server too: useT() starts in English so hydration matches.
  if (!st) return <div className="muted" style={{ padding: 24 }}>{tt("Opening the message…")}</div>;
  if ("error" in st) return <div style={{ padding: 24 }}><p>{st.error}</p><a className="btn" href="/mail">{tt("Go to Mail")}</a></div>;
  const { box, folders, tags, msg } = st;
  const canOrganize = mailboxCan(box.permission, "write");
  const canSend = mailboxCan(box.permission, "send");

  const onAction = async (ids: string[], action: Action, label: string) => {
    try {
      const r = await api<{ undo?: Action & { ids: string[] } }>(`mailboxes/${box.id}/messages/actions`, { body: { ids, action } });
      // Leaving the folder (trash, spam, move, archive, snooze): nothing more to show here, but the Undo stays
      // offered until the window is closed (a toast would close with it).
      if (["trash", "spam", "move", "archive", "snooze", "delete_forever"].includes(action.op)) {
        const u = r?.undo;
        setGone({ label: label || t("Done"), undo: u ? async () => { const { ids: uids, ...ua } = u; await api(`mailboxes/${box.id}/messages/actions`, { body: { ids: uids, action: ua } }); } : null });
        return;
      }
      if (label) toast({ text: label });
      setReloadKey((k) => k + 1);
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : t("Action failed"), kind: "error" }); }
  };
  const onReply = (id: string, mode: "reply" | "reply_all" | "forward", text?: string) => withComposerWindow(box.id, async () => {
    const r = await api<Prefill>(`mailboxes/${box.id}/prepare/${id}?mode=${mode}`);
    // Text already written (the quick reply's "Open full editor") goes in above the quoted message; in plain text
    // when the person writes in the plain-text editor.
    const plain = st.prefs.compose.editor === "plain";
    const html = plain
      ? `${text?.trim() ? `${text.replace(/\s+$/, "")}\n\n` : ""}${htmlToPlain(r.html).replace(/^\n+/, "")}`
      : (text ? textToHtml(text) : "") + r.html;
    const draft = await api<{ id: string }>(`mailboxes/${box.id}/drafts`, { body: {
      from: r.from, to: r.to, cc: r.cc, bcc: "", subject: r.subject, html, plainText: plain, priority: "normal", requestReadReceipt: false,
      attachmentIds: (r.forwardAttachments ?? []).map((a) => a.id), saveAsTemplate: false, replyMode: mode, inReplyToMessageId: r.inReplyToMessageId, forwardOfMessageId: r.forwardOfMessageId,
    } });
    return draft.id;
  }, t("Couldn't start the reply"));
  /** Each message goes along as an .eml attachment; the new message opens in the pop-out composer. */
  const onForwardAsAttachment = (ids: string[]) => withComposerWindow(box.id, async () => {
    const r = await api<Prefill>(`mailboxes/${box.id}/prepare/forward-as-attachment`, { body: { ids } });
    const draft = await api<{ id: string }>(`mailboxes/${box.id}/drafts`, { body: {
      from: r.from, to: r.to, cc: r.cc, bcc: "", subject: r.subject, ...(st.prefs.compose.editor === "plain" ? { html: htmlToPlain(r.html), plainText: true } : { html: r.html, plainText: false }), priority: "normal", requestReadReceipt: false,
      attachmentIds: (r.forwardAttachments ?? []).map((a) => a.id), saveAsTemplate: false, replyMode: "forward", forwardOfMessageId: r.forwardOfMessageId,
    } });
    return draft.id;
  }, t("Couldn't forward the message"));
  const snoozeItems = (ids: string[]): MenuItem[] => [
    ...st.prefs.snoozePresets.map((s) => ({ label: s.label, onClick: () => void onAction(ids, { op: "snooze", until: new Date(Date.now() + s.minutes * 60_000).toISOString() }, t("Snoozed: {label}", { label: s.label })) })),
    { label: t("Custom date & time…"), onClick: () => setSnoozeFor(ids) },
  ];

  const folderKind = folders.find((f) => f.id === msg.folderId)?.kind;
  /** Keyboard shortcuts, as in the main window. */
  const onKey = (e: KeyboardEvent) => {
    const tg = e.target as HTMLElement;
    if (gone || snoozeFor || tg.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(tg.tagName) || e.defaultPrevented || isModalOpen() || document.querySelector(".menu[role='menu']")) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const ids = [msg.id];
    if (e.key === "Escape") leave();
    else if (canSend && (e.key === "r" || e.key === "a") && handOffToQuickReply(e.key === "r" ? "reply" : "reply_all")) return; // the quick reply's text goes to the composer
    else if (canSend && (e.key === "r" || e.key === "a" || e.key === "f")) void onReply(msg.id, e.key === "r" ? "reply" : e.key === "a" ? "reply_all" : "forward");
    else if (canOrganize && (e.key === "#" || e.key === "Delete") && folderKind !== "trash" && folderKind !== "spam") void onAction(ids, { op: "trash" }, t("Moved to Trash"));
    else if (canOrganize && e.key === "e") void onAction(ids, { op: "archive" }, t("Archived"));
    else if (canOrganize && e.key === "!") void onAction(ids, { op: "spam" }, t("Marked as spam; sender blocked"));
    else if (canOrganize && e.key === "U") void onAction(ids, { op: "mark_unread" }, t("Marked as unread"));
    else if (canOrganize && e.key === "I") void onAction(ids, { op: "mark_read" }, t("Marked as read"));
  };

  if (gone) return <GoneNotice label={gone.label} undo={gone.undo} onDone={leave} onUndone={() => { setGone(null); setReloadKey((k) => k + 1); }} />;
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <Reader
        mailboxId={box.id} shared={box.kind === "shared"} messageId={msg.id} conversationId={msg.conversationId} conversationMode={conversationIn(st.prefs, msg.folderId)}
        folders={folders} tags={tags} prefs={st.prefs} reloadKey={reloadKey} onAction={(ids, a, l) => void onAction(ids, a, l)}
        onReply={(id, mode, text) => onReply(id, mode, text)} ownAddresses={[box.address, ...(box.aliases ?? []), ...(box.domainAliasAddresses ?? [])]} onForwardAsAttachment={(ids) => void onForwardAsAttachment(ids)} readOnly={!canOrganize} noCompose={!canSend}
        onEditDraft={(m) => openDraft(box.id, m.id)} openMenu={menu.openAt} onClose={leave} snoozeItems={snoozeItems}
      />
      <KeyShortcuts onKey={onKey} />
      {menu.node}
      {snoozeFor && <SnoozeUntil onClose={() => setSnoozeFor(null)} onPick={(d) => onAction(snoozeFor, { op: "snooze", until: d.toISOString() }, t("Snoozed until {date}", { date: fmtDate(d) }))} />}
    </div>
  );
}

/** Custom snooze: a date and time picker (in the chosen time zone) instead of typing "YYYY-MM-DD HH:MM". */
function SnoozeUntil({ onPick, onClose }: { onPick: (d: Date) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(() => toInput(new Date(Date.now() + 86400_000)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={t("Snooze until")} onClose={() => { if (!busy) onClose(); }}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault();
        const d = fromInput(value);
        if (!d || d.getTime() <= Date.now()) { setError(t("Enter a future date and time")); return; }
        setBusy(true); setError(null);
        try { await onPick(d); onClose(); } catch (err) { setError(errText(err)); setBusy(false); }
      }}>
        <label className="muted" style={{ display: "grid", gap: 4 }}>{t("Date and time")}
          <input className="input" type="datetime-local" required autoFocus min={toInput(new Date(Date.now() + 60_000))} value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        <span className="muted" style={{ fontSize: 11.5 }}>{t("Time zone: {zone}", { zone: zone() })}</span>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
          <button className="btn btn-primary" disabled={busy || !value}>{t("Snooze")}</button>
        </div>
      </form>
    </Modal>
  );
}

/** The message left this window's folder: say what happened, with Undo, and close on request. */
function GoneNotice({ label, undo, onDone, onUndone }: { label: string; undo: (() => Promise<void>) | null; onDone: () => void; onUndone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div style={{ padding: 24, display: "grid", gap: 12, maxWidth: 480 }} role="status">
      <p style={{ margin: 0 }}>{label}</p>
      {error && <p className="error" style={{ margin: 0 }}>{error}</p>}
      <div className="row">
        {undo && <button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await undo(); onUndone(); } catch (e) { setError(errText(e)); setBusy(false); } }}>{t("Undo")}</button>}
        <button className="btn btn-primary" autoFocus onClick={onDone}>{t("Close window")}</button>
      </div>
    </div>
  );
}

function KeyShortcuts({ onKey }: { onKey: (e: KeyboardEvent) => void }) {
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onKey]);
  return null;
}
