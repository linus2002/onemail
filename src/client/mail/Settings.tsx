"use client";
import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { api, ApiError } from "../api";
import type { Folder, Preferences, Tag } from "./types";
import { useToast } from "./ui";
import { ExternalAccounts } from "./ExternalAccounts";
import { Forwarding } from "./Forwarding";
import { SendAs } from "./SendAs";
import { LanguageRegion } from "./Region";
import { StorageView } from "./Storage";
import { MailApps } from "./MailApps";
import { fmt as fmtDate, fromInput, toInput } from "../time";

type Section = "appearance" | "region" | "reading" | "compose" | "signatures" | "filters" | "vacation" | "antispam" | "sendas" | "forwarding" | "external" | "mailapps" | "storage" | "security";
const SECTIONS: [Section, string][] = [
  ["appearance", "Appearance & layout"], ["region", "Language & region"], ["reading", "Mail view options"], ["compose", "Compose"], ["signatures", "Signatures"],
  ["filters", "Filters"], ["vacation", "Vacation reply"], ["antispam", "Anti-spam lists"], ["sendas", "Send mail as"], ["forwarding", "Forwarding"], ["external", "External accounts"], ["mailapps", "Mail apps (IMAP, POP)"], ["storage", "Storage"], ["security", "Security & sessions"],
];

interface Props {
  mailboxId: string;
  mailboxAddress: string;
  mailboxName?: string;
  /** Set when the open mailbox is a shared one: its mailbox-level settings affect every member. */
  sharedMailbox?: { displayName: string; canChange: boolean };
  prefs: Preferences;
  folders: Folder[];
  tags: Tag[];
  onPrefs: (p: Preferences) => void;
  /** Open a folder in the mail view, largest messages first. */
  onShowFolder?: (folderId: string) => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="setting"><div>{label}</div><div>{children}</div></div>;
}

function Radio<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
      {options.map(([v, l]) => <label key={String(v)} className="row"><input type="radio" checked={value === v} onChange={() => onChange(v)} />{l}</label>)}
    </div>
  );
}

