"use client";
/** Dialogs of the chat panel: start a chat, create a channel, add people. */
import { useEffect, useState } from "react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { Modal } from "../mail/ui";
import { Avatar, PRESENCE_LABEL } from "./parts";
import type { ConversationDetail, Person } from "./types";

/** Colleagues to pick from, filtered as one types; `exclude`: already in the conversation. */
function PeoplePicker({ picked, onChange, exclude = [] }: { picked: Person[]; onChange: (p: Person[]) => void; exclude?: string[] }) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api<Person[]>(`chat/people?q=${encodeURIComponent(q)}`).then((r) => { if (live) { setPeople(r); setError(null); } }, (e: unknown) => { if (live) setError(errText(e)); });
    }, q ? 200 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [q]);
  const shown = (people ?? []).filter((p) => !exclude.includes(p.id));
  const toggle = (p: Person) => onChange(picked.some((x) => x.id === p.id) ? picked.filter((x) => x.id !== p.id) : [...picked, p]);
  return (
    <div className="chat-picker">
      {picked.length > 0 && (
        <div className="chat-picked" aria-label={t("Chosen people")}>
          {picked.map((p) => <button key={p.id} type="button" className="chat-token" onClick={() => toggle(p)} aria-label={t("Remove {name}", { name: p.name })}>{p.name} ×</button>)}
        </div>
      )}
      <input className="input" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search people")} aria-label={t("Search people")} />
      <div className="chat-picker-list" role="group" aria-label={t("People")}>
        {error ? <p className="error">{error}</p> : people === null ? <p className="muted">{t("Loading…")}</p>
          : shown.length === 0 ? <p className="muted">{t("No one found")}</p>
            : shown.map((p) => (
              <label key={p.id} className="chat-picker-row">
                <input type="checkbox" checked={picked.some((x) => x.id === p.id)} onChange={() => toggle(p)} />
                <Avatar name={p.name} presence={p.presence} size={26} />
                <span className="chat-row-main"><span className="chat-row-title">{p.name}</span><span className="muted chat-row-sub">{p.email} · {t(PRESENCE_LABEL[p.presence])}</span></span>
              </label>
            ))}
      </div>
    </div>
  );
}

export function NewChatDialog({ onClose, onDone }: { onClose: () => void; onDone: (c: ConversationDetail) => void }) {
  const [picked, setPicked] = useState<Person[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!picked.length) return;
    setBusy(true);
    try {
      onDone(await api<ConversationDetail>("chat/conversations", { body: { userIds: picked.map((p) => p.id), ...(picked.length > 1 && name.trim() ? { name: name.trim() } : {}) } }));
    } catch (err) { setError(errText(err)); setBusy(false); }
  };
  return (
    <Modal title={t("Start a chat")} onClose={onClose} dirty={picked.length > 0}>
      <form onSubmit={(e) => void submit(e)} className="chat-form">
        <PeoplePicker picked={picked} onChange={setPicked} />
        {picked.length > 1 && (
          <label className="field">{t("Group name (optional)")}
            <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={!picked.length || busy}>{picked.length > 1 ? t("Start group chat") : t("Start chat")}</button>
        </div>
      </form>
    </Modal>
  );
}

export function NewChannelDialog({ onClose, onDone }: { onClose: () => void; onDone: (c: ConversationDetail) => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [picked, setPicked] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      onDone(await api<ConversationDetail>("chat/channels", { body: { name: name.trim(), description: description.trim(), visibility, userIds: picked.map((p) => p.id) } }));
    } catch (err) { setError(errText(err)); setBusy(false); }
  };
  return (
    <Modal title={t("Create a channel")} onClose={onClose} dirty={!!name.trim() || !!description.trim() || picked.length > 0}>
      <form onSubmit={(e) => void submit(e)} className="chat-form">
        <label className="field">{t("Channel name")}
          <input className="input" autoFocus required value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={t("e.g. marketing")} />
        </label>
        <label className="field">{t("Description (optional)")}
          <textarea className="input" rows={2} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <fieldset className="chat-visibility">
          <legend>{t("Who can join")}</legend>
          <label><input type="radio" name="vis" checked={visibility === "public"} onChange={() => setVisibility("public")} /> <span><strong>{t("Public")}</strong> <span className="muted">{t("Anyone in your organization can find and join it")}</span></span></label>
          <label><input type="radio" name="vis" checked={visibility === "private"} onChange={() => setVisibility("private")} /> <span><strong>{t("Private")}</strong> <span className="muted">{t("Only people who are invited")}</span></span></label>
        </fieldset>
        <div className="field">{t("Add people (optional)")}<PeoplePicker picked={picked} onChange={setPicked} /></div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || busy}>{t("Create channel")}</button>
        </div>
      </form>
    </Modal>
  );
}

export function AddPeopleDialog({ conversation, onClose, onDone }: { conversation: ConversationDetail; onClose: () => void; onDone: () => void }) {
  const [picked, setPicked] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!picked.length) return;
    setBusy(true);
    try { await api(`chat/conversations/${conversation.id}/members`, { body: { userIds: picked.map((p) => p.id) } }); onDone(); }
    catch (err) { setError(errText(err)); setBusy(false); }
  };
  return (
    <Modal title={t("Add people to {name}", { name: conversation.title })} onClose={onClose} dirty={picked.length > 0}>
      <form onSubmit={(e) => void submit(e)} className="chat-form">
        <PeoplePicker picked={picked} onChange={setPicked} exclude={conversation.members.map((m) => m.id)} />
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={!picked.length || busy}>{t("Add")}</button>
        </div>
      </form>
    </Modal>
  );
}
