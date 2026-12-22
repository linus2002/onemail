"use client";
/**
 * Admin → Signatures → Design: builds a branded signature (logo or wordmark, brand colours, company details and
 * each person's {{fields}}) as email-safe table HTML, which then goes into the template editor to be adjusted.
 */
import { useEffect, useRef, useState } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { fillTemplate } from "../../lib/signature-fill";

export type Layout = "side" | "stacked" | "simple";
export type DesignField = "name" | "job_title" | "department" | "company" | "mobile" | "phone" | "email";
export interface Design {
  layout: Layout;
  /**
   * An uploaded image: shown from `url` while editing, stored as `cid:` (see Signatures.tsx toStored). width/height are
   * the size it is shown at (at most LOGO_MAX wide), from the image's own size: Outlook for Windows ignores max-width.
   */
  logo: { url: string; cid: string; alt: string; width?: number; height?: number } | null;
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

/** The widest a logo is shown, in pixels. */
export const LOGO_MAX = 170;
/** The size to show an image of this natural size at: scaled down (never up) to LOGO_MAX wide. */
export function fitLogo(w: number, h: number): { width: number; height: number } {
  const k = Math.min(1, LOGO_MAX / w);
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}
const imageSize = (src: string) => new Promise<{ width: number; height: number } | null>((done) => {
  const img = new Image();
  img.onload = () => done(img.naturalWidth && img.naturalHeight ? fitLogo(img.naturalWidth, img.naturalHeight) : null);
  img.onerror = () => done(null);
  img.src = src;
});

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

/**
 * The signature as HTML. Each detail is its own line, so a line whose field is empty for someone is left out when sent.
 * Labels ("Mobile:") are in the interface language only for a personal signature (`localized`): an organization
 * template goes into everyone's mail, so the administrator's interface language mustn't decide it.
 */
export function designSignature(d: Design, opts: { localized?: boolean } = {}): string {
  const primary = colour(d.primary, DEFAULT_DESIGN.primary), secondary = colour(d.secondary, DEFAULT_DESIGN.secondary);
  const font = FONTS.includes(d.font) ? d.font : DEFAULT_DESIGN.font;
  const has = (f: DesignField) => d.fields.includes(f);
  const line = (html: string, style = "") => `<div style="margin:0${style ? `;${style}` : ""}">${html}</div>`;

  const details: string[] = [];
  if (has("name")) details.push(line("{{name}}", `font-size:18px;font-weight:bold;color:${primary}`));
  if (has("job_title")) details.push(line("{{job_title}}", `font-weight:bold;color:${secondary}`));
  if (has("department")) details.push(line("{{department}}", "color:#555555"));
  if (has("company")) details.push(line("{{company}}", "color:#333333"));
  if (has("mobile")) details.push(line(`${esc(opts.localized ? t("Mobile:") : "Mobile:")} {{mobile}}`, "color:#555555"));
  if (has("phone")) details.push(line(`${esc(opts.localized ? t("Office:") : "Office:")} {{phone}}`, "color:#555555"));
  const site = websiteLink(d.website);
  const siteHtml = site ? `<a href="${esc(site.href)}" style="color:${primary};font-weight:bold;text-decoration:none">${esc(site.text)}</a>` : "";
  if (has("email")) details.push(line(`<a href="mailto:{{email}}" style="color:#555555;text-decoration:none">{{email}}</a>${siteHtml ? ` <span style="color:#999999">|</span> ${siteHtml}` : ""}`));
  else if (siteHtml) details.push(line(siteHtml));
  if (d.footer.trim()) details.push(line(esc(d.footer.trim()), `margin-top:6px;font-weight:bold;color:${secondary}`));

  const tagline = d.tagline.trim() ? `<div style="margin:2px 0 0;font-size:12px;color:${primary}">${esc(d.tagline.trim())}</div>` : "";
  const [w1, w2] = [d.wordmark[0].trim(), d.wordmark[1].trim()];
  const size = d.logo?.width && d.logo.height ? fitLogo(d.logo.width, d.logo.height) : null;
  const logo = d.logo
    ? `<img src="${esc(d.logo.url)}"${d.logo.cid ? ` data-cid="${esc(d.logo.cid)}"` : ""} alt="${esc(d.logo.alt)}"${size ? ` width="${size.width}" height="${size.height}"` : ""} style="${size ? `width:${size.width}px;` : ""}max-width:${LOGO_MAX}px;height:auto;display:block">${tagline}`
    : w1 || w2
      ? `<div style="margin:0;font-size:30px;font-weight:bold;line-height:1.1;letter-spacing:-0.5px"><span style="color:${secondary}">${esc(w1)}</span><span style="color:${primary}">${esc(w2)}</span></div>${tagline}`
      : tagline;

  // The design itself rides along (data-design), so the designer reopens with it; it is taken off before sending.
  const table = (rows: string) => `<table cellpadding="0" cellspacing="0" border="0" data-design="${esc(JSON.stringify({ ...d, primary, secondary, font, website: site ? d.website.trim() : "" }))}" style="border-collapse:collapse;font-family:${font};font-size:13px;line-height:1.5;color:#333333">${rows}</table>`;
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
 * A design with one person's own details put in (for the preview): a line whose details are all empty is left out,
 * as organization templates do (src/lib/signature-fill.ts).
 */
export function fillDesign(html: string, values: Partial<Record<DesignField, string>>): string {
  return fillTemplate(html, values);
}

/** The design a designed signature was made with (kept in its data-design attribute), or null. */
export function designFrom(html: string | undefined): Design | null {
  const m = /<table\b[^>]*\sdata-design="([^"]*)"/i.exec(html ?? "");
  if (!m) return null;
  try {
    const raw = JSON.parse(m[1]!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")) as Record<string, unknown>;
    const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
    const num = (v: unknown) => (typeof v === "number" && v > 0 && v < 10_000 ? Math.round(v) : undefined);
    const lg = raw.logo as Record<string, unknown> | null | undefined;
    const url = str(lg?.url, 500);
    const wm = Array.isArray(raw.wordmark) ? raw.wordmark : [];
    const fields = Array.isArray(raw.fields) ? raw.fields : DEFAULT_DESIGN.fields;
    return {
      layout: LAYOUTS.find(([k]) => k === raw.layout)?.[0] ?? DEFAULT_DESIGN.layout,
      // A picture still waiting to be uploaded (blob:) was never stored.
      logo: url && !url.startsWith("blob:") ? { url, cid: str(lg?.cid, 200), alt: str(lg?.alt, 200), width: num(lg?.width), height: num(lg?.height) } : null,
      wordmark: [str(wm[0], 30), str(wm[1], 30)],
      tagline: str(raw.tagline, 80), website: str(raw.website, 200), footer: str(raw.footer, 120),
      primary: colour(str(raw.primary, 7), DEFAULT_DESIGN.primary), secondary: colour(str(raw.secondary, 7), DEFAULT_DESIGN.secondary),
      fields: FIELD_TEXT.map(([f]) => f).filter((f) => fields.includes(f)),
      font: FONTS.find((f) => f === raw.font) ?? DEFAULT_DESIGN.font,
    };
  } catch { return null; }
}

/** An image address recipients can load: https only (an http logo is blocked by many mail apps). */
const logoUrl = (raw: string) => { try { const u = new URL(raw.trim()); return u.protocol === "https:" ? u.href : null; } catch { return null; } };

export function SignatureDesigner({ onApply, onClose, personal, current }: {
  onApply: (html: string) => void; onClose: () => void;
  /**
   * Settings → Signatures: the person's own details, for the preview (the signature keeps its {{fields}}, filled in
   * when it's put in a message), and the logo is an image address (no upload).
   */
  personal?: Partial<Record<DesignField, string>>;
  /** The signature being edited: when it was made here, the designer starts from its design. */
  current?: string;
}) {
  const toast = useToast();
  const [initial] = useState<Design>(() => designFrom(current) ?? DEFAULT_DESIGN);
  const [d, setD] = useState<Design>(initial);
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const set = <K extends keyof Design>(k: K, v: Design[K]) => setD((x) => ({ ...x, [k]: v }));
  /** A chosen picture is only shown here; it is uploaded when the design is used, so abandoned picks leave nothing behind. */
  const [picked, setPicked] = useState<File | null>(null);
  useEffect(() => {
    const url = d.logo?.url;
    return () => { if (url?.startsWith("blob:")) URL.revokeObjectURL(url); };
  }, [d.logo?.url]);
  const pick = async (f: File) => {
    const url = URL.createObjectURL(f);
    const size = await imageSize(url);
    setPicked(f);
    set("logo", { url, cid: "", alt: "", ...size });
  };
  // The image's alt text: the wordmark, else the organization's (or the person's company) name.
  const [orgName, setOrgName] = useState("");
  useEffect(() => {
    if (personal) return;
    void api<{ company?: string | null }>("me/profile").then((p) => setOrgName(p.company ?? ""), () => undefined);
  }, [personal]);
  const alt = `${d.wordmark[0].trim()}${d.wordmark[1].trim()}` || (personal ? personal.company : orgName) || t("Logo");

  const [logoAddress, setLogoAddress] = useState(personal && initial.logo ? initial.logo.url : "");
  const address = logoUrl(logoAddress);
  /** The size of the image at the address (read when it loads), to give it a fixed width for Outlook. */
  const [addressSize, setAddressSize] = useState<{ url: string; width: number; height: number } | null>(
    personal && initial.logo?.width && initial.logo.height ? { url: initial.logo.url, width: initial.logo.width, height: initial.logo.height } : null);
  useEffect(() => {
    if (!personal || !address) return;
    let live = true;
    void imageSize(address).then((size) => { if (live && size) setAddressSize({ url: address, ...size }); });
    return () => { live = false; };
  }, [personal, address]);
  const badLogo = d.layout !== "simple" && logoAddress.trim() !== "" && !address;
  const sizeOf = (url: string) => (addressSize?.url === url ? { width: addressSize.width, height: addressSize.height } : {});
  const design: Design = personal
    ? { ...d, logo: address ? { url: address, cid: "", alt, ...sizeOf(address) } : null }
    : { ...d, logo: d.logo && { ...d.logo, alt } };
  const html = personal ? fillDesign(designSignature(design, { localized: true }), personal) : designSignature(design);
  const apply = async () => {
    if (personal) { onApply(designSignature(design, { localized: true })); return; }
    let logo = design.logo;
    if (design.layout === "simple" && logo?.url.startsWith("blob:")) logo = null; // not shown: not uploaded
    else if (logo && picked && logo.url.startsWith("blob:")) {
      const form = new FormData(); form.append("file", picked);
      setUploading(true);
      try {
        const r = await api<{ cid: string; url: string }>("admin/signatures/assets", { method: "POST", form });
        logo = { ...logo, url: r.url, cid: r.cid };
      } catch (e) { toast({ text: errText(e), kind: "error" }); return; } finally { setUploading(false); }
    }
    onApply(designSignature({ ...design, logo }));
  };
  const badSite = d.website.trim() !== "" && !websiteLink(d.website);

  return (
    <Modal title={t("Design a signature")} onClose={onClose} dirty={d !== initial || logoAddress !== (personal && initial.logo ? initial.logo.url : "")}>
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
              {address && <span className="warn-note" role="note" style={{ fontSize: 12 }}>{t("Many recipients see a linked logo only after they choose to show images, and the website that hosts it can see when your message is opened.")}</span>}
              {!address && (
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
                  <button type="button" className="btn btn-ghost" onClick={() => { set("logo", null); setPicked(null); }} aria-label={t("Remove logo")} title={t("Remove logo")}><Trash2 size={16} /></button>
                </div>
              ) : (
                <>
                  <button type="button" className="btn" onClick={() => file.current?.click()} disabled={uploading}><ImagePlus size={16} />{t("Upload logo")}</button>
                  <div className="muted" style={{ fontSize: 12 }}>{t("Or type the company name as a wordmark in two colours:")}</div>
                  <div className="row">
                    <input value={d.wordmark[0]} maxLength={30} onChange={(e) => set("wordmark", [e.target.value, d.wordmark[1]])} placeholder={t("First part")} aria-label={t("Wordmark, first part")} />
                    <input value={d.wordmark[1]} maxLength={30} onChange={(e) => set("wordmark", [d.wordmark[0], e.target.value])} placeholder={t("Second part")} aria-label={t("Wordmark, second part")} />
                  </div>
                </>
              )}
              <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void pick(f); }} />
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
        <button type="button" className="btn btn-primary" disabled={badSite || badLogo || uploading} onClick={() => void apply()}>{uploading ? t("Uploading…") : t("Use this design")}</button>
      </div>
    </Modal>
  );
}
