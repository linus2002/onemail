/**
 * Automatic setup for mail apps: the person types their address and password, the app finds the servers.
 *  - Thunderbird and many others: autoconfig (https://autoconfig.<domain>/mail/config-v1.1.xml, and
 *    /.well-known/autoconfig/mail/config-v1.1.xml), the Mozilla ISPDB format.
 *  - Outlook: Autodiscover (POST /autodiscover/autodiscover.xml), the "POX" response with IMAP and SMTP.
 *  - iPhone, iPad and Mac: a configuration profile (.mobileconfig) downloaded from Settings → Mail apps,
 *    with mail, calendars and contacts in one go.
 * Settings are only given out for domains this server hosts. The DNS records that point apps here are
 * listed (as optional) with each domain in the admin console.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { normalizeEmail } from "../mail/address";

export type Server = { host: string; port: number; security: "SSL/TLS" | "STARTTLS" };

/** The servers mail apps connect to (the same ones Settings → Mail apps shows). */
export function clientServers() {
  const host = process.env.MAIL_CLIENT_HOST || process.env.SMTP_HOSTNAME || "localhost";
  const port = (v: string | undefined, d: number) => Number(v ?? d);
  return {
    host,
    imap: { host, port: port(process.env.IMAPS_PORT, 993), security: "SSL/TLS" } as Server,
    pop: { host, port: port(process.env.POP3S_PORT, 995), security: "SSL/TLS" } as Server,
    smtp: { host, port: port(process.env.SUBMISSION_PORT, 587), security: "STARTTLS" } as Server,
    sieve: { host, port: port(process.env.MANAGESIEVE_PORT, 4190), security: "STARTTLS" } as Server,
    /** Exchange ActiveSync (access/eas); EAS_PUBLIC_URL when it's served somewhere else. */
    eas: process.env.EAS_PUBLIC_URL || `${(process.env.APP_ORIGIN || "http://localhost:3000").replace(/\/+$/, "")}/Microsoft-Server-ActiveSync`,
  };
}

const xml = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", "\"": "&quot;" })[c]!);

/** The hosted domain of an address or host name (autoconfig.example.com → example.com), or null. */
export async function hostedDomain(addressOrHost: string | null | undefined): Promise<string | null> {
  if (!addressOrHost) return null;
  const raw = addressOrHost.includes("@") ? normalizeEmail(addressOrHost).split("@")[1] ?? "" : addressOrHost.toLowerCase().split(":")[0]!;
  const name = raw.replace(/^(autoconfig|autodiscover)\./, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]{1,253}$/.test(name)) return null;
  const d = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, name), columns: { name: true } });
  return d?.name ?? null;
}

/** Thunderbird's format (https://wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat). */
export function thunderbirdConfig(domain: string): string {
  const s = clientServers();
  const sec = (x: Server) => (x.security === "SSL/TLS" ? "SSL" : "STARTTLS");
  return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${xml(domain)}">
    <domain>${xml(domain)}</domain>
    <displayName>Bishnoi (${xml(domain)})</displayName>
    <displayShortName>Bishnoi</displayShortName>
    <incomingServer type="imap">
      <hostname>${xml(s.imap.host)}</hostname><port>${s.imap.port}</port><socketType>${sec(s.imap)}</socketType>
      <authentication>password-cleartext</authentication><username>%EMAILADDRESS%</username>
    </incomingServer>
    <incomingServer type="pop3">
      <hostname>${xml(s.pop.host)}</hostname><port>${s.pop.port}</port><socketType>${sec(s.pop)}</socketType>
      <authentication>password-cleartext</authentication><username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>${xml(s.smtp.host)}</hostname><port>${s.smtp.port}</port><socketType>${sec(s.smtp)}</socketType>
      <authentication>password-cleartext</authentication><username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>
`;
}

/** The address an Autodiscover request asks about (<EMailAddress>), or null. */
export function autodiscoverAddress(body: string): string | null {
  const m = /<EMailAddress>\s*([^<\s]+@[^<\s]+)\s*<\/EMailAddress>/i.exec(body);
  if (!m) return null;
  const address = normalizeEmail(m[1]!);
  // Only a plain address is answered (and echoed back, escaped): not markup, entities or quoted local parts.
  return PLAIN_ADDRESS.test(address) ? address : null;
}
const PLAIN_ADDRESS = /^[a-z0-9!#$%*+/=?^_`{|}~.-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}$/i;

/** Which kind of answer the request wants: Outlook's, or a phone's (Exchange ActiveSync). */
export function autodiscoverSchema(body: string): "outlook" | "mobilesync" {
  return /AcceptableResponseSchema>[^<]*mobilesync/i.test(body) ? "mobilesync" : "outlook";
}

