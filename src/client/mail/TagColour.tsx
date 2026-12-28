"use client";
/** Choosing a tag's colour: a few swatches, or a hex colour typed in (checked before it's saved). */
import { useState } from "react";
import { t } from "../i18n";
import { errText } from "../apps/dialogs";
import { Modal } from "./ui";
import { chipText, parseHexColour, TAG_SWATCHES } from "./colour";

export function TagColourModal({ name, initial, onSave, onClose }: { name: string; initial: string; onSave: (colour: string) => Promise<void>; onClose: () => void }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const parsed = parseHexColour(value);
  const save = async (colour: string | null) => {
    if (!colour) { setError(t("Enter a colour like #2563eb or #26e")); return; }
    setBusy(true); setError(null);
    try { await onSave(colour); onClose(); }
    catch (e) { setBusy(false); setError(errText(e)); }
  };
  return (
    <Modal title={t("Tag colour")} onClose={() => { if (!busy) onClose(); }}>
      <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
        {TAG_SWATCHES.map((c) => (
          <button key={c} type="button" className="btn" disabled={busy} aria-label={t("Colour {colour}", { colour: c })} aria-pressed={parsed === c}
            style={{ width: 36, height: 36, padding: 0, borderRadius: "50%", background: c, outline: parsed === c ? "2px solid var(--fg)" : undefined }}
            onClick={() => void save(c)} />
        ))}
      </div>
      <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void save(parsed); }}>
        <label className="muted">{t("Hex colour, e.g. #2563eb")}
          <input className="input" value={value} spellCheck={false} aria-invalid={!parsed} onChange={(e) => { setValue(e.target.value); setError(null); }} />
        </label>
        {parsed && <span><span className="chip" style={{ background: parsed, color: chipText(parsed) }}>{name}</span></span>}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>{t("Cancel")}</button>
          <button className="btn btn-primary" type="submit" disabled={busy || !parsed}>{busy ? t("Saving…") : t("Save")}</button>
        </div>
      </form>
    </Modal>
  );
}
