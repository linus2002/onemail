"use client";
import { useCallback, useEffect, useState } from "react";
import { DoorOpen, Pencil, Plus, Projector } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { askConfirm, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { TableScroll } from "./listTools";
import { t } from "../i18n";
import { EmptyState } from "./EmptyState";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";

type Resource = { id: string; name: string; kind: "room" | "equipment"; capacity: number | null; location: string; description: string; archivedAt: string | null; requiresApproval?: boolean; approverUserIds?: string[] };
type Draft = { id?: string; name: string; kind: "room" | "equipment"; capacity: string; location: string; description: string; requiresApproval: boolean; approverUserIds: string[] };
const I = { size: 16, strokeWidth: 1.6 } as const;

/** Admin console → Rooms and equipment: what people can book with their events. */
export function ResourcesSection() {
  const toast = useToast();
  const [list, setList] = useState<Resource[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [editStart, setEditStart] = useState("");
  const startEdit = (d: Draft) => { setEdit(d); setEditStart(snapshot(d)); };
  const [busy, setBusy] = useState(false);
  const people = usePeople();
  const load = useCallback(() => { setError(null); api<Resource[]>("admin/resources").then(setList, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  useAdminDirty(edit !== null && snapshot(edit) !== editStart && !busy);
  if (error && !list) return <LoadError error={error} onRetry={load} />;

  const save = async () => {
    if (!edit) return;
    setBusy(true);
    const body = { name: edit.name, kind: edit.kind, capacity: edit.capacity.trim() ? Number(edit.capacity) : null, location: edit.location, description: edit.description,
      requiresApproval: edit.requiresApproval, approverUserIds: edit.approverUserIds };
    try {
      await api(edit.id ? `admin/resources/${edit.id}` : "admin/resources", { method: edit.id ? "PATCH" : "POST", body });
      toast({ text: t("Saved") });
      setEdit(null);
      load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const active = (list ?? []).filter((r) => !r.archivedAt);

  return (
    <div className="admin-page">
      <h2>{t("Rooms and equipment")}</h2>
      <div className="muted">{t("Meeting rooms and shared equipment people book with their events. A room can't be booked twice for the same time: the event editor shows when it's free.")}</div>
      <div className="row"><button className="btn btn-primary" onClick={() => startEdit({ name: "", kind: "room", capacity: "", location: "", description: "", requiresApproval: false, approverUserIds: [] })}><Plus {...I} />{t("Add room or equipment")}</button></div>
      {list && !active.length && <EmptyState text={t("Nothing yet. Add your meeting rooms, projectors, cars and other things people book.")} />}
      {active.length > 0 && (
        <TableScroll><table className="table">
          <thead><tr><th>{t("Name")}</th><th>{t("Type")}</th><th>{t("Capacity")}</th><th>{t("Location")}</th><th /></tr></thead>
          <tbody>{active.map((r) => (
            <tr key={r.id}>
              <td>{r.kind === "room" ? <DoorOpen {...I} /> : <Projector {...I} />} {r.name}{r.description && <div className="muted" style={{ fontSize: 11.5 }}>{r.description}</div>}
                {r.requiresApproval && <div className="muted" style={{ fontSize: 11.5 }}>{t("Needs approval from {names}", { names: (r.approverUserIds ?? []).map((id) => people.find((p) => p.id === id)?.displayName ?? "?").join(", ") })}</div>}</td>
              <td>{t(r.kind === "room" ? "Room" : "Equipment")}</td>
              <td>{r.capacity ?? "—"}</td>
              <td>{r.location || "—"}</td>
              <td style={{ whiteSpace: "nowrap" }}>
                <button className="icon-btn sm" title={t("Edit")} onClick={() => startEdit({ id: r.id, name: r.name, kind: r.kind, capacity: r.capacity ? String(r.capacity) : "", location: r.location, description: r.description, requiresApproval: Boolean(r.requiresApproval), approverUserIds: r.approverUserIds ?? [] })}><Pencil size={15} /></button>
                <button className="btn btn-ghost btn-danger" onClick={async () => {
                  if (!(await askConfirm(t("Remove {name}? It can't be booked any more; events that already have it keep it.", { name: r.name }), { ok: t("Remove"), danger: true }))) return;
                  try { await api(`admin/resources/${r.id}`, { method: "DELETE" }); toast({ text: t("{name} removed", { name: r.name }) }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
                }}>{t("Remove")}</button>
              </td>
            </tr>
          ))}</tbody>
        </table></TableScroll>
      )}
      {edit && (
        <Modal title={edit.id ? t("Edit {name}", { name: edit.name }) : t("Add room or equipment")} onClose={() => setEdit(null)} dirty={snapshot(edit) !== editStart && !busy}>
          <label className="muted">{t("Name")}<input className="input" autoFocus maxLength={100} value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder={t("For example: Boardroom, Projector 2")} /></label>
          <label className="muted">{t("Type")}
            <select className="input" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value as Draft["kind"] })}>
              <option value="room">{t("Room")}</option><option value="equipment">{t("Equipment")}</option>
            </select>
          </label>
          {edit.kind === "room" && <label className="muted">{t("Capacity (people)")}<input className="input" type="number" min={1} max={10000} value={edit.capacity} onChange={(e) => setEdit({ ...edit, capacity: e.target.value })} /></label>}
          <label className="muted">{t("Location")}<input className="input" maxLength={200} value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} placeholder={t("For example: 3rd floor, east wing")} /></label>
          <label className="muted">{t("Description")}<input className="input" maxLength={1000} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></label>
          <label className="row" style={{ fontSize: 12.5 }}><input type="checkbox" className="check" checked={edit.requiresApproval} onChange={(e) => setEdit({ ...edit, requiresApproval: e.target.checked })} />
            {t("Requires approval: bookings stay tentative until an approver accepts them")}</label>
          {edit.requiresApproval && (
            <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 4 }}>
              <legend className="muted" style={{ fontSize: 11.5 }}>{t("Approvers ({n})", { n: edit.approverUserIds.length })}</legend>
              <PeoplePicker people={people} selected={new Set(people.filter((p) => edit.approverUserIds.includes(p.id)).map((p) => p.mailboxId!))}
                onToggle={(mailboxId) => { const id = people.find((p) => p.mailboxId === mailboxId)?.id; if (id) setEdit({ ...edit, approverUserIds: [...toggleIn(new Set(edit.approverUserIds), id)] }); }} />
            </fieldset>
          )}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button className="btn" onClick={() => setEdit(null)}>{t("Cancel")}</button>
            <button className="btn btn-primary" disabled={busy || !edit.name.trim() || (edit.requiresApproval && !edit.approverUserIds.length)} onClick={() => void save()}>{t("Save")}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
