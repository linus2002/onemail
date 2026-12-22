"use client";
/** Admin → Signatures: organization signature templates with each person's details filled in. */
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bold, Braces, Code2, ImagePlus, Italic, Link2, Palette, Plus, Underline } from "lucide-react";
import { SignatureDesigner } from "./SignatureDesigner";
import { api } from "../api";
import { Modal, useMenu, useToast, LoadingMail } from "../mail/ui";
import { askConfirm, errText } from "../apps/dialogs";
import { t } from "../i18n";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { useUrlParam } from "./urlParam";
import { EmptyState } from "./EmptyState";

const I = { size: 16, strokeWidth: 1.6 } as const;

type Mode = "default" | "auto" | "locked";
type ScopeKind = "org" | "domain" | "group";
interface Template { id: string; name: string; html: string; scopeKind: ScopeKind; scopeIds: string[]; mode: Mode; inReplies: boolean; enabled: boolean; position: number }
type Draft = Omit<Template, "id"> & { id: string | null };

const FIELD_LABELS: [string, string][] = [
  ["name", "Full name"], ["first_name", "First name"], ["last_name", "Last name"], ["job_title", "Job title"], ["department", "Department"],
  ["mobile", "Mobile phone"], ["phone", "Office phone"], ["email", "Email address"], ["company", "Organization name"],
];
const MODE_TEXT: Record<Mode, [string, string]> = {
  default: ["Default signature", "Added when someone starts writing; they can edit it, remove it or pick their own signature instead."],
  auto: ["Always added when sent", "Added to every message when it's sent, from the web and from mail apps. People don't see it while writing."],
  locked: ["Locked", "Shown read-only below the message while writing and added to every message when it's sent, from the web and from mail apps."],
};

/** The starter template, in the admin's language (the {{placeholders}} stay as they are). */
const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const starter = () => `<p style="margin:0">${esc(t("Best regards,"))}</p>
<p style="margin:10px 0 0;font-weight:bold;color:#4b5563">{{name}}</p>
<p style="margin:0;font-weight:bold;color:#4b5563">{{job_title}}</p>
<p style="margin:0;color:#6b7280">{{department}}</p>
<p style="margin:6px 0 0;font-weight:bold;color:#2f6fdf">{{company}}</p>
<p style="margin:6px 0 0;font-weight:bold;color:#4b5563">${esc(t("Mobile:"))} {{mobile}}</p>
<p style="margin:0;color:#4b5563">${esc(t("Office:"))} {{phone}}</p>
<p style="margin:0"><a href="mailto:{{email}}">{{email}}</a></p>`;

/** Images show from the signed-in URL while editing and are stored as cid: references. */
const toDisplay = (html: string) => html.replace(/src="cid:(sigasset-([0-9a-f-]{36})@relaymail)"/gi, (_m, cid: string, id: string) => `src="/api/signature-assets/${id}" data-cid="${cid}"`);
function toStored(html: string): string {
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  tmp.querySelectorAll<HTMLImageElement>("img[data-cid]").forEach((img) => { img.setAttribute("src", `cid:${img.dataset.cid}`); img.removeAttribute("data-cid"); });
  return tmp.innerHTML;
}

