/**
 * LDAP access for directory sync (Active Directory, OpenLDAP and compatible).
 *
 * The sync engine only uses DirectoryClient, so tests (or another directory
 * type) can plug in without a server. The ldapts implementation:
 * - resolves and vets the host like migration does, then connects to that IP
 *   and verifies TLS against the typed hostname. Directories usually live on
 *   private networks, so internal addresses are allowed only when the
 *   operator sets DIRECTORY_ALLOW_PRIVATE_HOSTS=true (keep it off when
 *   organizations you don't control share this server);
 * - binds with a read-only service account and pages through users;
 * - checks a person's password by binding as them. An empty password is
 *   always refused: LDAP treats it as an anonymous bind that "succeeds".
 */
import { isIP } from "node:net";
import { AppError } from "../platform/errors";
import { vetHost } from "../migration/source";

export type DirectoryEntry = { dn: string; id: string; email: string; name: string; disabled: boolean };
/** A directory group: its members as DNs (member / uniqueMember). */
export type DirectoryGroup = { dn: string; id: string; name: string; email: string; memberDns: string[] };
export type DirectoryAttributes = { id: string; email: string; name: string; firstName: string; lastName: string };
export type DirectoryConnection = { url: string; startTls: boolean; bindDn: string; bindPassword: string; baseDn: string; userFilter: string; attributes: DirectoryAttributes; groupDn: string | null };

export interface DirectoryClient {
  users(limit: number): Promise<DirectoryEntry[]>;
  /** Groups matching the filter (group sync). */
  groups?(filter: string, limit: number): Promise<DirectoryGroup[]>;
  close(): Promise<void>;
}
export type DirectoryFactory = {
  open(cfg: DirectoryConnection): Promise<DirectoryClient>;
  /** true / false for the password; throws when the directory can't be reached. */
  verifyPassword(cfg: DirectoryConnection, dn: string, password: string): Promise<boolean>;
};

export const PRESETS: Record<"ad" | "openldap", { userFilter: string; groupFilter: string; attributes: DirectoryAttributes }> = {
  ad: { userFilter: "(&(objectCategory=person)(objectClass=user)(mail=*))", groupFilter: "(objectClass=group)", attributes: { id: "objectGUID", email: "mail", name: "displayName", firstName: "givenName", lastName: "sn" } },
  openldap: { userFilter: "(&(objectClass=inetOrgPerson)(mail=*))", groupFilter: "(|(objectClass=groupOfNames)(objectClass=groupOfUniqueNames))", attributes: { id: "entryUUID", email: "mail", name: "cn", firstName: "givenName", lastName: "sn" } },
};

/** RFC 4515 escaping for values placed inside a filter. */
export const escapeFilter = (v: string) => v.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

export function parseLdapUrl(url: string): { secure: boolean; host: string; port: number } {
  const m = /^(ldaps?):\/\/(\[[^\]]+\]|[^:/]+)(?::(\d+))?\/?$/i.exec(url.trim());
  if (!m) throw new AppError("invalid_input", "Enter the server as ldap://host:389 or ldaps://host:636");
  const secure = m[1]!.toLowerCase() === "ldaps";
  return { secure, host: m[2]!.replace(/^\[|\]$/g, "").toLowerCase(), port: Number(m[3] ?? (secure ? 636 : 389)) };
}

const allowPrivate = () => process.env.DIRECTORY_ALLOW_PRIVATE_HOSTS === "true";

async function connect(cfg: DirectoryConnection) {
  const { Client } = await import("ldapts");
  const { secure, host, port } = parseLdapUrl(cfg.url);
  const ip = await vetHost(host, allowPrivate());
  const servername = isIP(host) ? undefined : host;
  const client = new Client({
    url: `${secure ? "ldaps" : "ldap"}://${isIP(ip) === 6 ? `[${ip}]` : ip}:${port}`,
    timeout: 30_000, connectTimeout: 10_000, tlsOptions: { servername, minVersion: "TLSv1.2" },
  });
  if (cfg.startTls && !secure) await client.startTLS({ servername, minVersion: "TLSv1.2" });
  return client;
}