export function Settings(p: Props) {
  const [section, setSection] = useState<Section>("appearance");
  const toast = useToast();
  const update = async (patch: Record<string, unknown>) => {
    try {
      p.onPrefs(await api<Preferences>("me/preferences", { method: "PATCH", body: patch }));
    } catch (e) {
      toast({ text: (e as Error).message });
    }
  };
  const pr = p.prefs;
  return (
    <div className="settings">
      <aside>{SECTIONS.map(([k, l]) => <button key={k} className={`navitem${section === k ? " active" : ""}`} onClick={() => setSection(k)}>{l}</button>)}</aside>
      <section>
        {p.sharedMailbox && ["filters", "vacation", "antispam", "sendas", "forwarding", "external"].includes(section) && (
          <div className="banner" style={{ marginBottom: 12 }}>
            {section === "external" ? `External accounts can only be connected to your own mailbox. Switch to My mailbox to manage them.`
              : `These settings belong to the shared mailbox ${p.sharedMailbox.displayName} (${p.mailboxAddress}) and apply for everyone who uses it.${p.sharedMailbox.canChange ? "" : " You can view them, but only members who can send from it can change them."}`}
          </div>
        )}
        {section === "appearance" && (
          <>
            <h2>Appearance &amp; layout</h2>
            <Row label="Theme"><Radio value={pr.appearance.theme} options={[["system", "Use system setting"], ["light", "Light"], ["dark", "Night"]]} onChange={(theme) => update({ appearance: { theme } })} /></Row>
            <Row label="Accent colour"><Radio value={pr.appearance.accent} options={[["blue", "Blue"], ["green", "Green"], ["yellow", "Yellow"], ["red", "Red"], ["grey", "Grey"]]} onChange={(accent) => update({ appearance: { accent } })} /></Row>
            <Row label="Message list density"><Radio value={pr.appearance.density} options={[["classic", "Classic"], ["compact", "Compact"], ["super_compact", "Super compact"]]} onChange={(density) => update({ appearance: { density } })} /></Row>
            <Row label="Reading pane"><Radio value={pr.appearance.readingPane} options={[["vertical", "Vertical preview"], ["horizontal", "Horizontal preview"], ["off", "Open in new tab"]]} onChange={(readingPane) => update({ appearance: { readingPane } })} /></Row>
            <Row label="Show messages with"><Radio value={pr.appearance.showSnippet ? "s" : "o"} options={[["s", "Subject and summary"], ["o", "Subject only"]]} onChange={(v) => update({ appearance: { showSnippet: v === "s" } })} /></Row>
            <Row label="Font size"><Radio value={pr.appearance.fontSize} options={[["small", "Small"], ["medium", "Medium"], ["large", "Large"]]} onChange={(fontSize) => update({ appearance: { fontSize } })} /></Row>
            <Row label="Keyboard shortcuts"><label className="row"><input type="checkbox" checked={pr.general.keyboardShortcuts} onChange={(e) => update({ general: { keyboardShortcuts: e.target.checked } })} /> Enabled (press ? in the mail view for the list)</label></Row>
            <Row label="Desktop notifications"><label className="row"><input type="checkbox" checked={pr.general.desktopNotifications} onChange={async (e) => {
              if (e.target.checked && "Notification" in window && (await Notification.requestPermission()) !== "granted") return toast({ text: "Notifications are blocked by the browser" });
              void update({ general: { desktopNotifications: e.target.checked } });
            }} /> Notify me about new mail while this tab is open</label></Row>
          </>
        )}
        {section === "region" && <LanguageRegion prefs={pr} update={update} Row={Row} />}
        {section === "reading" && (
          <>
            <h2>Mail view options</h2>
            <Row label="Mark as read"><Radio value={pr.reading.markRead} options={[["on_open", "When I open the email"], ["after_delay", "After a delay"], ["never", "Never automatically"]]} onChange={(markRead) => update({ reading: { markRead } })} /></Row>
            {pr.reading.markRead === "after_delay" && <Row label="Delay (seconds)"><input className="input" style={{ width: 80 }} type="number" min={1} max={10} value={pr.reading.markReadDelaySeconds} onChange={(e) => update({ reading: { markReadDelaySeconds: Number(e.target.value) } })} /></Row>}
            <Row label="Load external images"><Radio value={pr.reading.remoteImages} options={[["ask", "Ask me"], ["always", "Always"]]} onChange={(remoteImages) => update({ reading: { remoteImages } })} /></Row>
            <Row label="Conversation view"><label className="row"><input type="checkbox" checked={pr.conversation.enabled} onChange={(e) => update({ conversation: { enabled: e.target.checked } })} /> Group emails into conversations</label></Row>
            <Row label="Conversation order"><Radio value={pr.conversation.latestOnTop ? "l" : "o"} options={[["l", "Latest on top"], ["o", "Oldest on top"]]} onChange={(v) => update({ conversation: { latestOnTop: v === "l" } })} /></Row>
            <Row label="Subject-based grouping"><label className="row"><input type="checkbox" checked={pr.conversation.subjectGrouping} onChange={(e) => update({ conversation: { subjectGrouping: e.target.checked } })} /> Also group emails with the same subject (within 30 days)</label></Row>
            <Row label="Snooze presets">
              {pr.snoozePresets.map((s, i) => <div key={i}>{s.label} <span className="muted">({Math.round(s.minutes / 60)} h)</span></div>)}
            </Row>
          </>
        )}
        {section === "compose" && (
          <>
            <h2>Compose</h2>
            <Row label="Default editor"><Radio value={pr.compose.editor} options={[["rich", "Rich text"], ["plain", "Plain text"]]} onChange={(editor) => update({ compose: { editor } })} /></Row>
            <Row label="Undo send"><Radio value={pr.compose.undoSendSeconds} options={[[0, "Off"], [5, "5 s"], [10, "10 s"], [20, "20 s"], [30, "30 s"]]} onChange={(undoSendSeconds) => update({ compose: { undoSendSeconds } })} /></Row>
            <Row label="Default font"><select className="input" style={{ width: 200 }} value={pr.compose.fontFamily} onChange={(e) => update({ compose: { fontFamily: e.target.value } })}>{["Arial", "Verdana", "Georgia", "Times New Roman", "Courier New", "Tahoma"].map((f) => <option key={f}>{f}</option>)}</select></Row>
            <Row label="Default font size"><select className="input" style={{ width: 120 }} value={pr.compose.fontSize} onChange={(e) => update({ compose: { fontSize: e.target.value } })}>{["9pt", "10pt", "11pt", "12pt", "14pt"].map((f) => <option key={f}>{f}</option>)}</select></Row>
            <Row label="Cc / Bcc fields"><label className="row"><input type="checkbox" checked={pr.compose.showCcBcc} onChange={(e) => update({ compose: { showCcBcc: e.target.checked } })} /> Always show</label></Row>
          </>
        )}
        {section === "signatures" && <Signatures address={p.mailboxAddress} />}
        {section === "filters" && <Filters mailboxId={p.mailboxId} folders={p.folders} tags={p.tags} />}
        {section === "vacation" && <Vacation mailboxId={p.mailboxId} />}
        {section === "antispam" && <AntiSpam mailboxId={p.mailboxId} />}
        {section === "sendas" && <SendAs mailboxId={p.mailboxId} defaultName={p.mailboxName ?? ""} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "forwarding" && <Forwarding mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} />}
        {section === "external" && !p.sharedMailbox && <ExternalAccounts mailboxId={p.mailboxId} />}
        {section === "mailapps" && <MailApps />}
        {section === "storage" && <StorageView mailboxId={p.mailboxId} canChange={!p.sharedMailbox || p.sharedMailbox.canChange} onShowFolder={p.onShowFolder} />}
        {section === "security" && <Security />}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- signatures
type Sig = { id: string; name: string; html: string; defaultForNew: string[]; defaultForReply: string[] };
function Signatures({ address }: { address: string }) {
  const [list, setList] = useState<Sig[]>([]);
  const [edit, setEdit] = useState<Partial<Sig> | null>(null);
  const toast = useToast();
  const load = () => api<Sig[]>("signatures").then(setList);
  useEffect(() => { void load(); }, []);
  async function save() {
    if (!edit) return;
    const body = { name: edit.name ?? "", html: edit.html ?? "", defaultForNew: edit.defaultForNew ?? [], defaultForReply: edit.defaultForReply ?? [] };
    try {
      await api(edit.id ? `signatures/${edit.id}` : "signatures", { method: edit.id ? "PUT" : "POST", body });
      setEdit(null);
      await load();
    } catch (e) { toast({ text: (e as Error).message }); }
  }
  return (
    <>
      <h2>Signatures</h2>
      <table className="table"><tbody>
        {list.map((s) => (
          <tr key={s.id}>
            <td><strong>{s.name}</strong><div className="muted" dangerouslySetInnerHTML={{ __html: s.html }} /></td>
            <td className="muted">{s.defaultForNew.includes(address) && "Default for new mail. "}{s.defaultForReply.includes(address) && "Default for replies."}</td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn" onClick={() => setEdit(s)}>Edit</button>{" "}
              <button className="btn btn-danger" onClick={async () => { await api(`signatures/${s.id}`, { method: "DELETE" }); await load(); }}>Delete</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">No signatures yet.</td></tr>}
      </tbody></table>
      {edit ? (
        <div style={{ display: "grid", gap: 8, marginTop: 12 }}>
          <input className="input" placeholder="Signature name" value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <div className="input editor" contentEditable suppressContentEditableWarning style={{ minHeight: 100 }}
            ref={(el) => { if (el && !el.dataset.init) { el.innerHTML = edit.html ?? ""; el.dataset.init = "1"; } }}
            onInput={(e) => setEdit({ ...edit, html: (e.target as HTMLDivElement).innerHTML })} />
          <label className="row"><input type="checkbox" checked={(edit.defaultForNew ?? []).includes(address)} onChange={(e) => setEdit({ ...edit, defaultForNew: e.target.checked ? [address] : [] })} /> Use for new messages from {address}</label>
          <label className="row"><input type="checkbox" checked={(edit.defaultForReply ?? []).includes(address)} onChange={(e) => setEdit({ ...edit, defaultForReply: e.target.checked ? [address] : [] })} /> Use for replies and forwards</label>
          <div className="row"><button className="btn btn-primary" onClick={() => void save()}>Save</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
        </div>
      ) : <button className="btn" style={{ marginTop: 12 }} onClick={() => setEdit({})}>+ New signature</button>}
    </>
  );
}

// ---------------------------------------------------------------- filters
type Cond = { field: string; op: string; value?: string };
type Act = { type: string; [k: string]: unknown };
type FilterRow = { id: string; name: string; direction: "incoming" | "outgoing"; match: "all" | "any" | "always"; conditions: Cond[]; actions: Act[]; stopProcessing: boolean; enabled: boolean; matchCount: number };

const FIELDS: [string, string][] = [["from", "From"], ["to", "To"], ["cc", "Cc"], ["to_cc", "To or Cc"], ["subject", "Subject"], ["content", "Content"], ["sender_domain", "Sender domain"], ["delivered_to", "Delivered to"], ["has_attachment", "Has attachment"], ["attachment_name", "Attachment name"], ["priority", "Priority"]];
const TEXT_OPS: [string, string][] = [["contains", "contains"], ["not_contains", "does not contain"], ["begins_with", "begins with"], ["ends_with", "ends with"], ["is", "is"], ["is_not", "is not"], ["is_empty", "is empty"]];
const opsFor = (field: string): [string, string][] =>
  field === "has_attachment" ? [["is_true", "is true"], ["is_false", "is false"]]
    : field === "priority" ? [["is", "is"], ["is_higher_than", "is higher than"], ["is_lower_than", "is lower than"]]
      : ["to", "cc", "to_cc"].includes(field) ? [...TEXT_OPS, ["only_me", "is only me"]] : TEXT_OPS;
const IN_ACTIONS: [string, string][] = [["move", "Move to folder"], ["tag", "Tag as"], ["flag", "Flag as"], ["mark_read", "Mark as read"], ["archive", "Archive"], ["snooze", "Snooze for (hours)"], ["forward", "Forward to"], ["auto_reply", "Send auto response"], ["delete", "Delete"], ["delete_after", "Delete after (days)"], ["spam", "Move to spam"]];
const OUT_ACTIONS: [string, string][] = [["move", "Move to folder"], ["tag", "Tag as"], ["flag", "Flag as"], ["archive", "Archive"], ["auto_cc", "Auto Cc"], ["auto_bcc", "Auto Bcc"], ["ask_receipt", "Ask receipt"], ["set_priority", "Change priority"]];

function Filters({ mailboxId, folders, tags }: { mailboxId: string; folders: Folder[]; tags: Tag[] }) {
  const [rows, setRows] = useState<FilterRow[]>([]);
  const [dir, setDir] = useState<"incoming" | "outgoing">("incoming");
  const [edit, setEdit] = useState<Omit<FilterRow, "id" | "matchCount"> & { id?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api<FilterRow[]>(`mailboxes/${mailboxId}/filters`).then(setRows);
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = rows.filter((r) => r.direction === dir);
  const custom = folders.filter((f) => !["drafts", "outbox", "templates", "snoozed"].includes(f.kind));

  async function save() {
    if (!edit) return;
    setError(null);
    const actions = edit.actions.map((a) => (a.type === "snooze" ? { type: "snooze", minutes: Math.round(Number(a.hours ?? 1) * 60) } : a.type === "delete_after" ? { type: "delete_after", days: Number(a.days ?? 30) } : a));
    const { id, ...body } = { ...edit, actions, conditions: edit.match === "always" ? [] : edit.conditions };
    try {
      await api(`mailboxes/${mailboxId}/filters${id ? `/${id}` : ""}`, { method: id ? "PUT" : "POST", body });
      setEdit(null);
      await load();
    } catch (e) { setError(e instanceof ApiError ? e.message : String(e)); }
  }
  async function move(idx: number, delta: number) {
    const ids = list.map((r) => r.id);
    const j = idx + delta;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j]!, ids[idx]!];
    await api(`mailboxes/${mailboxId}/filters/reorder`, { body: { ids } });
    await load();
  }
  const setAct = (i: number, patch: Partial<Act>) => edit && setEdit({ ...edit, actions: edit.actions.map((a, k) => (k === i ? { ...a, ...patch } as Act : a)) });
  const setCond = (i: number, patch: Partial<Cond>) => edit && setEdit({ ...edit, conditions: edit.conditions.map((c, k) => (k === i ? { ...c, ...patch } : c)) });

  return (
    <>
      <h2>Filters</h2>
      <div className="row" style={{ marginBottom: 10 }}>
        <Radio value={dir} options={[["incoming", "Incoming"], ["outgoing", "Outgoing"]]} onChange={setDir} />
        <button className="btn" style={{ marginLeft: "auto" }} onClick={() => setEdit({ name: "", direction: dir, match: "all", conditions: [{ field: "from", op: "contains", value: "" }], actions: [{ type: dir === "incoming" ? "move" : "tag" }], stopProcessing: false, enabled: true })}>+ New filter</button>
      </div>
      <p className="muted">Filters run from top to bottom. The first filter that moves, deletes, flags, forwards or marks a message wins; tags accumulate.</p>
      <table className="table"><tbody>
        {list.map((r, i) => (
          <tr key={r.id}>
            <td><input type="checkbox" checked={r.enabled} title="Enabled" onChange={async (e) => { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "PUT", body: { ...r, enabled: e.target.checked } }); await load(); }} /></td>
            <td><strong>{r.name}</strong><div className="muted">{r.match === "always" ? "All messages" : `${r.conditions.length} condition(s), match ${r.match}`} · {r.actions.map((a) => a.type).join(", ")}{r.stopProcessing ? " · stop" : ""}</div></td>
            <td className="muted">{r.matchCount} matches</td>
            <td style={{ whiteSpace: "nowrap" }}>
              <button className="btn btn-ghost" onClick={() => void move(i, -1)} aria-label="Move up"><ArrowUp size={16} /></button>
              <button className="btn btn-ghost" onClick={() => void move(i, 1)} aria-label="Move down"><ArrowDown size={16} /></button>
              <button className="btn" onClick={() => setEdit({ ...r, actions: r.actions.map((a) => (a.type === "snooze" ? { ...a, hours: Number(a.minutes) / 60 } : a)) })}>Edit</button>{" "}
              <button className="btn btn-danger" onClick={async () => { if (confirm(`Delete filter "${r.name}"?`)) { await api(`mailboxes/${mailboxId}/filters/${r.id}`, { method: "DELETE" }); await load(); } }}>Delete</button>
            </td>
          </tr>
        ))}
        {list.length === 0 && <tr><td className="muted">No {dir} filters.</td></tr>}
      </tbody></table>

      {edit && (
        <div style={{ display: "grid", gap: 10, marginTop: 16, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
          <input className="input" placeholder="Filter name" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
          <Radio value={edit.match} options={[["all", "All conditions (AND)"], ["any", "Any condition (OR)"], ["always", "No conditions — all messages"]]} onChange={(match) => setEdit({ ...edit, match })} />
          {edit.match !== "always" && edit.conditions.map((c, i) => (
            <div className="row" key={i}>
              <select className="input" value={c.field} onChange={(e) => setCond(i, { field: e.target.value, op: opsFor(e.target.value)[0]![0] })}>{FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              <select className="input" value={c.op} onChange={(e) => setCond(i, { op: e.target.value })}>{opsFor(c.field).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              {!["is_empty", "only_me", "is_true", "is_false"].includes(c.op) && (c.field === "priority"
                ? <select className="input" value={c.value ?? "normal"} onChange={(e) => setCond(i, { value: e.target.value })}><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>
                : <input className="input" value={c.value ?? ""} onChange={(e) => setCond(i, { value: e.target.value })} />)}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, conditions: edit.conditions.filter((_, k) => k !== i) })} aria-label="Remove condition"><X size={16} /></button>
            </div>
          ))}
          {edit.match !== "always" && <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, conditions: [...edit.conditions, { field: "subject", op: "contains", value: "" }] })}>+ Condition</button>}
          <strong>Then</strong>
          {edit.actions.map((a, i) => (
            <div className="row" key={i}>
              <select className="input" value={a.type} onChange={(e) => setAct(i, { type: e.target.value })}>{(edit.direction === "incoming" ? IN_ACTIONS : OUT_ACTIONS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              {a.type === "move" && <select className="input" value={String(a.folderId ?? "")} onChange={(e) => setAct(i, { folderId: e.target.value })}><option value="">Choose folder…</option>{custom.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>}
              {a.type === "tag" && <select className="input" value={String(a.tagId ?? "")} onChange={(e) => setAct(i, { tagId: e.target.value })}><option value="">Choose tag…</option>{tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
              {a.type === "flag" && <select className="input" value={String(a.flag ?? "")} onChange={(e) => setAct(i, { flag: e.target.value })}><option value="">Choose flag…</option><option value="important">Important</option><option value="info">Info</option><option value="followup">Follow-up</option></select>}
              {a.type === "set_priority" && <select className="input" value={String(a.priority ?? "")} onChange={(e) => setAct(i, { priority: e.target.value })}><option value="">Choose…</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>}
              {a.type === "snooze" && <input className="input" type="number" min={1} value={String(a.hours ?? 1)} onChange={(e) => setAct(i, { hours: e.target.value })} />}
              {a.type === "delete_after" && <input className="input" type="number" min={1} value={String(a.days ?? 30)} onChange={(e) => setAct(i, { days: e.target.value })} />}
              {a.type === "forward" && <input className="input" type="email" placeholder="address@example.com" value={String(a.to ?? "")} onChange={(e) => setAct(i, { to: e.target.value })} />}
              {(a.type === "auto_cc" || a.type === "auto_bcc") && <input className="input" type="email" value={String(a.address ?? "")} onChange={(e) => setAct(i, { address: e.target.value })} />}
              {a.type === "auto_reply" && <><input className="input" placeholder="Subject" value={String(a.subject ?? "")} onChange={(e) => setAct(i, { subject: e.target.value })} /><input className="input" placeholder="Message" value={String(a.body ?? "")} onChange={(e) => setAct(i, { body: e.target.value })} /></>}
              <button className="btn btn-ghost" onClick={() => setEdit({ ...edit, actions: edit.actions.filter((_, k) => k !== i) })} aria-label="Remove action"><X size={16} /></button>
            </div>
          ))}
          <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEdit({ ...edit, actions: [...edit.actions, { type: "mark_read" }] })}>+ Action</button>
          <label className="row"><input type="checkbox" checked={edit.stopProcessing} onChange={(e) => setEdit({ ...edit, stopProcessing: e.target.checked })} /> Do not process other filters when this one matches</label>
          {error && <div className="error">{error}</div>}
          <div className="row"><button className="btn btn-primary" onClick={() => void save()}>Save filter</button><button className="btn" onClick={() => setEdit(null)}>Cancel</button></div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- vacation
type Vac = { enabled: boolean; startsAt: string | null; endsAt: string | null; subject: string; body: string; externalBody: string | null; replyToOrg: boolean; replyToExternal: boolean; externalScope: "all" | "contacts" | "non_contacts"; intervalDays: number; directOnly: boolean };
const toLocal = (iso: string | null) => (iso ? toInput(iso) : ""); // shown and read in the chosen time zone
function Vacation({ mailboxId }: { mailboxId: string }) {
  const [v, setV] = useState<Vac | null>(null);
  const toast = useToast();
  useEffect(() => {
    api<Vac | null>(`mailboxes/${mailboxId}/vacation`).then((r) => setV(r ?? { enabled: false, startsAt: null, endsAt: null, subject: "Out of office", body: "", externalBody: null, replyToOrg: true, replyToExternal: true, externalScope: "all", intervalDays: 0, directOnly: false }));
  }, [mailboxId]);
  if (!v) return <div className="muted">Loading…</div>;
  const save = async () => {
    try { await api(`mailboxes/${mailboxId}/vacation`, { method: "PUT", body: v }); toast({ text: "Vacation reply saved" }); } catch (e) { toast({ text: (e as Error).message }); }
  };
  return (
    <>
      <h2>Vacation reply</h2>
      <Row label="Status"><label className="row"><input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Send automatic replies</label></Row>
      <Row label="From"><input className="input" type="datetime-local" value={toLocal(v.startsAt)} onChange={(e) => setV({ ...v, startsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="Until"><input className="input" type="datetime-local" value={toLocal(v.endsAt)} onChange={(e) => setV({ ...v, endsAt: e.target.value ? fromInput(e.target.value)?.toISOString() ?? null : null })} /></Row>
      <Row label="Subject"><input className="input" value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></Row>
      <Row label="Message"><textarea className="input" rows={6} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} /></Row>
      <Row label="Reply to">
        <label className="row"><input type="checkbox" checked={v.replyToOrg} onChange={(e) => setV({ ...v, replyToOrg: e.target.checked })} /> People in my organization</label>
        <label className="row"><input type="checkbox" checked={v.replyToExternal} onChange={(e) => setV({ ...v, replyToExternal: e.target.checked })} /> External senders</label>
        {v.replyToExternal && <Radio value={v.externalScope} options={[["all", "All external"], ["contacts", "Only my contacts"], ["non_contacts", "Not in my contacts"]]} onChange={(externalScope) => setV({ ...v, externalScope })} />}
      </Row>
      {v.replyToExternal && <Row label="Different message for external senders"><textarea className="input" rows={4} placeholder="Leave empty to use the same message" value={v.externalBody ?? ""} onChange={(e) => setV({ ...v, externalBody: e.target.value || null })} /></Row>}
      <Row label="Reply interval"><Radio value={v.intervalDays === 0 ? 0 : 1} options={[[0, "One reply per sender for the whole period"], [1, "Every N days"]]} onChange={(x) => setV({ ...v, intervalDays: x === 0 ? 0 : Math.max(1, v.intervalDays) })} />
        {v.intervalDays > 0 && <input className="input" style={{ width: 80, marginTop: 6 }} type="number" min={1} max={30} value={v.intervalDays} onChange={(e) => setV({ ...v, intervalDays: Number(e.target.value) })} />}</Row>
      <Row label="Only direct mail"><label className="row"><input type="checkbox" checked={v.directOnly} onChange={(e) => setV({ ...v, directOnly: e.target.checked })} /> Reply only when I am in the To field</label></Row>
      <button className="btn btn-primary" style={{ marginTop: 12 }} onClick={() => void save()}>Save</button>
    </>
  );
}

// ---------------------------------------------------------------- anti-spam
function AntiSpam({ mailboxId }: { mailboxId: string }) {
  const [rows, setRows] = useState<{ id: string; listType: string; value: string }[]>([]);
  const [value, setValue] = useState("");
  const [type, setType] = useState("block");
  const toast = useToast();
  const load = () => api<typeof rows>(`mailboxes/${mailboxId}/sender-lists`).then(setRows);
  useEffect(() => { void load(); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  const labels: Record<string, string> = { allow: "Allowlist (never spam)", block: "Blocklist (to Spam)", trusted: "Trusted (skip all checks)", reject: "Rejected (bounce)" };
  return (
    <>
      <h2>Anti-spam lists</h2>
      <form className="row" onSubmit={async (e) => {
        e.preventDefault();
        try { await api(`mailboxes/${mailboxId}/sender-lists`, { body: { listType: type, value } }); setValue(""); await load(); } catch (err) { toast({ text: (err as Error).message }); }
      }}>
        <select className="input" style={{ width: 230 }} value={type} onChange={(e) => setType(e.target.value)}>{Object.entries(labels).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <input className="input" placeholder="name@example.com or @example.com" value={value} onChange={(e) => setValue(e.target.value)} />
        <button className="btn btn-primary">Add</button>
      </form>
      {Object.entries(labels).map(([k, l]) => (
        <div key={k} style={{ marginTop: 14 }}>
          <strong>{l}</strong>
          {rows.filter((r) => r.listType === k).map((r) => (
            <div key={r.id} className="row" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--border)", padding: "4px 0" }}>
              {r.value}<button className="btn btn-ghost" onClick={async () => { await api(`mailboxes/${mailboxId}/sender-lists/${r.id}`, { method: "DELETE" }); await load(); }}>Remove</button>
            </div>
          ))}
          {rows.every((r) => r.listType !== k) && <div className="muted">Empty</div>}
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------- security
function RecoveryEmail() {
  const toast = useToast();
  const [s, setS] = useState<{ email: string | null; verified: boolean } | null>(null);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const load = () => { void api<{ email: string | null; verified: boolean }>("me/recovery-email").then(setS); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } finally { setBusy(false); }
  };
  if (!s) return null;
  return (
    <Row label="Recovery email">
      <div style={{ display: "grid", gap: 6, maxWidth: 380 }}>
        {!editing && (s.email ? (
          <>
            <div>{s.email} <span className={`att-status ${s.verified ? "accepted" : "tentative"}`}>{s.verified ? "Confirmed" : "Waiting for confirmation"}</span></div>
            {!s.verified && <div className="muted" style={{ fontSize: 11.5 }}>Open the link we emailed to this address. Until then it can&apos;t be used to reset your password.</div>}
            <div className="row">
              {!s.verified && <button className="btn" disabled={busy} onClick={() => void run(() => api("me/recovery-email/resend", { method: "POST" }), `Sent a new link to ${s.email}`)}>Resend link</button>}
              <button className="btn" onClick={() => { setF({ email: "", password: "" }); setEditing(true); }}>Change</button>
              <button className="btn" onClick={() => { const password = prompt("Enter your current password to remove the recovery email"); if (password) void run(() => api("me/recovery-email", { method: "DELETE", body: { password } }), "Recovery email removed"); }}>Remove</button>
            </div>
          </>
        ) : (
          <>
            <div className="muted" style={{ fontSize: 11.5 }}>Add a personal address outside this account. If you forget your password, we&apos;ll send a reset link there.</div>
            <button className="btn" style={{ justifySelf: "start" }} onClick={() => setEditing(true)}>Add recovery email</button>
          </>
        ))}
        {editing && (
          <form style={{ display: "grid", gap: 6 }} onSubmit={(e) => { e.preventDefault(); void run(async () => { await api("me/recovery-email", { method: "PUT", body: f }); setEditing(false); }, `We sent a confirmation link to ${f.email}`); }}>
            <input className="input" type="email" required placeholder="name@personal-email.com" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoFocus />
            <input className="input" type="password" required placeholder="Current password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
            <div className="row"><button className="btn btn-primary" disabled={busy}>Send confirmation link</button><button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        )}
      </div>
    </Row>
  );
}

function Security() {
  const toast = useToast();
  const [sessions, setSessions] = useState<{ current: string; sessions: { id: string; ip: string | null; userAgent: string | null; createdAt: string; lastSeenAt: string }[] } | null>(null);
  const [history, setHistory] = useState<{ id: string; success: boolean; reason: string | null; ip: string | null; createdAt: string }[]>([]);
  const [pw, setPw] = useState({ current: "", next: "" });
  const [mfa, setMfa] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const load = () => { void api<typeof sessions>("me/sessions").then(setSessions); void api<typeof history>("me/login-history").then(setHistory); };
  useEffect(load, []);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: (e as Error).message }); } };
  return (
    <>
      <h2>Security &amp; sessions</h2>
      <Row label="Change password">
        <div style={{ display: "grid", gap: 6, maxWidth: 320 }}>
          <input className="input" type="password" placeholder="Current password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
          <input className="input" type="password" placeholder="New password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
          <button className="btn" onClick={() => void run(async () => { await api("me/password", { body: pw }); setPw({ current: "", next: "" }); }, "Password changed. Other devices were signed out.")}>Update password</button>
        </div>
      </Row>
      <RecoveryEmail />
      <Row label="Two-factor authentication">
        {mfa ? (
          <div style={{ display: "grid", gap: 6, maxWidth: 420 }}>
            <div>Add this key to your authenticator app, then enter the 6-digit code:</div>
            <code style={{ wordBreak: "break-all" }}>{mfa.secret}</code>
            <a href={mfa.uri}>Open in authenticator app</a>
            <input className="input" inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" />
            <button className="btn btn-primary" onClick={() => void run(async () => { await api("me/mfa/confirm", { body: { code } }); setMfa(null); setCode(""); }, "Two-factor authentication enabled")}>Confirm</button>
          </div>
        ) : (
          <div className="row">
            <button className="btn" onClick={() => void api<{ secret: string; uri: string }>("me/mfa/setup", { method: "POST" }).then(setMfa, (e: Error) => toast({ text: e.message }))}>Set up authenticator app</button>
            <button className="btn btn-danger" onClick={() => { const password = prompt("Enter your password to disable two-factor authentication"); if (password) void run(() => api("me/mfa/disable", { body: { password } }), "Two-factor authentication disabled"); }}>Disable</button>
          </div>
        )}
      </Row>
      <h3 style={{ marginTop: 20 }}>Active sessions</h3>
      <table className="table"><tbody>
        {sessions?.sessions.map((s) => (
          <tr key={s.id}>
            <td>{s.userAgent?.slice(0, 80) ?? "Unknown device"}<div className="muted">{s.ip ?? "unknown IP"} · signed in {fmtDate(s.createdAt)} · last active {fmtDate(s.lastSeenAt)}</div></td>
            <td>{s.id === sessions.current ? <span className="muted">This device</span> : <button className="btn" onClick={() => void run(() => api(`me/sessions/${s.id}`, { method: "DELETE" }), "Session signed out")}>Sign out</button>}</td>
          </tr>
        ))}
      </tbody></table>
      <h3 style={{ marginTop: 20 }}>Sign-in activity</h3>
      <table className="table"><tbody>
        {history.map((h) => <tr key={h.id}><td>{fmtDate(h.createdAt)}</td><td>{h.ip ?? "—"}</td><td className={h.success ? undefined : "error"}>{h.success ? "Success" : `Failed (${h.reason ?? "unknown"})`}</td></tr>)}
      </tbody></table>
    </>
  );
}