export function SignaturesSection() {
  const toast = useToast();
  const [data, setData] = useState<{ templates: Template[]; selfEdit: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The open template is in the URL (&id=<template id> or &id=new), so a refresh or Back keeps the place.
  const [openId, setOpenId] = useUrlParam("id");
  const [domains, setDomains] = useState<{ id: string; name: string }[]>([]);
  const [groups, setGroups] = useState<{ id: string; name: string; address: string }[]>([]);
  const load = useCallback(() => { setError(null); void api<{ templates: Template[]; selfEdit: boolean }>("admin/signatures").then(setData, (e) => setError(errText(e))); }, []);
  useEffect(() => {
    load();
    void api<{ id: string; name: string }[]>("admin/domains").then(setDomains, () => undefined);
    void api<{ id: string; name: string; address: string }[]>("admin/groups").then(setGroups, () => undefined); // needs the Groups permission; without it, group targets aren't offered
  }, [load]);

  const open: Draft | null = openId === "new" ? { id: null, name: "", html: starter(), scopeKind: "org", scopeIds: [], mode: "default", inReplies: true, enabled: true, position: 0 }
    : openId ? data?.templates.find((x) => x.id === openId) ?? null : null;
  const saved = (tpl: Template) => {
    setData((x) => x && { ...x, templates: x.templates.some((y) => y.id === tpl.id) ? x.templates.map((y) => (y.id === tpl.id ? tpl : y)) : [...x.templates, tpl] });
    setOpenId(tpl.id, { replace: true });
  };
  if (open) return <TemplateEditor draft={open} domains={domains} groups={groups} onSaved={saved} onBack={() => { setOpenId(null); load(); }} />;
  if (error) return <div className="admin-page"><h2>{t("Signatures")}</h2><LoadError error={error} onRetry={load} what="the signature templates" /></div>;
  const who = (tpl: Template) => tpl.scopeKind === "org" ? t("Everyone")
    : tpl.scopeKind === "domain" ? tpl.scopeIds.map((id) => domains.find((d) => d.id === id)?.name ?? "?").join(", ")
      : tpl.scopeIds.map((id) => groups.find((g) => g.id === id)?.name ?? t("a group")).join(", ");
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2>{t("Signatures")}</h2>
        <button className="btn btn-primary" onClick={() => setOpenId("new")}><Plus {...I} />{t("Create template")}</button>
      </div>
      <div className="muted">{t("Design one signature for your organization: logo, company details, banner. Fields like {a} and {b} are filled in for each person from their work details. When several templates match someone, a group's template comes first, then a domain's, then the one for everyone.", { a: "{{name}}", b: "{{job_title}}" })}</div>
      {!data ? <LoadingMail /> : (
        <>
          <table className="table">
            <thead><tr><th>{t("Template")}</th><th>{t("Applies to")}</th><th>{t("How it's used")}</th><th /></tr></thead>
            <tbody>
              {data.templates.map((tpl) => (
                <tr key={tpl.id}>
                  <td>{tpl.name}{!tpl.enabled && <span className="tag-pill" style={{ marginLeft: 8 }}>{t("Off")}</span>}</td>
                  <td>{who(tpl)}</td>
                  <td>{t(MODE_TEXT[tpl.mode][0])}{!tpl.inReplies && <span className="muted"> · {t("new messages only")}</span>}</td>
                  <td style={{ width: 1 }}><button className="btn" onClick={() => setOpenId(tpl.id)}>{t("Edit")}</button></td>
                </tr>
              ))}
              {data.templates.length === 0 && <tr><td colSpan={4}><EmptyState compact text={t("No signature templates yet.")} /></td></tr>}
            </tbody>
          </table>
          <label className="row" style={{ marginTop: 16 }}>
            <input type="checkbox" checked={data.selfEdit} onChange={(e) => { const selfEdit = e.target.checked; void api("admin/signatures/settings", { method: "PUT", body: { selfEdit } }).then(() => { setData({ ...data, selfEdit }); toast({ text: t("Saved") }); }, (err) => toast({ text: errText(err), kind: "error" })); }} />
            {t("People can edit their own job title, department and phone numbers (Settings → Signatures)")}
          </label>
          <div className="muted" style={{ fontSize: 12 }}>{t("Administrators can always change them in Users → Edit work details.")}</div>
        </>
      )}
    </div>
  );
}

