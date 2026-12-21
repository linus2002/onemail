"use client";
/**
 * Admin → Signatures → Design: builds a branded signature (logo or wordmark, brand colours, company details and
 * each person's {{fields}}) as email-safe table HTML, which then goes into the template editor to be adjusted.
 */
import { useRef, useState } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";

export type Layout = "side" | "stacked" | "simple";
export type DesignField = "name" | "job_title" | "department" | "company" | "mobile" | "phone" | "email";
export interface Design {
  layout: Layout;
  /** An uploaded image: shown from `url` while editing, stored as `cid:` (see Signatures.tsx toStored). */
  logo: { url: string; cid: string; alt: string } | null;
  /** Without an image, the company's name as a wordmark: the first part in the second colour, the rest in the main colour. */
  wordmark: [string, string];
  tagline: string;
  website: string;
  /** A last line such as the regions served or a slogan. */
  footer: string;
  primary: string;
  secondary: string;
  fields: DesignField[];
  font: string;
}

export const DEFAULT_DESIGN: Design = {
  layout: "side", logo: null, wordmark: ["", ""], tagline: "", website: "", footer: "",
  primary: "#1e9bd7", secondary: "#5aa63c", fields: ["name", "job_title", "company", "mobile", "email"], font: "Arial, Helvetica, sans-serif",
};

const FONTS = ["Arial, Helvetica, sans-serif", "Verdana, Geneva, sans-serif", "Tahoma, Geneva, sans-serif", "Georgia, serif", "'Trebuchet MS', sans-serif"];
const FIELD_TEXT: [DesignField, string][] = [
  ["name", "Full name"], ["job_title", "Job title"], ["department", "Department"], ["company", "Organization name"],
  ["mobile", "Mobile phone"], ["phone", "Office phone"], ["email", "Email address"],
];
const LAYOUTS: [Layout, string, string][] = [
  ["side", "Logo beside", "Logo on the left, a coloured line, details on the right."],
  ["stacked", "Logo above", "Logo on top, details underneath."],
  ["simple", "Text only", "Details with a coloured line, no logo."],
];

const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colour = (c: string, fallback: string) => (/^#[0-9a-f]{6}$/i.test(c) ? c : fallback);
/** "www.example.com" → link https://www.example.com, shown without the scheme. Anything that isn't a web address is left out. */
export function websiteLink(raw: string): { href: string; text: string } | null {
  const v = raw.trim();
  if (!v) return null;
  const href = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(href);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) return null;
    return { href: u.href, text: v.replace(/^https?:\/\//i, "").replace(/\/$/, "") };
  } catch { return null; }
}

/** The signature as HTML. Each detail is its own line, so a line whose field is empty for someone is left out when sent. */
export function designSignature(d: Design): string {
  const primary = colour(d.primary, DEFAULT_DESIGN.primary), secondary = colour(d.secondary, DEFAULT_DESIGN.secondary);
  const font = FONTS.includes(d.font) ? d.font : DEFAULT_DESIGN.font;
  const has = (f: DesignField) => d.fields.includes(f);
  const line = (html: string, style = "") => `<div style="margin:0${style ? `;${style}` : ""}">${html}</div>`;

  const details: string[] = [];
  if (has("name")) details.push(line("{{name}}", `font-size:18px;font-weight:bold;color:${primary}`));
  if (has("job_title")) details.push(line("{{job_title}}", `font-weight:bold;color:${secondary}`));
  if (has("department")) details.push(line("{{department}}", "color:#555555"));
  if (has("company")) details.push(line("{{company}}", "color:#333333"));
  if (has("mobile")) details.push(line(`${esc(t("Mobile:"))} {{mobile}}`, "color:#555555"));
  if (has("phone")) details.push(line(`${esc(t("Office:"))} {{phone}}`, "color:#555555"));
  const site = websiteLink(d.website);
  const siteHtml = site ? `<a href="${esc(site.href)}" style="color:${primary};font-weight:bold;text-decoration:none">${esc(site.text)}</a>` : "";
  if (has("email")) details.push(line(`<a href="mailto:{{email}}" style="color:#555555;text-decoration:none">{{email}}</a>${siteHtml ? ` <span style="color:#999999">|</span> ${siteHtml}` : ""}`));
  else if (siteHtml) details.push(line(siteHtml));
  if (d.footer.trim()) details.push(line(esc(d.footer.trim()), `margin-top:6px;font-weight:bold;color:${secondary}`));

  const tagline = d.tagline.trim() ? `<div style="margin:2px 0 0;font-size:12px;color:${primary}">${esc(d.tagline.trim())}</div>` : "";
  const [w1, w2] = [d.wordmark[0].trim(), d.wordmark[1].trim()];
  const logo = d.logo
    ? `<img src="${esc(d.logo.url)}"${d.logo.cid ? ` data-cid="${esc(d.logo.cid)}"` : ""} alt="${esc(d.logo.alt)}" style="max-width:170px;height:auto;display:block">${tagline}`
    : w1 || w2
      ? `<div style="margin:0;font-size:30px;font-weight:bold;line-height:1.1;letter-spacing:-0.5px"><span style="color:${secondary}">${esc(w1)}</span><span style="color:${primary}">${esc(w2)}</span></div>${tagline}`
      : tagline;

  const table = (rows: string) => `<table cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-family:${font};font-size:13px;line-height:1.5;color:#333333">${rows}</table>`;
  const body = details.join("");
  if (d.layout === "simple" || !logo) {
    return table(`<tr><td style="vertical-align:top;padding:0 0 0 14px;border-left:3px solid ${secondary}">${body}</td></tr>`);
  }
  if (d.layout === "stacked") {
    return table(`<tr><td style="padding:0 0 10px">${logo}</td></tr><tr><td style="padding:10px 0 0;border-top:2px solid ${secondary}">${body}</td></tr>`);
  }
  return table(`<tr><td style="vertical-align:middle;padding:0 18px 0 0">${logo}</td><td style="vertical-align:middle;padding:2px 0 2px 18px;border-left:3px solid ${secondary}">${body}</td></tr>`);
}

/**
 * A design with one person's own details put in (personal signatures aren't filled in when sent): a line whose
 * details are all empty is left out, as organization templates do.
 */
export function fillDesign(html: string, values: Partial<Record<DesignField, string>>): string {
  const val = (f: string) => (values[f as DesignField] ?? "").trim();
  const out = html.replace(/<div style="[^"]*">(?:(?!<div)[\s\S])*?<\/div>/g, (line) => {
    const fields = [...line.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => m[1]!);
    return fields.length && fields.every((f) => !val(f)) ? "" : line;
  });
  return out.replace(/\{\{([a-z_]+)\}\}/g, (_m, f: string) => esc(val(f)));
}

