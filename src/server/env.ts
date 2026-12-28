import { z } from "zod";

const DEV_ORIGIN = "http://localhost:3000";
const bool = z.enum(["true", "false", "1", "0", ""]).transform((v) => v === "true" || v === "1");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  /** Public origin of the web app. Required in production (checked in env()); development defaults to http://localhost:3000. */
  APP_ORIGIN: z.string().url().optional(),
  APP_ENCRYPTION_KEY: z.string().optional(),
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  STORAGE_LOCAL_DIR: z.string().default("./storage"),
  SMTP_INBOUND_PORT: z.coerce.number().default(2525),
  SMTP_INBOUND_HOST: z.string().default("0.0.0.0"),
  SMTP_HOSTNAME: z.string().default("mx.localhost"),
  SMTP_TLS_KEY: z.string().optional(),
  SMTP_TLS_CERT: z.string().optional(),
  SMTP_MAX_MESSAGE_BYTES: z.coerce.number().default(40 * 1024 * 1024),
  OUTBOUND_MODE: z.enum(["relay", "direct"]).default("relay"),
  SMTP_RELAY_HOST: z.string().optional(),
  SMTP_RELAY_PORT: z.coerce.number().default(587),
  SMTP_RELAY_USER: z.string().optional(),
  SMTP_RELAY_PASS: z.string().optional(),
  SMTP_RELAY_SECURE: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** ClamAV clamd (TCP). Unset = attachment scanning off. See security/virus-scan.ts. */
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: z.coerce.number().default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().default(30_000),
  /** Keep equal to clamd's StreamMaxLength; bigger files are stored as "too_large" (not scanned). */
  CLAMAV_MAX_BYTES: z.coerce.number().default(25 * 1024 * 1024),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** Validated here; read live through allowPublicSignup() / trustProxyHops() so they can change without a restart in tests. */
  ALLOW_PUBLIC_SIGNUP: bool.optional(),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  ALLOW_UNVERIFIED_SENDING: bool.optional(),
});

export type Env = Omit<z.infer<typeof schema>, "APP_ORIGIN"> & { APP_ORIGIN: string };
let cached: Env | undefined;

/**
 * The origin's host, an IPv4-mapped IPv6 address turned back into IPv4. URL writes [::ffff:127.0.0.1] as
 * ::ffff:7f00:1, so both the dotted and the hex form are mapped.
 */
const hostOf = (origin: string) => new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase()
  .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, "$1")
  .replace(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/, (_, hi: string, lo: string) => {
    const a = parseInt(hi, 16), b = parseInt(lo, 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  });

/** This machine: localhost, loopback (also as an IPv6-mapped address), 0.0.0.0. */
export function isLocalOrigin(origin: string): boolean {
  try {
    const host = hostOf(origin);
    return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host) || host === "0.0.0.0";
  } catch {
    return true;
  }
}

/**
 * Not reachable from the internet: this machine, private and link-local networks (10/8, 172.16/12, 192.168/16,
 * 169.254/16, fc00::/7, fe80::/10), and names for home or office networks (.local, .lan, .internal, .home.arpa,
 * or a name with no dot). A development or home-lab setup there may use the public development key.
 */
export function isPrivateOrigin(origin: string): boolean {
  if (isLocalOrigin(origin)) return true;
  try {
    const host = hostOf(origin);
    if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true;
    return !host.includes(".") ? !host.includes(":") : /\.(local|lan|internal|home\.arpa)$/.test(host);
  } catch {
    return true;
  }
}

/** Validated server-only environment. Never import from client components. */
export function env(): Env {
  if (!cached) {
    // An empty value means "not set" (container platforms pass `VAR=` for optional settings), so defaults apply.
    const parsed = schema.safeParse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== "")));
    if (!parsed.success) throw new Error(`Invalid environment: ${parsed.error.message}`);
    const d = parsed.data;
    if (d.NODE_ENV === "production") {
      if (!d.APP_ENCRYPTION_KEY) throw new Error("APP_ENCRYPTION_KEY is required in production");
      if (!d.APP_ORIGIN) throw new Error("APP_ORIGIN is required in production: set it to the public https:// address of the web app");
      if (isLocalOrigin(d.APP_ORIGIN)) throw new Error(`APP_ORIGIN=${d.APP_ORIGIN} points at this machine; in production set it to the public https:// address of the web app`);
    } else if (!d.APP_ENCRYPTION_KEY && d.NODE_ENV !== "test" && !process.env.VITEST && d.APP_ORIGIN && !isPrivateOrigin(d.APP_ORIGIN)) {
      // Checked at start-up (every service reads the environment first), not at the first secret: a server with a
      // public address must not run on the public development key, whatever NODE_ENV says.
      throw new Error(`APP_ENCRYPTION_KEY is required: APP_ORIGIN=${d.APP_ORIGIN} is a public address, so the public development key can't be used. Set APP_ENCRYPTION_KEY (and NODE_ENV=production).`);
    }
    cached = { ...d, APP_ORIGIN: d.APP_ORIGIN ?? DEV_ORIGIN };
  }
  return cached;
}