const first = (v: unknown): string => (Array.isArray(v) ? first(v[0]) : Buffer.isBuffer(v) ? v.toString("hex") : v === undefined || v === null ? "" : String(v));
/** AD objectGUID is binary: show it in the usual GUID form. */
function guid(v: unknown): string {
  const b = Array.isArray(v) ? v[0] : v;
  if (!Buffer.isBuffer(b) || b.length !== 16) return first(v);
  const h = b.toString("hex");
  const le = (s: string) => s.match(/../g)!.reverse().join("");
  return `${le(h.slice(0, 8))}-${le(h.slice(8, 12))}-${le(h.slice(12, 16))}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const friendly = (e: unknown) => {
  const err = e as { code?: number | string; message?: string; name?: string };
  if (err.name === "InvalidCredentialsError") return new AppError("invalid_input", "The directory rejected the service account's DN or password");
  if (err.name === "NoSuchObjectError") return new AppError("invalid_input", "The base DN doesn't exist in the directory");
  if (e instanceof AppError) return e;
  // A short reason, not the raw socket error (which would describe hosts and ports beyond the directory itself).
  const msg = `${err.code ?? ""} ${err.message ?? ""}`;
  const reason = /ENOTFOUND|EAI_AGAIN/.test(msg) ? "the server name couldn't be found"
    : /ECONNREFUSED/.test(msg) ? "the connection was refused"
    : /ETIMEDOUT|timeout/i.test(msg) ? "the connection timed out"
    : /certificate|TLS|SSL|self[- ]signed/i.test(msg) ? "the secure connection failed (check the certificate)"
    : "the connection failed";
  return new AppError("invalid_input", `Couldn't reach the directory: ${reason}`);
};

export const ldaptsFactory: DirectoryFactory = {
  async open(cfg) {
    let client: Awaited<ReturnType<typeof connect>>;
    try {
      client = await connect(cfg);
      await client.bind(cfg.bindDn, cfg.bindPassword);
    } catch (e) { throw friendly(e); }
    const a = cfg.attributes;
    return {
      async users(limit) {
        const filter = cfg.groupDn ? `(&${cfg.userFilter}(memberOf=${escapeFilter(cfg.groupDn)}))` : cfg.userFilter;
        let res;
        try {
          res = await client.search(cfg.baseDn, {
            scope: "sub", filter, paged: { pageSize: 500 }, sizeLimit: limit,
            attributes: [...new Set([a.id, a.email, a.name, a.firstName, a.lastName, "userAccountControl", "cn"])], explicitBufferAttributes: ["objectGUID"],
          });
        } catch (e) { throw friendly(e); }
        return res.searchEntries.map((e) => {
          const rec = e as Record<string, unknown>;
          const uac = Number(first(rec.userAccountControl) || 0);
          const name = first(rec[a.name]) || `${first(rec[a.firstName])} ${first(rec[a.lastName])}`.trim() || first(rec.cn);
          return { dn: String(e.dn), id: (a.id === "objectGUID" ? guid(rec[a.id]) : first(rec[a.id])) || String(e.dn), email: first(rec[a.email]).trim().toLowerCase(), name, disabled: Boolean(uac & 2) };
        });
      },
      async groups(groupFilter, limit) {
        let res;
        try {
          res = await client.search(cfg.baseDn, {
            scope: "sub", filter: groupFilter, paged: { pageSize: 500 }, sizeLimit: limit,
            attributes: ["objectGUID", "entryUUID", "cn", "displayName", "mail", "member", "uniqueMember"], explicitBufferAttributes: ["objectGUID"],
          });
        } catch (e) { throw friendly(e); }
        const list = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]).map((x) => String(x)).filter(Boolean);
        return res.searchEntries.map((e) => {
          const rec = e as Record<string, unknown>;
          const id = rec.objectGUID ? guid(rec.objectGUID) : first(rec.entryUUID) || String(e.dn);
          return { dn: String(e.dn), id, name: first(rec.displayName) || first(rec.cn) || String(e.dn), email: first(rec.mail).trim().toLowerCase(), memberDns: [...list(rec.member), ...list(rec.uniqueMember)] };
        });
      },
      async close() { await client.unbind().catch(() => undefined); },
    };
  },
  async verifyPassword(cfg, dn, password) {
    if (!password || !dn) return false; // never allow an anonymous bind to count as a sign-in
    let client;
    try { client = await connect(cfg); } catch (e) { throw friendly(e); }
    try {
      await client.bind(dn, password);
      return true;
    } catch (e) {
      if ((e as { name?: string }).name === "InvalidCredentialsError") return false;
      throw friendly(e);
    } finally {
      await client.unbind().catch(() => undefined);
    }
  },
};

let factory: DirectoryFactory = ldaptsFactory;
export const directoryFactory = () => factory;
/** Tests: replace the LDAP client. */
export function setDirectoryFactory(f: DirectoryFactory | null) { factory = f ?? ldaptsFactory; }
