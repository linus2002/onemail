"use client";
/**
 * The composer on its own page (/mail/compose?mb=…&draft=…), opened by "Pop out".
 * It loads the saved draft and closes the window when the message is sent, saved or discarded.
 */
import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { configureRegion } from "../time";
import { setOfflineUser } from "../pwa";
import { Composer, type ComposeInit } from "./Composer";
import { ToastProvider } from "./ui";
import type { Mailbox, MessageDetail, Preferences } from "./types";
import { t, useT } from "../i18n";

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
        const fmt = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(", ");
        init = {
          key: `popout-${m.id}`, draftId: m.id, from: m.fromAddress ?? box.address, to: fmt(m.toList), cc: fmt(m.ccList), bcc: fmt(m.bccList), subject: m.subject,
          html: m.htmlBody ?? m.textBody ?? "", plainText: !m.htmlBody && Boolean(m.textBody),
          attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes, contentId: a.contentId, isInline: a.isInline })),
        };
      }
      setState({ me, box, init });
    })().catch((e: unknown) => setState({ error: e instanceof ApiError || e instanceof Error ? e.message : t("Couldn't open the draft") }));
  }, []);

  const prefs = state && "me" in state ? state.me.preferences : null;
  useEffect(() => {
    if (!prefs) return;
    const root = document.documentElement;
    if (prefs.appearance.theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = prefs.appearance.theme;
    root.dataset.accent = prefs.appearance.accent;
    root.dataset.fs = prefs.appearance.fontSize;
  }, [prefs]);
  useEffect(() => { document.title = `${title} · Relaymail`; }, [title]);
  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);

  const done = () => { window.close(); window.location.href = "/mail"; }; // close() is ignored for windows the browser didn't let us open
  // Rendered on the server too: useT() starts in English so hydration matches.
  if (!state) return <div className="muted" style={{ padding: 24 }}>{tt("Opening the draft…")}</div>;
  if ("error" in state) return <div style={{ padding: 24 }}><p>{state.error}</p><a className="btn" href="/mail">{tt("Go to Mail")}</a></div>;
  const { box, init } = state;
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <Composer init={init} mailboxId={box.id} ai={Boolean(state.me.ai)} fromAddresses={[box.address, ...(box.aliases ?? []), ...(box.domainAliasAddresses ?? []), ...(box.sendAs ?? [])]}
        prefs={state.me.preferences} onClose={done} onTitle={setTitle} canPopOut={false} />
    </div>
  );
}
