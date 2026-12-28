"use client";
/**
 * Settings → Delegation. The owner of a personal mailbox lets colleagues read it, organize it and send from it
 * (server: mail/delegation.ts). Also lists the mailboxes others delegated to you, with a way to give access back.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { X } from "lucide-react";
import { api } from "../api";
import { useToast, LoadingMail } from "./ui";
import { askConfirm, errText } from "../apps/dialogs";
import { t } from "../i18n";

type ReadLevel = "read" | "organize";
type SendLevel = "none" | "on_behalf" | "as";
interface Delegate { userId: string; name: string; email: string; active: boolean; read: ReadLevel; send: SendLevel; managedByAdmin: boolean }
interface DelegatedToMe { mailboxId: string; address: string; ownerName: string; live: boolean; read: ReadLevel; send: SendLevel }
type Person = { address: string; name: string | null; kind: string };

export const READ_LABEL: Record<ReadLevel, string> = { read: "Read only", organize: "Read and organize" };
export const SEND_LABEL: Record<SendLevel, string> = { none: "Can't send", on_behalf: "Send on behalf", as: "Send as" };
const READ_HELP: Record<ReadLevel, string> = {
  read: "Opens your mail and folders; can't change anything.",
  organize: "Also moves, flags, marks read and deletes messages.",
};
const SEND_HELP: Record<SendLevel, string> = {
  none: "Can't send mail from your mailbox.",
  on_behalf: "Recipients see that they sent it on your behalf.",
  as: "Mail they send looks as if you sent it.",
};
const SEND_NEEDS_ORGANIZE = "Sending for you needs Read and organize access";
const DELEGATION_OFF = "Your organization doesn't allow people to delegate their mailbox";

function LevelSelects({ read, send, onChange, disabled, name }: { read: ReadLevel; send: SendLevel; onChange: (read: ReadLevel, send: SendLevel) => void; disabled?: boolean; name?: string }) {
  return (
    <>
      <select className="input" style={{ width: "auto" }} value={read} disabled={disabled || send !== "none"}
        aria-label={name ? t("Access for {name}", { name }) : t("Access")} title={send !== "none" ? t(SEND_NEEDS_ORGANIZE) : undefined}
        onChange={(e) => onChange(e.target.value as ReadLevel, send)}>
        {(Object.keys(READ_LABEL) as ReadLevel[]).map((k) => <option key={k} value={k}>{t(READ_LABEL[k])}</option>)}
      </select>
      <select className="input" style={{ width: "auto" }} value={send} disabled={disabled}
        aria-label={name ? t("Sending for {name}", { name }) : t("Sending")}
        onChange={(e) => { const s = e.target.value as SendLevel; onChange(s === "none" ? read : "organize", s); }}>
        {(Object.keys(SEND_LABEL) as SendLevel[]).map((k) => <option key={k} value={k}>{t(SEND_LABEL[k])}</option>)}
      </select>
    </>
  );
}

/** A colleague from the organization directory (the same lookup as "@" in To and the message body). */
function ColleaguePicker({ value, onChange, onPick }: { value: string; onChange: (v: string) => void; onPick: (p: Person) => void }) {
  // Suggestions belong to the text they were looked up for: shown only while it is still what's typed.
  const [found, setFound] = useState<{ q: string; list: Person[] }>({ q: "", list: [] });
  const [hi, setHi] = useState(0);
  const listId = useId();
  const q = value.trim();
  const lookup = Boolean(q) && !(q.includes("@") && /\.[a-z]{2,}$/i.test(q));
  useEffect(() => {
    if (!lookup) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      void api<Person[]>(`contacts/suggest?q=${encodeURIComponent(`@${q}`)}`).then((r) => {
        if (stale) return;
        setFound({ q, list: r.filter((p) => p.kind === "person") });
        setHi(0);
      }, () => undefined);
    }, 200);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [q, lookup]);
  const sugs = lookup && found.q === q ? found.list : [];
  const setSugs = (list: Person[]) => setFound({ q, list });
  const open = sugs.length > 0;
  const pick = (p: Person) => { onPick(p); setSugs([]); };
  return (
    <div style={{ position: "relative" }}>
      <input className="input" value={value} autoComplete="off" placeholder={t("Name or email address")} aria-label={t("Colleague")}
        role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId} aria-activedescendant={open ? `${listId}-${hi}` : undefined}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => window.setTimeout(() => setSugs([]), 150)}
        onKeyDown={(e) => {
          if (!open) return;
          if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, sugs.length - 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          if (e.key === "Enter") { e.preventDefault(); pick(sugs[hi]!); }
          if (e.key === "Escape") { e.stopPropagation(); setSugs([]); }
        }} />
      <div className="suggest" role="listbox" id={listId} aria-label={t("People in your organization")} hidden={!open} style={{ left: 0, right: 0 }}>
        {sugs.map((s, i) => (
          <div key={s.address} role="option" id={`${listId}-${i}`} aria-selected={i === hi} className={i === hi ? "on" : undefined}
            onMouseEnter={() => setHi(i)} onMouseDown={(e) => { e.preventDefault(); pick(s); }}>
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name || s.address}</span>
            {s.name && <span className="muted" style={{ fontSize: 12 }}>{s.address}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function Delegation({ mailboxId, isOwnPersonal }: { mailboxId: string; isOwnPersonal: boolean }) {
  const toast = useToast();
  const [data, setData] = useState<{ allowed: boolean; delegates: Delegate[] } | null>(null);
  const [mine, setMine] = useState<DelegatedToMe[] | null>(null);
  const [who, setWho] = useState("");
  const [read, setRead] = useState<ReadLevel>("read");
  const [send, setSend] = useState<SendLevel>("none");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => Promise.all([
    isOwnPersonal ? api<{ allowed: boolean; delegates: Delegate[] }>(`mailboxes/${mailboxId}/delegates`).catch((e: unknown) => { toast({ text: errText(e), kind: "error" }); return { allowed: true, delegates: [] }; }) : Promise.resolve(null),
    api<DelegatedToMe[]>("me/delegated-to-me").catch(() => [] as DelegatedToMe[]),
  ]).then(([d, m]) => { setData(d); setMine(m); }), [mailboxId, isOwnPersonal, toast]);
  useEffect(() => { void load(); }, [load]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!who.trim()) return;
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/delegates`, { body: { address: who.trim(), read, send } });
      setWho(""); setRead("read"); setSend("none");
      toast({ text: t("Access given; they've been notified") });
      await load();
    } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
  };
  const change = async (d: Delegate, r: ReadLevel, s: SendLevel) => {
    try { await api(`mailboxes/${mailboxId}/delegates/${d.userId}`, { method: "PATCH", body: { read: r, send: s } }); toast({ text: t("Access changed") }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
  };
  const remove = async (d: Delegate) => {
    if (!(await askConfirm(t("{name} loses access to your mailbox right away, also in mail apps.", { name: d.name }), { title: "Remove access?", ok: "Remove", danger: true }))) return;
    try { await api(`mailboxes/${mailboxId}/delegates/${d.userId}`, { method: "DELETE" }); toast({ text: t("Access removed") }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
  };
  const leave = async (m: DelegatedToMe) => {
    if (!(await askConfirm(t("You'll no longer be able to open {address}. Only its owner can give you access again.", { address: m.address }), { title: "Give up access?", ok: "Give up access", danger: true }))) return;
    try { await api(`me/delegated-to-me/${m.mailboxId}`, { method: "DELETE" }); await load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
  };

  return (
    <>
      <h2>{t("Delegation")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{t("Let colleagues in your organization open your mailbox, organize it, or send mail for you. They find it in their mailbox switcher.")}</p>
      {!isOwnPersonal ? (
        <div className="banner" style={{ marginBottom: 12 }}>{t("Only your own personal mailbox can be delegated. Switch to My mailbox to manage who can use it.")}</div>
      ) : data === null ? <LoadingMail compact /> : (
        <>
          {!data.allowed && <div className="banner" role="status" style={{ marginBottom: 12 }}>{t(DELEGATION_OFF)}. {t("Access you gave is paused until your administrator allows it again; you can still remove it.")}</div>}
          {data.allowed && (
            <form onSubmit={add} style={{ display: "grid", gap: 8, maxWidth: 560, marginBottom: 18 }} aria-label={t("Add a delegate")}>
              <ColleaguePicker value={who} onChange={setWho} onPick={(p) => setWho(p.address)} />
              <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                <LevelSelects read={read} send={send} onChange={(r, s) => { setRead(r); setSend(s); }} />
                <button className="btn btn-primary" disabled={busy || !who.trim()}>{t("Add")}</button>
              </div>
              <div className="muted" style={{ fontSize: 12 }} aria-live="polite">{t(READ_HELP[read])} {t(SEND_HELP[send])}</div>
            </form>
          )}
          <h3 style={{ fontSize: 14, margin: "0 0 8px" }}>{t("People who can use your mailbox")}</h3>
          {data.delegates.length === 0 ? <div className="muted">{t("Nobody yet.")}</div> : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 10, maxWidth: 720 }}>
              {data.delegates.map((d) => (
                <li key={d.userId} className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                    <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}{!d.active && <span className="muted"> · {t("Suspended")}</span>}</div>
                    <div className="muted" style={{ fontSize: 12 }}>{d.email}</div>
                  </div>
                  {d.managedByAdmin ? (
                    <div className="muted" style={{ fontSize: 12 }}>{t(READ_LABEL[d.read])} · {t(SEND_LABEL[d.send])} · {t("Given by your administrator")}</div>
                  ) : (
                    <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                      <LevelSelects name={d.name} read={d.read} send={d.send} disabled={!data.allowed} onChange={(r, s) => void change(d, r, s)} />
                      <button type="button" className="icon-btn sm" title={t("Remove access for {name}", { name: d.name })} aria-label={t("Remove access for {name}", { name: d.name })} onClick={() => void remove(d)}><X size={15} /></button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {mine && mine.length > 0 && (
        <>
          <h3 style={{ fontSize: 14, margin: "22px 0 8px" }}>{t("Mailboxes delegated to you")}</h3>
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 10, maxWidth: 720 }}>
            {mine.map((m) => (
              <li key={m.mailboxId} className="row" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                  <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.ownerName}</div>
                  <div className="muted" style={{ fontSize: 12 }}>{m.address} · {t(READ_LABEL[m.read])} · {t(SEND_LABEL[m.send])}{m.live ? "" : ` · ${t("Paused")}`}</div>
                </div>
                <button type="button" className="btn" onClick={() => void leave(m)}>{t("Give up access")}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
