/**
 * Filling in signature {{fields}}, shared by the server (organization templates, outgoing filters) and the
 * browser (personal signatures, put in by the composer for the address the message is sent from).
 */
export const FIELDS = ["name", "first_name", "last_name", "job_title", "department", "mobile", "phone", "email", "company"] as const;
export type Field = (typeof FIELDS)[number];
export type Profile = Partial<Record<Field, string | null>>;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The designer's settings kept on a designed signature (so it reopens as it was); never sent to recipients. */
const DESIGN_ATTR = /\sdata-design="[^"]*"/gi;
export const withoutDesign = (html: string) => html.replace(DESIGN_ATTR, "");

/**
 * {{field}} → the person's value (escaped). A line whose fields are all empty is left out, so
 * "Mobile: {{mobile}}" disappears for someone without a mobile number instead of showing "Mobile:".
 */
export function fillTemplate(html: string, p: Profile): string {
  const val = (f: string) => { const v = p[f.toLowerCase() as Field]; return typeof v === "string" ? v.trim() : ""; };
  const known = (f: string) => (FIELDS as readonly string[]).includes(f.toLowerCase());
  // Innermost line-like blocks (no nested block of the same kind) whose placeholders are all empty go away.
  let out = withoutDesign(html);
  for (const tag of ["p", "div", "li", "tr"]) {
    const re = new RegExp(`<${tag}\\b[^>]*>(?:(?!<${tag}\\b)[\\s\\S])*?<\\/${tag}>`, "gi");
    out = out.replace(re, (block) => {
      const fields = [...block.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/gi)].map((m) => m[1]!).filter(known);
      return fields.length && fields.every((f) => !val(f)) ? "" : block;
    });
  }
  return out.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, f: string) => (known(f) ? esc(val(f)) : m));
}

/** A person's details as signature fields; `email` is the address the message is sent from. */
export function profileFields(u: { displayName?: string | null; jobTitle?: string | null; department?: string | null; mobilePhone?: string | null; officePhone?: string | null; company?: string | null }, email: string): Profile {
  const name = u.displayName ?? "";
  const parts = name.trim().split(/\s+/);
  return {
    name, first_name: parts[0] ?? "", last_name: parts.length > 1 ? parts[parts.length - 1]! : "",
    job_title: u.jobTitle ?? "", department: u.department ?? "", mobile: u.mobilePhone ?? "", phone: u.officePhone ?? "",
    email, company: u.company ?? "",
  };
}
