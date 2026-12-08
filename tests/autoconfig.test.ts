import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { appleProfile, autoconfigRecords, autodiscoverAddress, autodiscoverResponse, autodiscoverSchema, hostedDomain, thunderbirdConfig } from "@/server/access/autoconfig";

beforeAll(async () => {
  await resetDb();
  await register({ orgName: "Auto", domain: "auto.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  process.env.MAIL_CLIENT_HOST = "mail.auto.test";
});

describe("automatic setup for mail apps", () => {
  it("answers only for domains this server hosts", async () => {
    expect(await hostedDomain("ann@auto.test")).toBe("auto.test");
    expect(await hostedDomain("autoconfig.auto.test")).toBe("auto.test");
    expect(await hostedDomain("autodiscover.AUTO.test:443")).toBe("auto.test");
    expect(await hostedDomain("someone@elsewhere.example")).toBeNull();
    expect(await hostedDomain("bad host/../x")).toBeNull();
  });

  it("gives Thunderbird IMAP, POP and SMTP with the full address as user name", () => {
    const x = thunderbirdConfig("auto.test");
    expect(x).toContain('<incomingServer type="imap">');
    expect(x).toMatch(/<hostname>mail\.auto\.test<\/hostname><port>993<\/port><socketType>SSL<\/socketType>/);
    expect(x).toMatch(/<outgoingServer type="smtp">\s*<hostname>mail\.auto\.test<\/hostname><port>587<\/port><socketType>STARTTLS<\/socketType>/);
    expect(x).toContain("<username>%EMAILADDRESS%</username>");
  });

  it("answers Outlook's Autodiscover, and phones only when ActiveSync runs", () => {
    const req = `<?xml version="1.0"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>Ann@Auto.test</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`;
    expect(autodiscoverAddress(req)).toBe("ann@auto.test");
    expect(autodiscoverSchema(req)).toBe("outlook");
    const out = autodiscoverResponse("ann@auto.test", "outlook")!;
    expect(out).toMatch(/<Type>IMAP<\/Type><Server>mail\.auto\.test<\/Server><Port>993<\/Port>/);
    expect(out).toMatch(/<Type>SMTP<\/Type><Server>mail\.auto\.test<\/Server><Port>587<\/Port>/);
    const phone = req.replace("outlook/responseschema/2006a", "mobilesync/responseschema/2006");
    expect(autodiscoverSchema(phone)).toBe("mobilesync");
    delete process.env.EAS_PUBLIC_URL;
    expect(autodiscoverResponse("ann@auto.test", "mobilesync")).toMatch(/<Url>http[^<]+\/Microsoft-Server-ActiveSync<\/Url>/);
    process.env.EAS_PUBLIC_URL = "https://mail.auto.test/Microsoft-Server-ActiveSync";
    expect(autodiscoverResponse("ann@auto.test", "mobilesync")).toContain("<Type>MobileSync</Type><Url>https://mail.auto.test/Microsoft-Server-ActiveSync</Url>");
    delete process.env.EAS_PUBLIC_URL;
  });

  it("builds an Apple profile with mail, calendars and contacts, and no password", () => {
    const p = appleProfile({ email: "ann@auto.test", displayName: "Ann <Admin>", davUrl: "https://dav.auto.test/dav/" });
    expect(p).toContain("<string>com.apple.mail.managed</string>");
    expect(p).toContain("<string>com.apple.caldav.account</string>");
    expect(p).toContain("<string>com.apple.carddav.account</string>");
    expect(p).toContain("Ann &lt;Admin&gt;");
    expect(p).not.toMatch(/Password<\/key><string>/);
    expect(appleProfile({ email: "ann@auto.test", displayName: "Ann", davUrl: null })).not.toContain("caldav");
  });

  it("suggests the DNS records that point apps here", () => {
    const r = autoconfigRecords("auto.test");
    expect(r.map((x) => `${x.type} ${x.name} ${x.value}`)).toEqual([
      "CNAME autoconfig.auto.test mail.auto.test", "CNAME autodiscover.auto.test mail.auto.test",
      "SRV _imaps._tcp.auto.test 0 1 993 mail.auto.test.", "SRV _submission._tcp.auto.test 0 1 587 mail.auto.test.",
    ]);
  });
});