/** An image address recipients can load: https only (an http logo is blocked by many mail apps). */
const logoUrl = (raw: string) => { try { const u = new URL(raw.trim()); return u.protocol === "https:" ? u.href : null; } catch { return null; } };

export function SignatureDesigner({ onApply, onClose, personal }: {
  onApply: (html: string) => void; onClose: () => void;
  /** Settings → Signatures: the person's own details go in, and the logo is an image address (no upload). */
  personal?: Partial<Record<DesignField, string>>;
}) {
  const toast = useToast();
  const [d, setD] = useState<Design>(DEFAULT_DESIGN);
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const set = <K extends keyof Design>(k: K, v: Design[K]) => setD((x) => ({ ...x, [k]: v }));
  const upload = async (f: File) => {
    const form = new FormData(); form.append("file", f);
    setUploading(true);
    try {
      const r = await api<{ cid: string; url: string; filename: string }>("admin/signatures/assets", { method: "POST", form });
      set("logo", { url: r.url, cid: r.cid, alt: r.filename.replace(/\.[a-z0-9]+$/i, "") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setUploading(false); }
  };
  const [logoAddress, setLogoAddress] = useState("");
  const badLogo = logoAddress.trim() !== "" && !logoUrl(logoAddress);
  const design = personal ? { ...d, logo: logoUrl(logoAddress) ? { url: logoUrl(logoAddress)!, cid: "", alt: personal.company || "Logo" } : null } : d;
  const html = personal ? fillDesign(designSignature(design), personal) : designSignature(design);
  const badSite = d.website.trim() !== "" && !websiteLink(d.website);

  return (
    <Modal title={t("Design a signature")} onClose={onClose} dirty={d !== DEFAULT_DESIGN || logoAddress !== ""}>
      <div className="sig-designer">
        <div className="sig-designer-form">
          <div className="field"><span>{t("Layout")}</span>
            <div className="sig-layouts" role="radiogroup" aria-label={t("Layout")}>
              {LAYOUTS.map(([k, label, help]) => (
                <label key={k} className={`radio-card${d.layout === k ? " on" : ""}`}>
                  <input type="radio" name="sig-layout" checked={d.layout === k} onChange={() => set("layout", k)} />
                  <span><strong>{t(label)}</strong><span className="muted">{t(help)}</span></span>
                </label>
              ))}
            </div>
          </div>

          {d.layout !== "simple" && personal && (
            <div className="field"><span>{t("Logo")}</span>
              <input value={logoAddress} maxLength={500} onChange={(e) => setLogoAddress(e.target.value)} placeholder="https://www.example.com/logo.png" aria-label={t("Logo image address")} aria-invalid={badLogo || undefined} />
              {badLogo
                ? <span className="error" style={{ fontSize: 12 }}>{t("Use an image address that starts with https://.")}</span>
                : <span className="muted" style={{ fontSize: 12 }}>{t("The address of your company's logo image, for example from its website. Leave it empty to use a wordmark:")}</span>}
              {!logoUrl(logoAddress) && (
                <div className="row">
                  <input value={d.wordmark[0]} maxLength={30} onChange={(e) => set("wordmark", [e.target.value, d.wordmark[1]])} placeholder={t("First part")} aria-label={t("Wordmark, first part")} />
                  <input value={d.wordmark[1]} maxLength={30} onChange={(e) => set("wordmark", [d.wordmark[0], e.target.value])} placeholder={t("Second part")} aria-label={t("Wordmark, second part")} />
                </div>
              )}
            </div>
          )}
          {d.layout !== "simple" && !personal && (
            <div className="field"><span>{t("Logo")}</span>
              {d.logo ? (
                <div className="row">
                  {/* eslint-disable-next-line @next/next/no-img-element -- the signed-in signature image, served by the API; nothing to optimize */}
                  <img src={d.logo.url} alt="" style={{ maxHeight: 40, maxWidth: 140 }} />
                  <button type="button" className="btn" onClick={() => file.current?.click()} disabled={uploading}><ImagePlus size={16} />{t("Replace")}</button>
                  <button type="button" className="btn btn-ghost" onClick={() => set("logo", null)} aria-label={t("Remove logo")} title={t("Remove logo")}><Trash2 size={16} /></button>
                </div>
              ) : (
                <>
                  <button type="button" className="btn" onClick={() => file.current?.click()} disabled={uploading}><ImagePlus size={16} />{uploading ? t("Uploading…") : t("Upload logo")}</button>
                  <div className="muted" style={{ fontSize: 12 }}>{t("Or type the company name as a wordmark in two colours:")}</div>
                  <div className="row">
                    <input value={d.wordmark[0]} maxLength={30} onChange={(e) => set("wordmark", [e.target.value, d.wordmark[1]])} placeholder={t("First part")} aria-label={t("Wordmark, first part")} />
                    <input value={d.wordmark[1]} maxLength={30} onChange={(e) => set("wordmark", [d.wordmark[0], e.target.value])} placeholder={t("Second part")} aria-label={t("Wordmark, second part")} />
                  </div>
                </>
              )}
              <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
            </div>
          )}

          {d.layout !== "simple" && <label className="field"><span>{t("Tagline")}</span><input value={d.tagline} maxLength={80} onChange={(e) => set("tagline", e.target.value)} placeholder={t("e.g. Your compassionate health ally")} /></label>}

          <div className="row" style={{ gap: 16 }}>
            <label className="field"><span>{t("Main colour")}</span><input type="color" value={d.primary} onChange={(e) => set("primary", e.target.value)} /></label>
            <label className="field"><span>{t("Second colour")}</span><input type="color" value={d.secondary} onChange={(e) => set("secondary", e.target.value)} /></label>
            <label className="field"><span>{t("Font")}</span>
              <select value={d.font} onChange={(e) => set("font", e.target.value)}>{FONTS.map((f) => <option key={f} value={f}>{f.split(",")[0]!.replace(/'/g, "")}</option>)}</select>
            </label>
          </div>

          <div className="field"><span>{t("Details for each person")}</span>
            <div className="sig-picks">
              {FIELD_TEXT.map(([k, label]) => (
                <label key={k} className="row"><input type="checkbox" checked={d.fields.includes(k)} onChange={(e) => set("fields", e.target.checked ? FIELD_TEXT.map(([f]) => f).filter((f) => f === k || d.fields.includes(f)) : d.fields.filter((f) => f !== k))} />{t(label)} <span className="muted">{personal ? personal[k] || t("(not set)") : `{{${k}}}`}</span></label>
              ))}
            </div>
          </div>

          <label className="field"><span>{t("Website")}</span><input value={d.website} maxLength={200} onChange={(e) => set("website", e.target.value)} placeholder="www.example.com" aria-invalid={badSite || undefined} />
            {badSite && <span className="error" style={{ fontSize: 12 }}>{t("Enter a web address such as www.example.com.")}</span>}</label>
          <label className="field"><span>{t("Last line")}</span><input value={d.footer} maxLength={120} onChange={(e) => set("footer", e.target.value)} placeholder={t("e.g. Asia · Oceania · Latin America")} /></label>
        </div>

        <div className="sig-designer-preview">
          <strong>{t("Preview")}</strong>
          {/* Built from escaped values only (designSignature), with our own uploaded image. */}
          <div className="sig-preview-mail" dangerouslySetInnerHTML={{ __html: html }} />
          <div className="muted" style={{ fontSize: 12 }}>{personal ? t("You can still change any text after using the design.") : t("Fields such as {field} are filled in for each person when they write.", { field: "{{name}}" })}</div>
        </div>
      </div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
        <button type="button" className="btn btn-primary" disabled={badSite || badLogo} onClick={() => onApply(html)}>{t("Use this design")}</button>
      </div>
    </Modal>
  );
}