function TemplateEditor({ draft, domains, groups, onSaved, onBack }: { draft: Draft; domains: { id: string; name: string }[]; groups: { id: string; name: string; address: string }[]; onSaved: (tpl: Template) => void; onBack: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const [d, setD] = useState<Draft>(draft);
  const [htmlMode, setHtmlMode] = useState(false);
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [people, setPeople] = useState<{ id: string; displayName: string; email: string }[]>([]);
  const [previewAs, setPreviewAs] = useState("");
  const editor = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [version, setVersion] = useState(0); // bumps on every edit, to refresh the preview
  /** The designer, open on the signature as it was when opened (a designed one reopens with its design). */
  const [designing, setDesigning] = useState<string | null>(null);
  const applyDesign = async (html: string) => {
    const hasText = htmlMode ? source.trim() !== "" : (editor.current?.textContent ?? "").trim() !== "" || Boolean(editor.current?.querySelector("img"));
    if (hasText && !await askConfirm(t("Replace the current signature with this design?"), { title: t("Use this design"), ok: t("Replace") })) return;
    if (htmlMode) setSource(toStored(html));
    else if (editor.current) editor.current.innerHTML = html;
    setDesigning(null);
    setVersion((v) => v + 1);
  };

  // Filled once: the editor div stays mounted (hidden in HTML mode), so switching modes never loses the text.
  useEffect(() => { if (editor.current) editor.current.innerHTML = toDisplay(draft.html); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void api<{ id: string; displayName: string; email: string; status: string }[]>("admin/users").then((u) => setPeople(u.filter((x) => x.status !== "deleted")), () => undefined); }, []);
  const current = useCallback(() => (htmlMode ? source : toStored(editor.current?.innerHTML ?? "")), [htmlMode, source]);
  useEffect(() => {
    const timer = setTimeout(() => {
      void api<{ html: string }>("admin/signatures/preview", { method: "POST", body: { html: current(), ...(previewAs ? { userId: previewAs } : {}) } }).then((r) => setPreview(r.html), () => undefined);
    }, 350);
    return () => clearTimeout(timer);
  }, [version, previewAs, current]);

  const exec = (cmd: string, value?: string) => { editor.current?.focus(); document.execCommand(cmd, false, value); setVersion((v) => v + 1); };
  const switchMode = () => {
    if (htmlMode) { if (editor.current) editor.current.innerHTML = toDisplay(source); setHtmlMode(false); }
    else { setSource(toStored(editor.current?.innerHTML ?? "")); setHtmlMode(true); }
    setVersion((v) => v + 1);
  };
  const upload = async (f: File) => {
    const form = new FormData(); form.append("file", f);
    try {
      const r = await api<{ cid: string; url: string; filename: string }>("admin/signatures/assets", { method: "POST", form });
      const tag = `<img src="${r.url}" data-cid="${r.cid}" alt="${r.filename.replace(/"/g, "")}" style="max-width:100%">`;
      if (htmlMode) setSource((s) => `${s}\n<img src="cid:${r.cid}" alt="${r.filename.replace(/"/g, "")}" style="max-width:100%">`);
      else exec("insertHTML", tag);
      setVersion((v) => v + 1);
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const bodyOf = (x: Draft) => ({ name: x.name, html: current(), scopeKind: x.scopeKind, scopeIds: x.scopeKind === "org" ? [] : x.scopeIds, mode: x.mode, inReplies: x.inReplies, enabled: x.enabled, position: x.position });
  // What was last saved (or opened), to tell whether leaving would throw edits away.
  const baseline = useRef<string | null>(null);
  useEffect(() => { if (baseline.current === null) baseline.current = JSON.stringify(bodyOf(d)); });
  const isDirty = () => baseline.current !== null && JSON.stringify(bodyOf(d)) !== baseline.current;
  // Switching sections, the browser's Back/Forward (dirty.ts) and closing the tab ask before dropping the edits.
  useAdminDirty(isDirty());
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (isDirty()) e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  });
  const back = async () => {
    if (isDirty() && !await askConfirm(t("You have unsaved changes. Close without saving them?"), { title: "Discard changes?", ok: "Discard changes", danger: true })) return;
    onBack();
  };
  const save = async () => {
    if (!d.name.trim()) { toast({ text: t("Give the template a name"), kind: "error" }); return; }
    setBusy(true);
    try {
      const body = bodyOf(d);
      const saved = await api<Template>(d.id ? `admin/signatures/${d.id}` : "admin/signatures", { method: d.id ? "PUT" : "POST", body });
      setD({ ...saved });
      baseline.current = JSON.stringify(body);
      onSaved(saved);
      toast({ text: t("Signature template saved") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!d.id || !await askConfirm(t("Delete the signature template “{name}”? It stops being added to messages right away.", { name: d.name }), { danger: true, ok: t("Delete") })) return;
    try { await api(`admin/signatures/${d.id}`, { method: "DELETE" }); onBack(); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const toggleId = (id: string) => setD((x) => ({ ...x, scopeIds: x.scopeIds.includes(id) ? x.scopeIds.filter((y) => y !== id) : [...x.scopeIds, id] }));

  return (
    <div className="admin-page sig-admin">
      <div className="row"><button className="btn" onClick={() => void back()}><ArrowLeft {...I} />{t("Signatures")}</button></div>
      <h2>{d.id ? d.name || t("Signature template") : t("New signature template")}</h2>
      <div className="sig-grid">
        <div className="sig-form">
          <label className="field"><span>{t("Name")}</span><input value={d.name} maxLength={100} onChange={(e) => setD({ ...d, name: e.target.value })} placeholder={t("e.g. Company signature")} /></label>

          <div className="field"><span>{t("Signature")}</span>
            <div className="sig-toolbar" role="toolbar" aria-label={t("Formatting")}>
              <button type="button" className="tb" title={t("Bold")} aria-label={t("Bold")} disabled={htmlMode} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("bold")}><Bold {...I} /></button>
              <button type="button" className="tb" title={t("Italic")} aria-label={t("Italic")} disabled={htmlMode} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("italic")}><Italic {...I} /></button>
              <button type="button" className="tb" title={t("Underline")} aria-label={t("Underline")} disabled={htmlMode} onMouseDown={(e) => e.preventDefault()} onClick={() => exec("underline")}><Underline {...I} /></button>
              <label className="tb" title={t("Text color")}><input type="color" disabled={htmlMode} aria-label={t("Text color")} onChange={(e) => exec("foreColor", e.target.value)} /></label>
              <select disabled={htmlMode} value="" aria-label={t("Text size")} onChange={(e) => e.target.value && exec("fontSize", e.target.value)}>
                <option value="">{t("Size")}</option><option value="1">{t("Small")}</option><option value="3">{t("Normal")}</option><option value="4">{t("Large")}</option><option value="5">{t("Larger")}</option>
              </select>
              <button type="button" className="tb" title={t("Link")} aria-label={t("Link")} disabled={htmlMode} onMouseDown={(e) => e.preventDefault()} onClick={() => { const url = window.prompt(t("Link address (https://…)")); if (url && /^(https?:|mailto:|tel:)/i.test(url)) exec("createLink", url); }}><Link2 {...I} /></button>
              <button type="button" className="tb label" onMouseDown={(e) => e.preventDefault()} onClick={(e) => menu.openAt(e.currentTarget, FIELD_LABELS.map(([k, l]) => ({ label: `${t(l)}  {{${k}}}`, onClick: () => { if (htmlMode) { setSource((s) => `${s}{{${k}}}`); setVersion((v) => v + 1); } else exec("insertText", `{{${k}}}`); } })))}><Braces {...I} />{t("Insert field")}</button>
              <button type="button" className="tb label" onClick={() => file.current?.click()}><ImagePlus {...I} />{t("Image")}</button>
              <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
              <button type="button" className="tb label" onClick={() => setDesigning(current())} title={t("Build a branded signature from a layout, your logo and colours")}><Palette {...I} />{t("Design")}</button>
              <span className="tb-spacer" />
              <button type="button" className={`tb label${htmlMode ? " on" : ""}`} onClick={switchMode} title={t("Edit or paste the HTML")}><Code2 {...I} />{t("HTML")}</button>
            </div>
            {htmlMode && <textarea className="sig-source" value={source} spellCheck={false} onChange={(e) => { setSource(e.target.value); setVersion((v) => v + 1); }} aria-label={t("Signature HTML")} />}
            {/* Kept mounted while editing the HTML, so switching back can fill it in. */}
            <div ref={editor} className="sig-editor" style={htmlMode ? { display: "none" } : undefined} contentEditable suppressContentEditableWarning onInput={() => setVersion((v) => v + 1)} aria-label={t("Signature")} role="textbox" aria-multiline="true" />
            <div className="muted" style={{ fontSize: 12 }}>{t("Lines whose fields are all empty for someone are left out (for example “{example}” for a person without a mobile number). Images are sent inside each message, so they show without “display images”.", { example: "Mobile: {{mobile}}" })}</div>
          </div>

          <div className="field"><span>{t("How it's used")}</span>
            {(Object.keys(MODE_TEXT) as Mode[]).map((m) => (
              <label key={m} className="radio-card"><input type="radio" name="sig-mode" checked={d.mode === m} onChange={() => setD({ ...d, mode: m })} /><span><strong>{t(MODE_TEXT[m][0])}</strong><span className="muted">{t(MODE_TEXT[m][1])}</span></span></label>
            ))}
          </div>

          <div className="field"><span>{t("Applies to")}</span>
            <div className="row">
              {([["org", "Everyone"], ["domain", "Some domains"], ["group", "Some groups"]] as [ScopeKind, string][]).map(([k, l]) => (
                <label key={k} className="row"><input type="radio" name="sig-scope" checked={d.scopeKind === k} onChange={() => setD({ ...d, scopeKind: k, scopeIds: [] })} />{t(l)}</label>
              ))}
            </div>
            {d.scopeKind === "domain" && <div className="sig-picks">{domains.map((x) => <label key={x.id} className="row"><input type="checkbox" checked={d.scopeIds.includes(x.id)} onChange={() => toggleId(x.id)} />{x.name}</label>)}</div>}
            {d.scopeKind === "group" && <div className="sig-picks">{groups.length ? groups.map((x) => <label key={x.id} className="row"><input type="checkbox" checked={d.scopeIds.includes(x.id)} onChange={() => toggleId(x.id)} />{x.name} <span className="muted">{x.address}</span></label>) : <span className="muted">{t("No groups you can see.")}</span>}</div>}
          </div>

          <label className="row"><input type="checkbox" checked={d.inReplies} onChange={(e) => setD({ ...d, inReplies: e.target.checked })} />{t("Also in replies and forwards")}</label>
          <label className="row"><input type="checkbox" checked={d.enabled} onChange={(e) => setD({ ...d, enabled: e.target.checked })} />{t("Turned on")}</label>

          <div className="row" style={{ marginTop: 8 }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void save()}>{busy ? t("Saving…") : t("Save")}</button>
            {d.id && <button className="btn btn-danger" onClick={() => void remove()}>{t("Delete")}</button>}
          </div>
        </div>

        <div className="sig-preview">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <strong>{t("Preview")}</strong>
            <select value={previewAs} onChange={(e) => setPreviewAs(e.target.value)} aria-label={t("Preview as")}>
              <option value="">{t("As you")}</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.displayName} ({p.email})</option>)}
            </select>
          </div>
          <div className="sig-preview-mail">
            <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>{t("Hi,")}<br />{t("…the message…")}</div>
            <div dangerouslySetInnerHTML={{ __html: `<br>-- <br>${preview}` }} />
          </div>
        </div>
      </div>
      {menu.node}
      {designing !== null && <SignatureDesigner current={designing} onApply={(html) => void applyDesign(html)} onClose={() => setDesigning(null)} />}
    </div>
  );
}

