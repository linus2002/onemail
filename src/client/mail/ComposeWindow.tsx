"use client";
/**
 * The composer on its own page (/mail/compose?mb=…&draft=…), opened by "Pop out".
 * It loads the saved draft and closes the window when the message is sent, saved or discarded.
 */
import { useEffect, useRef, useState } from "react";
import { applyAppearance } from "../appearance";
import { api } from "../api";
import { configureRegion } from "../time";
import { setOfflineUser } from "../pwa";
import { Composer, followSend, type ComposeInit, type SendOutcome } from "./Composer";
import { ToastProvider } from "./ui";
import type { Mailbox, MessageDetail, Preferences } from "./types";
import { t, useT } from "../i18n";
import { fmt as fmtDate } from "../time";
import { formatAddressList } from "./types";
import { errText } from "../apps/dialogs";

type Me = { user?: { id: string }; mailboxes: Mailbox[]; preferences: Preferences; ai?: boolean };

export default function ComposeWindow() {
  return <ToastProvider><Window /></ToastProvider>;
}

function Window() {
  const [state, setState] = useState<{ me: Me; box: Mailbox; init: ComposeInit } | { error: string } | null>(null);
  const tt = useT();
  const [title, setTitle] = useState(() => t("New message"));

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const mb = q.get("mb"), draft = q.get("draft");
    (async () => {
      const me = await api<Me>("me");
      setOfflineUser(me.user?.id ?? null); // a message sent offline from here waits in this person's queue
      const box = me.mailboxes.find((m) => m.id === mb);
      if (!box) throw new Error(t("This mailbox isn't available to you"));
      let init: ComposeInit = { key: "popout", from: box.address };
      if (draft) {
        const m = await api<MessageDetail>(`mailboxes/${box.id}/messages/${draft}`);
        const fmt = formatAddressList;
        init = {
          key: `popout-${m.id}`, draftId: m.id, from: m.fromAddress ?? box.address, to: fmt(m.toList), cc: fmt(m.ccList), bcc: fmt(m.bccList), subject: m.subject,
          html: m.htmlBody ?? m.textBody ?? "", plainText: !m.htmlBody && Boolean(m.textBody),
          attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes, contentId: a.contentId, isInline: a.isInline })),
        };
      }
      setState({ me, box, init });
    })().catch((e: unknown) => setState({ error: e instanceof Error ? errText(e) : t("Couldn't open the draft") }));
  }, []);

  const prefs = state && "me" in state ? state.me.preferences : null;
  useEffect(() => {
    applyAppearance(prefs?.appearance); // the same theme, accent and font size as the main window
  }, [prefs]);
  useEffect(() => { document.title = `${title} · Bishnoi`; }, [title]);
  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);

  /** Close this window; opened directly (not by the app) the browser ignores close(), so go to Mail instead (as MessageWindow). */
  const done = () => { window.close(); if (!window.closed) window.location.href = "/mail"; };
  // Sent with an undo delay or for later: this window stays open with the Undo (a toast would close with it).
  const [sent, setSent] = useState<{ messageId: string; sendAt: string; scheduled: boolean; deadline: number } | null>(null);
  // Rendered on the server too: useT() starts in English so hydration matches.
  if (!state) return <div className="muted" style={{ padding: 24 }}>{tt("Opening the draft…")}</div>;
  if ("error" in state) return <div style={{ padding: 24 }}><p>{state.error}</p><a className="btn" href="/mail">{tt("Go to Mail")}</a></div>;
  const { box, init } = state;
  if (sent) return <SentNotice sent={sent} mailboxId={box.id} onDone={done} />;
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100dvh", minHeight: 0 }}>
      <Composer init={init} mailboxId={box.id} ai={Boolean(state.me.ai)} fromAddresses={[box.address, ...(box.aliases ?? []), ...(box.domainAliasAddresses ?? []), ...(box.sendAs ?? [])]}
        prefs={state.me.preferences} onClose={done} onTitle={setTitle} canPopOut={false} onSent={setSent} />
    </div>
  );
}

/**
 * After Send in the pop-out: the message is on its way (or scheduled); Undo puts it back in Drafts and reopens it here.
 * Once the undo time is up the window follows the send like the main window does: it closes on "Message sent", and
 * stays open to say so when it is late, held, or back in Drafts.
 */
function SentNotice({ sent, mailboxId, onDone }: { sent: { messageId: string; sendAt: string; scheduled: boolean; deadline: number }; mailboxId: string; onDone: () => void }) {
  const [left, setLeft] = useState(() => Math.max(0, Math.round((sent.deadline - Date.now()) / 1000)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** After the countdown: what following the send found (null while still checking). */
  const [outcome, setOutcome] = useState<SendOutcome | null>(null);
  const [following, setFollowing] = useState(false);
  // An Undo still on its way when the time is up: the window waits for its answer instead of closing mid-request.
  const busyRef = useRef(false);
  useEffect(() => {
    if (sent.scheduled) return;
    const tick = setInterval(() => {
      const s = Math.max(0, Math.round((sent.deadline - Date.now()) / 1000));
      setLeft(s);
      if (s <= 0 && !busyRef.current) { clearInterval(tick); setFollowing(true); }
    }, 500);
    return () => clearInterval(tick);
  }, [sent]);
  useEffect(() => {
    if (!following) return;
    const ctl = new AbortController();
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    void followSend(mailboxId, sent.messageId, (o) => {
      setOutcome(o);
      if (o.kind === "sent") closeTimer = setTimeout(onDone, 1500);
    }, ctl.signal);
    return () => { ctl.abort(); clearTimeout(closeTimer); };
  }, [following, mailboxId, sent.messageId, onDone]);
  if (following) {
    const text = outcome && outcome.kind !== "queued" ? outcome.text : t("Sending…");
    return (
      <div style={{ padding: 24, display: "grid", gap: 12, maxWidth: 480 }}>
        <p className={outcome?.error ? "error" : undefined} role="status" style={{ margin: 0 }}>{text}</p>
        <div className="row">
          {outcome?.kind === "draft" && <a className="btn btn-primary" href={`/mail/compose?mb=${encodeURIComponent(mailboxId)}&draft=${encodeURIComponent(sent.messageId)}`}>{t("Open draft")}</a>}
          <button className="btn" onClick={onDone}>{t("Close")}</button>
        </div>
      </div>
    );
  }
  const undo = async () => {
    busyRef.current = true;
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/send/${sent.messageId}/cancel`, { method: "POST" });
      window.location.href = `/mail/compose?mb=${encodeURIComponent(mailboxId)}&draft=${encodeURIComponent(sent.messageId)}`;
    } catch (e) { busyRef.current = false; setBusy(false); setError(errText(e)); }
  };
  return (
    <div style={{ padding: 24, display: "grid", gap: 12, maxWidth: 480 }}>
      {/* Announced once; the countdown itself changes twice a second and isn't read out each time. */}
      <p className="sr-only" role="status">{sent.scheduled ? t("Scheduled for {when}", { when: fmtDate(sent.sendAt) }) : t("Sending. You can undo it for a few seconds.")}</p>
      <p style={{ margin: 0 }} aria-hidden>{sent.scheduled ? t("Scheduled for {when}", { when: fmtDate(sent.sendAt) }) : t("Sending… ({n}s)", { n: left })}</p>
      {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}
      <div className="row">
        <button className="btn btn-primary" disabled={busy} onClick={() => void undo()}>{sent.scheduled ? t("Cancel") : t("Undo")}</button>
        <button className="btn" onClick={onDone}>{t("Close")}</button>
      </div>
    </div>
  );
}
