import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { dispatch } from "@/server/api/router";
import { folderByKind } from "@/server/org/provisioning";
import { getDb, schema } from "@/server/db";
import { fileKind, fileKindSql } from "@/lib/file-kinds";

let mailboxId = "", token = "";
const pass = async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" });

function mime(subject: string, filename: string): Buffer {
  return Buffer.from([
    "From: Pat <pat@far.example>", "To: kim@af.test", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@x>`, "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=b", "", "--b", "Content-Type: text/plain", "", "See attached",
    "--b", `Content-Type: text/plain; name="${filename}"`, `Content-Disposition: attachment; filename="${filename}"`, "Content-Transfer-Encoding: base64", "",
    Buffer.from("hello").toString("base64"), "--b--", "",
  ].join("\r\n"));
}

async function files(qs: string) {
  const url = `mailboxes/${mailboxId}/attachment-files?${qs}`;
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${url}`, { headers: { cookie: `rm_session=${token}` } }), url.split("?")[0]!.split("/"));
  return { status: res.status, json: JSON.parse(await res.text()) as { items?: { filename: string }[] } };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Af", domain: "af.test", localPart: "kim", displayName: "Kim", password: "a-very-strong-password" }, { ip: null, userAgent: null });
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  token = (await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  for (const [subject, filename] of [["Kept", "kept.txt"], ["Old", "old.txt"]]) {
    await ingestRaw(mime(subject!, filename!), { mailFrom: "pat@far.example", rcptTo: ["kim@af.test"] }, { authenticator: pass });
  }
  // "Old" goes to a folder inside Trash.
  const trash = await folderByKind(getDb(), mailboxId, "trash");
  const [sub] = await getDb().insert(schema.folders).values({ mailboxId, parentId: trash.id, name: "Old things" }).returning();
  await getDb().update(schema.messages).set({ folderId: sub!.id }).where(eq(schema.messages.subject, "Old"));
});

describe("attachments browser: folders and cursors", () => {
  it("leaves out files in subfolders of Trash unless Spam and Trash are asked for", async () => {
    expect((await files("")).json.items!.map((i) => i.filename)).toEqual(["kept.txt"]);
    expect((await files("all=true")).json.items!.map((i) => i.filename).sort()).toEqual(["kept.txt", "old.txt"]);
  });

  it("refuses a malformed cursor as bad input, not a server error", async () => {
    const enc = (v: unknown) => encodeURIComponent(Buffer.from(JSON.stringify(v)).toString("base64url"));
    const id = crypto.randomUUID();
    for (const [sort, cursor] of [["date_desc", enc(["yesterday", id])], ["size_desc", enc(["12", id])], ["size_asc", enc([1.5, id])], ["date_desc", enc(["2026-01-01T00:00:00Z", "x"])], ["name_asc", "%%%not-base64"]] as const) {
      const r = await files(`sort=${sort}&cursor=${cursor}`);
      expect(r.status, `${sort} ${cursor}`).toBe(400);
    }
    expect((await files(`sort=date_desc&cursor=${enc(["2999-01-01 00:00:00+00", id])}`)).status).toBe(200);
    expect((await files(`sort=size_asc&cursor=${enc([0, id])}`)).status).toBe(200);
  });
});

describe("kinds of files in SQL", () => {
  it("decides like fileKind for the same names and types", async () => {
    const cases: [string, string][] = [
      ["a.PDF", "application/octet-stream"], ["photo", "image/png "], ["photo", " IMAGE/JPEG; name=x"], ["x", "application/pdf\t"],
      ["sheet", "text/csv"], ["deck.key", ""], ["notes", "text/plain; charset=utf-8"], ["a.tar.gz", ""], ["a.pdf ", "image/png"],
      ["noext", "application/vnd.openxmlformats-officedocument.presentationml.presentation"], ["x.weird", "application/x-unknown"], ["", ""],
      ["doc", "application/msword"], ["bundle", "application/zip"], ["bundle", "application/zip2"],
    ];
    const values = sql.join(cases.map(([f, c]) => sql`(${f}::text, ${c}::text)`), sql`, `);
    const { rows } = await getDb().execute<{ k: string }>(sql`select ${sql.raw(fileKindSql("v.f", "v.c"))} as k from (values ${values}) as v(f, c)`);
    expect(rows.map((r) => r.k)).toEqual(cases.map(([f, c]) => fileKind(f, c)));
  });
});
