import { describe, expect, it } from "vitest";
import { DEFAULT_DESIGN, designSignature, fillDesign, websiteLink } from "@/client/admin/SignatureDesigner";
import { cleanTemplateHtml, fillTemplate } from "@/server/mail/org-signatures";

describe("signature designer", () => {
  const design = { ...DEFAULT_DESIGN, wordmark: ["Get", "MEDS"] as [string, string], tagline: "Your health ally", website: "www.getmeds.example", footer: "Asia · Oceania" };

  it("builds a logo-beside layout whose fields survive the template cleaner and fill in per person", () => {
    const html = cleanTemplateHtml(designSignature(design));
    expect(html).toContain("border-left:3px solid #5aa63c");
    expect(html).toContain("{{name}}");
    expect(html).toContain('href="https://www.getmeds.example/"');
    const filled = fillTemplate(html, { name: "Ana Cruz", job_title: "Pharmacist", company: "GetMeds", email: "ana@getmeds.example", mobile: "" });
    expect(filled).toContain("Ana Cruz");
    expect(filled).toContain("mailto:ana@getmeds.example");
    expect(filled).not.toContain("Mobile:"); // an empty detail's line is left out
    expect(filled).toContain("Asia · Oceania");
  });

  it("keeps an uploaded logo as the organization's own cid image", () => {
    const html = designSignature({ ...design, logo: { url: "/api/signature-assets/1", cid: "sigasset-00000000-0000-0000-0000-000000000001@relaymail", alt: "Logo" } });
    expect(html).toContain('data-cid="sigasset-00000000-0000-0000-0000-000000000001@relaymail"');
    expect(html).not.toContain("<span style=\"color:#5aa63c\">Get</span>"); // no wordmark next to a logo
  });

  it("escapes what the admin types, and leaves out colours and links that aren't valid", () => {
    const html = designSignature({ ...design, tagline: "<script>x</script>", primary: "red;background:url(x)", website: "javascript:alert(1)" });
    expect(html).not.toContain("<script>");
    expect(html).toContain("color:#1e9bd7");
    expect(html).not.toContain("javascript:");
    expect(websiteLink("example")).toBeNull();
    expect(websiteLink("https://example.com/")).toEqual({ href: "https://example.com/", text: "example.com" });
  });

  it("puts a person's own details into a personal design, dropping empty lines", () => {
    const html = fillDesign(designSignature({ ...design, fields: ["name", "job_title", "mobile", "email"] }), { name: "Ben <Ito>", job_title: "", email: "ben@x.example" });
    expect(html).toContain("Ben &lt;Ito&gt;");
    expect(html).not.toContain("{{");
    expect(html).not.toContain("Mobile:");
    expect(html).toContain("mailto:ben@x.example");
  });

  it("text-only layout has no logo cell", () => {
    expect(designSignature({ ...design, layout: "simple" })).not.toContain("MEDS");
  });
});