/** Outlook's Autodiscover "POX" answer with IMAP and SMTP; for phones, the ActiveSync address when it runs. */
export function autodiscoverResponse(email: string, kind: "outlook" | "mobilesync"): string | null {
  const s = clientServers();
  if (kind === "mobilesync") {
    const eas = s.eas;
    return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006">
    <Culture>en:us</Culture>
    <User><DisplayName>${xml(email)}</DisplayName><EMailAddress>${xml(email)}</EMailAddress></User>
    <Action><Settings><Server><Type>MobileSync</Type><Url>${xml(eas)}</Url><Name>${xml(eas)}</Name></Server></Settings></Action>
  </Response>
</Autodiscover>
`;
  }
  const proto = (type: string, x: Server) => `      <Protocol>
        <Type>${type}</Type><Server>${xml(x.host)}</Server><Port>${x.port}</Port>
        <LoginName>${xml(email)}</LoginName><DomainRequired>off</DomainRequired><SPA>off</SPA>
        <SSL>on</SSL>${x.security === "STARTTLS" ? "<Encryption>TLS</Encryption>" : "<Encryption>SSL</Encryption>"}<AuthRequired>on</AuthRequired>${type === "SMTP" ? "<UsePOPAuth>off</UsePOPAuth><SMTPLast>off</SMTPLast>" : ""}
      </Protocol>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
${proto("IMAP", s.imap)}
${proto("SMTP", s.smtp)}
    </Account>
  </Response>
</Autodiscover>
`;
}

/**
 * An Apple configuration profile for one person: mail (IMAP + SMTP), and calendars and contacts when
 * CalDAV / CardDAV are allowed. No password inside: the device asks for it (an app password with two-factor).
 */
export function appleProfile(p: { email: string; displayName: string; davUrl: string | null }): string {
  const s = clientServers();
  const id = (part: string) => `relaymail.${p.email.replace(/[^a-z0-9]/gi, "-")}.${part}`;
  const uuid = () => randomUUID().toUpperCase();
  const dav = p.davUrl ? new URL(p.davUrl) : null;
  const davPort = dav ? Number(dav.port || (dav.protocol === "https:" ? 443 : 80)) : 0;
  const davPayload = (type: "CalDAV" | "CardDAV") => {
    if (!dav) return "";
    const k = type === "CalDAV" ? "CalDAV" : "CardDAV";
    return `    <dict>
      <key>PayloadType</key><string>com.apple.${type === "CalDAV" ? "caldav" : "carddav"}.account</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadIdentifier</key><string>${xml(id(type.toLowerCase()))}</string>
      <key>PayloadUUID</key><string>${uuid()}</string>
      <key>PayloadDisplayName</key><string>${type === "CalDAV" ? "Bishnoi calendars" : "Bishnoi contacts"}</string>
      <key>${k}AccountDescription</key><string>Bishnoi</string>
      <key>${k}HostName</key><string>${xml(dav.hostname)}</string>
      <key>${k}Port</key><integer>${davPort}</integer>
      <key>${k}PrincipalURL</key><string>${xml(p.davUrl!)}</string>
      <key>${k}UseSSL</key>${dav.protocol === "https:" ? "<true/>" : "<false/>"}
      <key>${k}Username</key><string>${xml(p.email)}</string>
    </dict>
`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>${xml(id("profile"))}</string>
  <key>PayloadUUID</key><string>${uuid()}</string>
  <key>PayloadDisplayName</key><string>Bishnoi (${xml(p.email)})</string>
  <key>PayloadDescription</key><string>Mail, calendars and contacts for ${xml(p.email)}. Enter your password (or an app password) when asked.</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadType</key><string>com.apple.mail.managed</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadIdentifier</key><string>${xml(id("mail"))}</string>
      <key>PayloadUUID</key><string>${uuid()}</string>
      <key>PayloadDisplayName</key><string>Bishnoi mail</string>
      <key>EmailAccountDescription</key><string>Bishnoi</string>
      <key>EmailAccountName</key><string>${xml(p.displayName)}</string>
      <key>EmailAccountType</key><string>EmailTypeIMAP</string>
      <key>EmailAddress</key><string>${xml(p.email)}</string>
      <key>IncomingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>IncomingMailServerHostName</key><string>${xml(s.imap.host)}</string>
      <key>IncomingMailServerPortNumber</key><integer>${s.imap.port}</integer>
      <key>IncomingMailServerUseSSL</key><true/>
      <key>IncomingMailServerUsername</key><string>${xml(p.email)}</string>
      <key>OutgoingMailServerAuthentication</key><string>EmailAuthPassword</string>
      <key>OutgoingMailServerHostName</key><string>${xml(s.smtp.host)}</string>
      <key>OutgoingMailServerPortNumber</key><integer>${s.smtp.port}</integer>
      <key>OutgoingMailServerUseSSL</key><true/>
      <key>OutgoingMailServerUsername</key><string>${xml(p.email)}</string>
      <key>OutgoingPasswordSameAsIncomingPassword</key><true/>
    </dict>
${davPayload("CalDAV")}${davPayload("CardDAV")}  </array>
</dict>
</plist>
`;
}

/** Optional DNS records that let mail apps find this server from an address (shown per domain in the admin console). */
export function autoconfigRecords(domain: string) {
  const s = clientServers();
  return [
    { key: "autoconfig" as const, purpose: "Mail app setup: Thunderbird and others (optional)", type: "CNAME", name: `autoconfig.${domain}`, value: s.host, optional: true },
    { key: "autodiscover" as const, purpose: "Mail app setup: Outlook (optional)", type: "CNAME", name: `autodiscover.${domain}`, value: s.host, optional: true },
    { key: "srvImaps" as const, purpose: "Mail app setup: IMAP server (optional)", type: "SRV", name: `_imaps._tcp.${domain}`, value: `0 1 ${s.imap.port} ${s.imap.host}.`, optional: true },
    { key: "srvSubmission" as const, purpose: "Mail app setup: sending server (optional)", type: "SRV", name: `_submission._tcp.${domain}`, value: `0 1 ${s.smtp.port} ${s.smtp.host}.`, optional: true },
  ];
}