const flag = (v: string | undefined): boolean | undefined => {
  if (v === undefined || v === "") return undefined;
  return v === "true" || v === "1";
};
const isProduction = () => process.env.NODE_ENV === "production";

/**
 * Whether anyone may create a new organization from the sign-up page. Default: on outside
 * production, off in production (an open sign-up lets anyone claim a domain and send mail).
 */
export function allowPublicSignup(): boolean {
  // A server with a public address counts as production here even if NODE_ENV was left at "development".
  const publicOrigin = Boolean(process.env.APP_ORIGIN) && !isPrivateOrigin(process.env.APP_ORIGIN!);
  return flag(process.env.ALLOW_PUBLIC_SIGNUP) ?? !(isProduction() || publicOrigin);
}

/**
 * Number of reverse proxies in front of the web app that append the client address to
 * X-Forwarded-For. 0 (default): the header is ignored, because anyone can send it.
 */
export function trustProxyHops(): number {
  const n = Number(process.env.TRUST_PROXY || "0");
  return Number.isInteger(n) && n > 0 ? Math.min(n, 10) : 0;
}

/**
 * Whether mail may go to outside addresses from a domain the organization hasn't verified.
 * Off by default; the automated test suite (NODE_ENV=test) turns it on unless set, because its
 * fixtures send through a capture transport without DNS. Never enable in production.
 */
export function allowUnverifiedSending(): boolean {
  return flag(process.env.ALLOW_UNVERIFIED_SENDING) ?? process.env.NODE_ENV === "test";
}

/**
 * Whether people, groups and addresses may be created on a domain the organization hasn't verified yet (the
 * sign-up owner's own mailbox is always allowed). Default: off in production (or on a public address), on
 * elsewhere, so a local server with made-up domains still works. Otherwise anyone could squat a domain they don't
 * own by filling it with mailboxes.
 */
export function allowUnverifiedDomainAccounts(): boolean {
  const publicOrigin = Boolean(process.env.APP_ORIGIN) && !isPrivateOrigin(process.env.APP_ORIGIN!);
  return flag(process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS) ?? (process.env.NODE_ENV === "test" || !(isProduction() || publicOrigin));
}

/** Outbound delivery has nowhere to go: relay mode without a relay host. */
export function outboundUnconfigured(): boolean {
  return (process.env.OUTBOUND_MODE || "relay") === "relay" && !process.env.SMTP_RELAY_HOST;
}

/**
 * Start-up check for the mail-access service (IMAP / POP3 / SMTP submission): refuses to run in
 * production with MAIL_ALLOW_PLAINTEXT=true, which would accept passwords without TLS.
 * Call it before listening.
 */
export function assertProductionMailSafety(): void {
  if (isProduction() && flag(process.env.MAIL_ALLOW_PLAINTEXT)) {
    throw new Error("MAIL_ALLOW_PLAINTEXT=true is not allowed in production: mail apps would send passwords without encryption. Set MAIL_TLS_KEY / MAIL_TLS_CERT instead.");
  }
}

const warnedNumbers = new Set<string>();
/**
 * A numeric setting read live from the environment. Unset or empty: the default. 0 is a value like any other (so
 * MERGE_SEND_GAP_MS=0 means no gap, not the default), unless `min` rules it out: settings where 0 would break things
 * set one (timeouts: 0 means "no timeout" to some clients, so DB_CONNECT_TIMEOUT_MS and SMTP_SOCKET_TIMEOUT_MS need
 * at least 1000 ms; BLOB_GC_GRACE_HOURS at least 1, or files of a message still being stored could be collected).
 * Something that isn't a number, or is below `min`, logs a warning (once per name) and uses the default.
 */
export function numEnv(name: string, fallback: number, opts: { min?: number } = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (Number.isFinite(n) && n >= (opts.min ?? -Infinity)) return n;
  if (!warnedNumbers.has(name)) {
    warnedNumbers.add(name);
    const want = opts.min === undefined ? "a number" : opts.min === Number.MIN_VALUE ? "a number above 0" : `a number of at least ${opts.min}`;
    console.warn(`[env] ${name}=${JSON.stringify(raw)} is not ${want}; using ${fallback}`);
  }
  return fallback;
}
