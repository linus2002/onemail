import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { dispatch } from "@/server/api/router";
import { blobStore } from "@/server/platform/storage";
import { getDb, schema } from "@/server/db";
import { decodeText, previewOf, TEXT_PREVIEW_BYTES } from "@/lib/attachment-preview";

describe("which attachments can be previewed", () => {
  it("uses the content type, falling back to the extension for generic types", () => {
    expect(previewOf("image/png", "a.png")).toEqual({ kind: "image", mime: "image/png" });
    expect(previewOf("image/pjpeg", "a.jpg")).toEqual({ kind: "image", mime: "image/jpeg" });
    expect(previewOf("application/octet-stream", "Scan.JPG")).toEqual({ kind: "image", mime: "image/jpeg" });
    expect(previewOf("application/pdf; name=x.pdf", "x.pdf")).toEqual({ kind: "pdf", mime: "application/pdf" });
    expect(previewOf("application/octet-stream", "report.pdf")?.kind).toBe("pdf");
    expect(previewOf("text/html", "page.html")?.kind).toBe("html");
    expect(previewOf("text/csv", "data.csv")?.kind).toBe("text");
    expect(previewOf("application/json", "x.json")?.kind).toBe("text");
    expect(previewOf("application/vnd.api+json", "x")?.kind).toBe("text");
    expect(previewOf("message/rfc822", "Fwd.eml")?.kind).toBe("text");
    expect(previewOf("", "notes.txt")?.kind).toBe("text");
    // A specific type wins over the extension; executables never preview.
    expect(previewOf("application/zip", "photo.png")).toBeNull();
    expect(previewOf("application/octet-stream", "setup.exe")).toBeNull();
    // SVG as an image (an <img> never runs its script); Office files as documents.
    expect(previewOf("image/svg+xml", "logo.svg")).toEqual({ kind: "image", mime: "image/svg+xml" });
    expect(previewOf("application/octet-stream", "logo.svg")).toEqual({ kind: "image", mime: "image/svg+xml" });
    expect(previewOf("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx")?.kind).toBe("document");
    expect(previewOf("application/vnd.ms-excel.sheet.macroEnabled.12", "a.xlsm")?.kind).toBe("document");
    expect(previewOf("application/zip", "Deck.pptx")?.kind).toBe("document");
    expect(previewOf("application/octet-stream", "minutes.odt")?.kind).toBe("document");
    expect(previewOf("application/msword", "old.doc")).toBeNull(); // old binary formats aren't read
  });

  it("decodes text of unknown encoding", () => {
    const enc = new TextEncoder();
    expect(decodeText(enc.encode("héllo ✓"))).toBe("héllo ✓");
    // Cut in the middle of "✓" (3 bytes): the partial character is dropped, not turned into mojibake.
    const cut = enc.encode("ok ✓").subarray(0, 4 + 1);
    expect(decodeText(cut, true)).toBe("ok ");
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), true)).toBe("caf"); // ambiguous when cut: treated as cut UTF-8
    expect(decodeText(new Uint8Array([0x63, 0x61, 0x66, 0xe9]))).toBe("café"); // Windows-1252
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]))).toBe("hi"); // UTF-16LE with BOM
  });
});

describe("GET …/attachments/:id?preview=1", () => {
  let cookie = "", mailboxId = "";
  const ids: Record<string, string> = {};
  const get = (id: string, query = "?preview=1") => {
    const url = `mailboxes/${mailboxId}/attachments/${id}`;
    return dispatch(new NextRequest(`http://localhost:3000/api/${url}${query}`, { headers: { cookie } }), url.split("/"));
  };
  async function add(key: string, filename: string, contentType: string, data: Buffer, scanStatus: "clean" | "infected" = "clean") {
    const { key: blobKey } = await blobStore().put(data);
    const [row] = await getDb().insert(schema.attachments).values({ mailboxId, filename, contentType, sizeBytes: data.length, blobKey, scanStatus }).returning();
    ids[key] = row!.id;
  }

  beforeAll(async () => {
    await resetDb();
    const r = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
    mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
    await add("pdf", "Report Q3.pdf", "application/octet-stream", Buffer.from("%PDF-1.4\n%%EOF\n"));
    await add("png", "pic.png", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await add("html", "page.html", "text/html", Buffer.from("<p>hi</p><script>alert(1)</script>"));
    await add("big", "big.log", "text/plain", Buffer.alloc(TEXT_PREVIEW_BYTES + 10, 0x61));
    await add("latin1", "old.txt", "text/plain", Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    await add("zip", "a.zip", "application/zip", Buffer.from("PK"));
    await add("virus", "invoice.pdf", "application/pdf", Buffer.from("%PDF"), "infected");
  });

  it("serves PDFs and images inline with their real type", async () => {
    const pdf = await get(ids.pdf!);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toBe("inline; filename*=UTF-8''Report%20Q3.pdf");
    expect(pdf.headers.get("content-security-policy")).toBe("default-src 'none'; object-src 'self'; frame-ancestors 'self'");
    expect(pdf.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await pdf.arrayBuffer()).toString()).toContain("%PDF-1.4");

    const png = await get(ids.png!);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("serves HTML and text as plain UTF-8 text, cut at 1 MB", async () => {
    const html = await get(ids.html!);
    expect(html.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(html.headers.get("x-preview-kind")).toBe("html");
    expect(html.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await html.text()).toBe("<p>hi</p><script>alert(1)</script>");

    const big = await get(ids.big!);
    expect(big.headers.get("x-preview-truncated")).toBe("1");
    expect((await big.text()).length).toBe(TEXT_PREVIEW_BYTES);
    expect(await (await get(ids.latin1!)).text()).toBe("café");
  });

  it("refuses what can't be previewed, and infected files", async () => {
    const zip = await get(ids.zip!);
    expect(zip.status).toBe(400);
    expect((await zip.json()).error.message).toMatch(/can't be previewed/);
    expect((await get(ids.virus!)).status).toBe(403);
    // Downloads are unchanged: never inline for anything but images.
    const dl = await get(ids.pdf!, "?download=1");
    expect(dl.headers.get("content-type")).toBe("application/octet-stream");
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("requires access to the mailbox", async () => {
    const other = await register({ orgName: "Globex", domain: "globex.test", localPart: "dave", displayName: "Dave", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    const daveCookie = `rm_session=${(await createSession(other.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
    const url = `mailboxes/${mailboxId}/attachments/${ids.pdf}`;
    const res = await dispatch(new NextRequest(`http://localhost:3000/api/${url}?preview=1`, { headers: { cookie: daveCookie } }), url.split("/"));
    expect([403, 404]).toContain(res.status);
  });
});
