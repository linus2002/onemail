import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { setDisclaimer } from "@/server/admin/domain-routing";
import { createSubmissionServer } from "@/server/access/submission";
import { addDisclaimerToMime } from "@/server/mail/disclaimer-mime";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const NOTICE = "Confidential <notice>\nSecond line";
let mailboxId = "", smtpPort = 0;
const relayed: { raw: Buffer; to: string[] }[] = [];
let smtpServer: ReturnType<typeof createSubmissionServer>;
const parse = (b: Buffer) => simpleParser(b, { skipImageLinks: true, skipTextToHtml: true });

describe("adding a disclaimer to finished MIME", () => {
  it("appends to a quoted-printable text/plain message and re-encodes it as UTF-8", async () => {
    const raw = Buffer.from("From: a@x.test\r\nTo: b@y.test\r\nSubject: Hi\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=E9 au lait =\r\ntonight\r\n", "latin1");
    const { raw: out, added } = addDisclaimerToMime(raw, NOTICE);
    expect(added).toBe(true);
    const p = await parse(out);
    expect(p.text).toContain("Café au lait tonight");
    expect(p.text).toContain("Confidential <notice>\nSecond line");
    expect(p.subject).toBe("Hi");
    expect(out.toString("latin1")).toMatch(/^Content-Type: text\/plain; charset=utf-8$/m);
  });

  it("changes both alternatives, puts the HTML before </body>, and leaves attachments byte for byte", async () => {
    const attachment = "Content-Type: text/plain; name=notes.txt\r\nContent-Disposition: attachment; filename=notes.txt\r\n\r\nattached text stays\r\n";
    const raw = Buffer.from([
      "From: a@x.test", "To: b@y.test", "Subject: Mixed", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="MIX"', "",
      "preamble", "--MIX", 'Content-Type: multipart/alternative; boundary="ALT"', "",
      "--ALT", "Content-Type: text/plain; charset=utf-8", "", "Plain body", "--ALT",
      "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", Buffer.from("<html><body><p>Html body</p></body></html>").toString("base64"),
      "--ALT--", "", "--MIX", attachment.replace(/\r\n$/, ""), "--MIX--", "epilogue", "",
    ].join("\r\n"));
    const { raw: out, added } = addDisclaimerToMime(raw, NOTICE);
    expect(added).toBe(true);
    const p = await parse(out);
    expect(p.text).toMatch(/Plain body\s+Confidential <notice>/);
    expect(p.html).toMatch(/<p>Html body<\/p><div[^>]*>Confidential &lt;notice&gt;<br>Second line<\/div><\/body>/);
    expect(p.attachments).toHaveLength(1);
    expect(p.attachments[0]!.content.toString()).toBe("attached text stays");
    const s = out.toString("latin1");
    expect(s).toContain(attachment.replace(/\r\n$/, ""));
    expect(s).toContain("\r\npreamble\r\n");
    expect(s).toContain("--MIX--\r\nepilogue");
  });

  it("does not touch signed or encrypted mail, or mail with no text part", () => {
    const signed = Buffer.from('From: a@x.test\r\nContent-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary=S\r\n\r\n--S\r\nContent-Type: text/plain\r\n\r\nsigned\r\n--S\r\nContent-Type: application/pkcs7-signature\r\n\r\nAAAA\r\n--S--\r\n');
    expect(addDisclaimerToMime(signed, NOTICE)).toEqual({ raw: signed, added: false });
    const smime = Buffer.from("From: a@x.test\r\nContent-Type: application/pkcs7-mime; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA\r\n");
    expect(addDisclaimerToMime(smime, NOTICE).added).toBe(false);
    const onlyFile = Buffer.from("From: a@x.test\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=a.pdf\r\n\r\nJVBER\r\n");
    expect(addDisclaimerToMime(onlyFile, NOTICE).added).toBe(false);
  });

  it("adds MIME-Version to a bare RFC 822 message", async () => {
    const { raw: out } = addDisclaimerToMime(Buffer.from("From: a@x.test\r\nSubject: Bare\r\n\r\nhello\r\n"), NOTICE);
    expect(out.toString("latin1")).toMatch(/^MIME-Version: 1\.0$/m);
    expect((await parse(out)).text).toMatch(/hello\s+Confidential/);
  });
});

describe("disclaimers on mail sent from mail apps", () => {
  beforeAll(async () => {
    await resetDb();
    setTransport({ async send(raw, env) { relayed.push({ raw, to: env.to }); return { accepted: env.to, rejected: [] }; } });
    const r = await register({ orgName: "Dm", domain: "dm.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
    mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
    const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
    await setDisclaimer(await adminContext(r.user.id), domainId, { text: NOTICE, externalOnly: true });
    smtpServer = createSubmissionServer({ allowPlaintext: true, maxMessageBytes: 10 * 1024 * 1024, hostname: "mx.test" });
    smtpPort = await new Promise<number>((res) => smtpServer.listen(0, "127.0.0.1", () => res((smtpServer.server.address() as net.AddressInfo).port)));
  });
  afterAll(async () => { await new Promise<void>((r) => smtpServer?.close(() => r())); });
  const smtp = () => nodemailer.createTransport({ host: "127.0.0.1", port: smtpPort, secure: false, ignoreTLS: true, auth: { user: "ann@dm.test", pass: PW } });
  const sentRow = (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });

  it("adds the domain's disclaimer to what leaves the organization and to the Sent copy", async () => {
    await smtp().sendMail({ from: "ann@dm.test", to: "client@far.example", subject: "From Outlook", text: "Plain part", html: "<p>Html part</p>" });
    await drainJobs();
    const out = relayed.find((r) => r.to.includes("client@far.example"))!;
    const p = await parse(out.raw);
    expect(p.text).toContain("Confidential <notice>");
    expect(p.html).toContain("Confidential &lt;notice&gt;<br>Second line");
    const row = await sentRow("From Outlook");
    expect(row!.htmlBody).toContain("Confidential &lt;notice&gt;");
    expect(row!.textBody).toContain("Confidential <notice>");
  });

  it("skips mail that stays inside the organization when the disclaimer is for outside mail only", async () => {
    await smtp().sendMail({ from: "ann@dm.test", to: "ann@dm.test", subject: "Note to self", text: "Internal" });
    const row = await sentRow("Note to self");
    expect(row!.textBody).not.toContain("Confidential");
  });
});