/** Users → Edit work details: what signature templates fill in for this person. */
export function WorkDetailsModal({ user, onClose, onSaved }: { user: { id: string; displayName: string; jobTitle?: string | null; department?: string | null; mobilePhone?: string | null; officePhone?: string | null }; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [v, setV] = useState({ jobTitle: user.jobTitle ?? "", department: user.department ?? "", mobilePhone: user.mobilePhone ?? "", officePhone: user.officePhone ?? "" });
  const [busy, setBusy] = useState(false);
  const [start] = useState(() => snapshot(v));
  useAdminDirty(snapshot(v) !== start && !busy);
  return (
    <Modal title={t("Work details for {name}", { name: user.displayName })} onClose={onClose} dirty={snapshot(v) !== start && !busy}>
      <form className="stack" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true);
        try { await api(`admin/users/${user.id}`, { method: "PATCH", body: v }); toast({ text: t("Work details saved") }); onSaved(); } catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
      }}>
        <WorkDetailsFields v={v} onChange={setV} />
        <div className="muted" style={{ fontSize: 12 }}>{t("Signature templates fill these in. Leave a field empty to leave its line out.")}</div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button><button className="btn btn-primary" disabled={busy}>{t("Save")}</button></div>
      </form>
    </Modal>
  );
}

export type WorkDetails = { jobTitle: string; department: string; mobilePhone: string; officePhone: string };
export function WorkDetailsFields({ v, onChange, disabled }: { v: WorkDetails; onChange: (v: WorkDetails) => void; disabled?: boolean }) {
  const f = (k: keyof WorkDetails, label: string, max: number, type = "text") => (
    <label className="field"><span>{t(label)}</span><input type={type} value={v[k]} maxLength={max} disabled={disabled} onChange={(e) => onChange({ ...v, [k]: e.target.value })} /></label>
  );
  return <>{f("jobTitle", "Job title", 120)}{f("department", "Department", 120)}{f("mobilePhone", "Mobile phone", 60, "tel")}{f("officePhone", "Office phone", 60, "tel")}</>;
}
