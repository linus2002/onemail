/**
 * Bishnoi database schema (PostgreSQL, Drizzle ORM).
 *
 * Tenancy model: organization -> mailboxes -> folders/messages. Every mail row
 * carries mailbox_id; every mailbox carries org_id. Authorization is resolved
 * once per request (mailbox_access) and every query is then scoped by mailbox_id.
 * See DATABASE_SCHEMA.md for the narrative description.
 */
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  doublePrecision,
} from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });
const citext = customType<{ data: string }>({ dataType: () => "citext" });

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });
/**
 * CalDAV / CardDAV (src/server/dav): the resource name a device chose (null: "<id>.ics" / "<id>.vcf"),
 * a version the database bumps on every change (the ETag), and the device's own iCalendar / vCard text,
 * served back while davRawVersion still equals davVersion (nothing changed it since). Set
 * davRawVersion to -1 when writing davRaw; a trigger fills in the new version.
 */
const davColumns = () => ({
  davName: text("dav_name"),
  davVersion: integer("dav_version").notNull().default(0),
  davRaw: text("dav_raw"),
  davRawVersion: integer("dav_raw_version"),
});

// ---------------------------------------------------------------- enums
export const orgRole = pgEnum("org_role", ["super_admin", "admin", "user"]);
export const memberStatus = pgEnum("member_status", ["active", "invited", "suspended"]);
export const userStatus = pgEnum("user_status", ["active", "suspended", "deleted"]);
export const mailboxKind = pgEnum("mailbox_kind", ["user", "shared", "group"]);
export const mailboxPermission = pgEnum("mailbox_permission", ["owner", "read", "write", "delegate"]);
export const folderKind = pgEnum("folder_kind", [
  "inbox", "drafts", "templates", "snoozed", "sent", "spam", "trash", "outbox", "archive", "custom",
]);
export const flagKind = pgEnum("flag_kind", ["none", "info", "important", "followup"]);
export const priorityKind = pgEnum("priority_kind", ["high", "normal", "low"]);
export const messageDirection = pgEnum("message_direction", ["inbound", "outbound", "local"]);
export const deliveryState = pgEnum("delivery_state", ["queued", "sending", "sent", "deferred", "bounced", "failed", "cancelled"]);
export const jobStatus = pgEnum("job_status", ["pending", "running", "done", "failed"]);
export const filterDirection = pgEnum("filter_direction", ["incoming", "outgoing"]);
export const filterMatch = pgEnum("filter_match", ["all", "any", "always", "pattern"]);
export const senderListType = pgEnum("sender_list_type", ["allow", "block", "trusted", "reject"]);
export const tokenKind = pgEnum("token_kind", ["email_verify", "password_reset", "org_invite", "forward_verify"]);

// ---------------------------------------------------------------- identity
export const users = pgTable("users", {
  id: id(),
  email: citext("email").notNull().unique(), // login identifier
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  status: userStatus("status").notNull().default("active"),
  emailVerifiedAt: ts("email_verified_at"),
  totpSecretEnc: text("totp_secret_enc"),
  totpEnabledAt: ts("totp_enabled_at"),
  /** The last authenticator time step used to sign in: each code works once. */
  totpLastStep: bigint("totp_last_step", { mode: "number" }),
  recoveryCodesHash: jsonb("recovery_codes_hash").$type<string[]>(),
  passwordChangedAt: ts("password_changed_at"),
  /** Hashes of recent previous passwords (newest first) for the "prevent reuse" security policy. */
  passwordHistory: jsonb("password_history").$type<string[]>().notNull().default([]),
  /** Set by an administrator: the user must choose a new password before using the app. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /** Mail clients (Outlook, Apple Mail, phones): IMAP on by default, POP off. */
  imapEnabled: boolean("imap_enabled").notNull().default(true),
  popEnabled: boolean("pop_enabled").notNull().default(false),
  /** When a POP client deletes a message: keep | read (keep, mark read) | trash */
  popDeleteAction: text("pop_delete_action").notNull().default("keep"),
  /** Directory sync: the account is managed by the organization's LDAP directory and signs in with its directory password. */
  directoryManaged: boolean("directory_managed").notNull().default(false),
  directoryDn: text("directory_dn"),
  /** Stable directory id (objectGUID / entryUUID), so renames and moves in the directory don't create new accounts. */
  directoryId: text("directory_id"),
  /** Suspended by a sync (disabled or removed in the directory), so a later sync may restore it. */
  directorySuspended: boolean("directory_suspended").notNull().default(false),
  /** SCIM: the identity provider manages this account (its id there is scimExternalId). */
  scimManaged: boolean("scim_managed").notNull().default(false),
  scimExternalId: text("scim_external_id"),
  /** Address outside this account (personal email) used for password reset once verified. */
  recoveryEmail: citext("recovery_email"),
  recoveryEmailVerifiedAt: ts("recovery_email_verified_at"),
  /** Work profile, filled into organization signature templates ({{job_title}} …). Migration 0092. */
  jobTitle: text("job_title"),
  department: text("department"),
  mobilePhone: text("mobile_phone"),
  officePhone: text("office_phone"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("users_display_name_trgm_idx").using("gin", t.displayName.op("gin_trgm_ops"))]); // 0102: directory lookups

export const sessions = pgTable("sessions", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  mfaPending: boolean("mfa_pending").notNull().default(false),
  ip: text("ip"),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
  /** Wrong second-factor attempts on a sign-in waiting for two-factor; the sign-in is cancelled after 5. */
  mfaFailures: integer("mfa_failures").notNull().default(0),
  /** Single sign-on sessions: who the identity provider said this is, for single logout. */
  samlOrgId: uuid("saml_org_id"),
  samlNameId: text("saml_name_id"),
  samlNameIdFormat: text("saml_name_id_format"),
  samlSessionIndex: text("saml_session_index"),
}, (t) => [index("sessions_user_idx").on(t.userId), index("sessions_saml_idx").on(t.samlOrgId, t.samlNameId)]);

/**
 * Passkeys and security keys (WebAuthn), used as a second factor. The credential id and COSE public key
 * are stored base64url; counter is the authenticator's signature counter (0 for most passkeys).
 */
export const webauthnCredentials = pgTable("webauthn_credentials", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").notNull(),
  publicKey: text("public_key").notNull(),
  counter: bigint("counter", { mode: "number" }).notNull().default(0),
  transports: jsonb("transports").$type<string[]>().notNull().default([]),
  name: text("name").notNull(),
  /** singleDevice (a hardware key) or multiDevice (a synced passkey). */
  deviceType: text("device_type").notNull(),
  backedUp: boolean("backed_up").notNull().default(false),
  createdAt: createdAt(),
  lastUsedAt: ts("last_used_at"),
}, (t) => [uniqueIndex("webauthn_credentials_credential_id").on(t.credentialId), index("webauthn_credentials_user_idx").on(t.userId)]);

/** One outstanding WebAuthn challenge per session and purpose; consumed (deleted) when a response is checked. */
export const webauthnChallenges = pgTable("webauthn_challenges", {
  sessionId: uuid("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  purpose: text("purpose").notNull(), // register | authenticate
  challenge: text("challenge").notNull(),
  expiresAt: ts("expires_at").notNull(),
}, (t) => [primaryKey({ columns: [t.sessionId, t.purpose] })]);

/** Passwordless sign-in: a challenge issued before anyone is signed in (its id is kept in an httpOnly cookie). Single use, 5 minutes. */
export const webauthnLoginChallenges = pgTable("webauthn_login_challenges", {
  id: id(),
  challenge: text("challenge").notNull(),
  expiresAt: ts("expires_at").notNull(),
}, (t) => [index("webauthn_login_challenges_expires_idx").on(t.expiresAt)]);

/** Rate limits shared by every app instance (platform/shared-rate-limit.ts), migration 0116. `key` is hashed. */
export const rateLimitCounters = pgTable("rate_limit_counters", {
  bucket: text("bucket").notNull(),
  key: text("key").notNull(),
  windowStart: ts("window_start").notNull(),
  hits: integer("hits").notNull().default(0),
  expiresAt: ts("expires_at").notNull(),
}, (t) => [primaryKey({ name: "rate_limit_counters_pkey", columns: [t.bucket, t.key, t.windowStart] }), index("rate_limit_counters_expires_idx").on(t.expiresAt)]);

export const loginEvents = pgTable("login_events", {
  id: id(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  email: citext("email").notNull(),
  success: boolean("success").notNull(),
  reason: text("reason"),
  ip: text("ip"),
  userAgent: text("user_agent"),
  /** web (browser sign-in, passkeys, SSO, two-factor) or mail (IMAP / POP / SMTP apps): throttled separately (auth/throttle.ts). */
  channel: text("channel").notNull().default("web"),
  createdAt: createdAt(),
}, (t) => [
  index("login_events_user_idx").on(t.userId, t.createdAt),
  // Sign-in throttling (auth/throttle.ts): failures per address, and per client address.
  index("login_events_email_idx").on(t.email, t.createdAt),
  index("login_events_ip_idx").on(t.ip, t.createdAt),
]);

export const authTokens = pgTable("auth_tokens", {
  id: id(),
  kind: tokenKind("kind").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
  email: citext("email").notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
}, (t) => [
  index("auth_tokens_user_kind_idx").on(t.kind, t.userId, t.createdAt),
  index("auth_tokens_org_kind_idx").on(t.orgId, t.kind),
  index("auth_tokens_email_kind_idx").on(t.kind, t.email),
  index("auth_tokens_expires_idx").on(t.expiresAt),
]);

export const userPreferences = pgTable("user_preferences", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  prefs: jsonb("prefs").$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------- tenancy
export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: citext("slug").notNull().unique(),
  policies: jsonb("policies").$type<Record<string, unknown>>().notNull().default({}),
  branding: jsonb("branding").$type<Record<string, unknown>>().notNull().default({}),
  defaultQuotaBytes: bigint("default_quota_bytes", { mode: "number" }).notNull().default(5 * 1024 ** 3),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Custom admin roles: a named set of admin console permissions (see
 * src/server/admin/roles.ts for the catalog) given to regular users, such as
 * "Help desk" or "Compliance". Built-in super_admin / admin roles are unchanged.
 */
export const adminRoles = pgTable("admin_roles", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
  /** Of those permissions, the ones that only allow looking (no changes). */
  readOnly: jsonb("read_only").$type<string[]>().notNull().default([]),
  /** Scope: when either list is set, the role covers only people on these domains or in these groups. */
  scopeDomainIds: jsonb("scope_domain_ids").$type<string[]>().notNull().default([]),
  scopeGroupIds: jsonb("scope_group_ids").$type<string[]>().notNull().default([]),
  /** Areas taken out because the role is scoped and they act on the whole organization (drizzle/0113); shown in Roles. */
  removedPermissions: jsonb("removed_permissions").$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("admin_roles_unique_name").on(t.orgId, sql`lower(${t.name})`)]);

/** LDAP / Active Directory sync settings: one per organization. */
/** SCIM provisioning tokens (Admin → Directory sync). Shown once; stored as a hash. */
export const scimTokens = pgTable("scim_tokens", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
}, (t) => [uniqueIndex("scim_tokens_hash").on(t.tokenHash), index("scim_tokens_org_idx").on(t.orgId)]);

export const directoryConfigs = pgTable("directory_configs", {
  id: id(),
  orgId: uuid("org_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** ldap://host:389 or ldaps://host:636 */
  url: text("url").notNull(),
  startTls: boolean("start_tls").notNull().default(false),
  bindDn: text("bind_dn").notNull(),
  bindPasswordEnc: text("bind_password_enc").notNull(),
  baseDn: text("base_dn").notNull(),
  userFilter: text("user_filter").notNull(),
  /** Attribute names: { id, email, name, firstName, lastName } */
  attributes: jsonb("attributes").$type<Record<string, string>>().notNull().default({}),
  /** Only sync members of this group (DN), optional. */
  groupDn: text("group_dn"),
  /** Also sync the directory's groups (and their members) into Bishnoi groups. */
  syncGroups: boolean("sync_groups").notNull().default(false),
  /** LDAP filter for the groups to sync; null = the preset's (groups in AD, groupOfNames / groupOfUniqueNames elsewhere). */
  groupFilter: text("group_filter"),
  createUsers: boolean("create_users").notNull().default(true),
  linkExisting: boolean("link_existing").notNull().default(true),
  /** What happens to people who are removed or disabled in the directory: suspend | ignore */
  onRemoved: text("on_removed").notNull().default("suspend"),
  intervalHours: integer("interval_hours").notNull().default(6),
  lastRunAt: ts("last_run_at"),
  lastStatus: text("last_status"),
  lastError: text("last_error"),
  lastReport: jsonb("last_report").$type<Record<string, unknown>>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** SAML single sign-on: one identity provider per organization (see server/sso/saml.ts). */
export const ssoConfigs = pgTable("sso_configs", {
  id: id(),
  orgId: uuid("org_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** The identity provider's entity ID (the Issuer of its responses). */
  idpEntityId: text("idp_entity_id").notNull(),
  /** Where sign-in requests are sent (HTTP-Redirect binding). */
  idpSsoUrl: text("idp_sso_url").notNull(),
  /** Signing certificates (PEM). More than one during a certificate rollover. */
  idpCerts: jsonb("idp_certs").$type<string[]>().notNull().default([]),
  /** Attribute that carries the email address; null = the NameID. */
  emailAttribute: text("email_attribute"),
  nameAttribute: text("name_attribute"),
  /** Password sign-in is turned off for everyone except the super admin. */
  enforce: boolean("enforce").notNull().default(false),
  /** Create an account and mailbox the first time someone on the organization's domains signs in. */
  createUsers: boolean("create_users").notNull().default(false),
  /** Single logout endpoint of the identity provider (HTTP-Redirect); null = no single logout. */
  idpSloUrl: text("idp_slo_url"),
  /** Accept sign-ins started from the identity provider's dashboard (unsolicited responses). Off by default. */
  allowIdpInitiated: boolean("allow_idp_initiated").notNull().default(false),
  /** Sign the AuthnRequests we send (and logout messages). */
  signRequests: boolean("sign_requests").notNull().default(true),
  /** This organization's service-provider key pair: signs requests, decrypts encrypted assertions. */
  spPrivateKeyEnc: text("sp_private_key_enc"),
  spCert: text("sp_cert"),
  lastLoginAt: ts("last_login_at"),
  lastError: text("last_error"),
  lastErrorAt: ts("last_error_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Short-lived SAML state: pending sign-in request IDs and IDs of assertions already used (replay protection). */
export const samlCache = pgTable("saml_cache", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  /** Sign-in requests: { orgId, binding (hash of the browser cookie), returnTo }. */
  meta: jsonb("meta").$type<{ orgId: string; binding: string; returnTo: string }>(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: createdAt(),
}, (t) => [index("saml_cache_expires_idx").on(t.expiresAt)]);

export const orgMembers = pgTable("org_members", {
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: orgRole("role").notNull().default("user"),
  /** A custom admin role (only meaningful when role = 'user'). */
  customRoleId: uuid("custom_role_id").references((): AnyPgColumn => adminRoles.id, { onDelete: "set null" }),
  status: memberStatus("status").notNull().default("active"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index("org_members_user_idx").on(t.userId)]);

/**
 * Claiming a domain another organization added but never verified (admin/domain-dns.ts): the random TXT value to
 * publish, per claiming organization, or per sign-up (email plus a hash of the chosen password) when orgId is null.
 */
export const domainClaims = pgTable("domain_claims", {
  id: id(),
  orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
  name: citext("name").notNull(),
  token: text("token").notNull(),
  email: citext("email"),
  secretHash: text("secret_hash"),
  expiresAt: ts("expires_at").notNull(),
  createdAt: createdAt(),
}, (t) => [index("domain_claims_name_idx").on(t.name, t.orgId)]);

export const domains = pgTable("domains", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: citext("name").notNull().unique(),
  isPrimary: boolean("is_primary").notNull().default(false),
  verificationToken: text("verification_token").notNull(),
  verifiedAt: ts("verified_at"),
  dkimSelector: text("dkim_selector").notNull().default("rm1"),
  dkimPrivateKeyEnc: text("dkim_private_key_enc"),
  dkimPublicKey: text("dkim_public_key"),
  /** The active key's record was found in DNS: outgoing mail is signed only from then on. */
  dkimVerifiedAt: ts("dkim_verified_at"),
  /** Key rotation: the next key waits here (mail stays signed with the active key) until its record is found in DNS. */
  dkimNextSelector: text("dkim_next_selector"),
  dkimNextPublicKey: text("dkim_next_public_key"),
  dkimNextPrivateKeyEnc: text("dkim_next_private_key_enc"),
  /** The key replaced by the last rotation: its DNS record can be removed a few days after this. */
  dkimRetiredSelector: text("dkim_retired_selector"),
  dkimRetiredAt: ts("dkim_retired_at"),
  /** Mail to any address on this domain that matches nothing else goes to this mailbox. */
  catchAllMailboxId: uuid("catch_all_mailbox_id").references((): AnyPgColumn => mailboxes.id, { onDelete: "set null" }),
  /**
   * Domain alias: name@this-domain is delivered as name@target (its people, aliases,
   * groups and catch-all). An alias domain has no addresses of its own.
   */
  aliasOfDomainId: uuid("alias_of_domain_id").references((): AnyPgColumn => domains.id, { onDelete: "restrict" }),
  /** Footer added to mail sent from this domain (always, or only when someone outside the organization receives it). */
  disclaimer: jsonb("disclaimer").$type<{ text: string; externalOnly: boolean }>(),
  /** BIMI: the brand logo (SVG Tiny PS, served publicly for the BIMI record) and an optional mark certificate URL. */
  bimi: jsonb("bimi").$type<{ logoKey: string; sha256: string; certUrl: string | null; updatedAt: string }>(),
  /**
   * MTA-STS (RFC 8461): the policy published for this domain at https://mta-sts.<domain>/.well-known/mta-sts.txt.
   * `id` changes whenever the policy does, so senders fetch it again. Null: no policy published.
   */
  mtaSts: jsonb("mta_sts").$type<{ mode: "testing" | "enforce"; id: string; maxAge: number }>(),
  /** Sending warm-up (mail/reputation.ts): outside recipients per day start low and double daily. Null: no cap. */
  warmup: jsonb("warmup").$type<{ startedAt: string; startPerDay: number }>(),
  lastDnsCheck: jsonb("last_dns_check").$type<Record<string, unknown>>(),
  createdAt: createdAt(),
});

/**
 * MTA-STS policies of the domains we send to (RFC 8461 §5: senders cache a policy until max_age
 * runs out, and keep using it when the TXT record or the policy server can't be reached).
 */
export const mtaStsPolicies = pgTable("mta_sts_policies", {
  domain: citext("domain").primaryKey(),
  policyId: text("policy_id").notNull(),
  mode: text("mode").$type<"enforce" | "testing" | "none">().notNull(),
  mx: jsonb("mx").$type<string[]>().notNull(),
  maxAge: integer("max_age").notNull(),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
});

/** DMARC aggregate reports (RFC 7489 appendix C) other mail systems send about mail claiming to be from our domains. */
export const dmarcReports = pgTable("dmarc_reports", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  domainId: uuid("domain_id").notNull().references(() => domains.id, { onDelete: "cascade" }),
  reporter: text("reporter").notNull(),
  reporterEmail: text("reporter_email"),
  reportId: text("report_id").notNull(),
  beginAt: ts("begin_at").notNull(),
  endAt: ts("end_at").notNull(),
  /** The policy the reporter saw published (p, sp, pct, adkim, aspf). */
  policy: jsonb("policy").$type<Record<string, string>>().notNull(),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("dmarc_reports_unique").on(t.domainId, t.reporter, t.reportId),
  index("dmarc_reports_domain_idx").on(t.domainId, t.endAt),
]);

/** One row of a DMARC aggregate report: messages from one source address with one outcome. */
export const dmarcReportRecords = pgTable("dmarc_report_records", {
  id: id(),
  reportId: uuid("report_id").notNull().references(() => dmarcReports.id, { onDelete: "cascade" }),
  sourceIp: text("source_ip").notNull(),
  count: integer("count").notNull(),
  disposition: text("disposition").notNull(),
  /** DMARC-aligned results as the reporter evaluated them. */
  dkim: text("dkim").notNull(),
  spf: text("spf").notNull(),
  headerFrom: text("header_from"),
  /** Raw authentication results: [{ domain, result }]. */
  dkimAuth: jsonb("dkim_auth").$type<{ domain: string; result: string; selector?: string }[]>().notNull().default([]),
  spfAuth: jsonb("spf_auth").$type<{ domain: string; result: string }[]>().notNull().default([]),
}, (t) => [index("dmarc_report_records_report_idx").on(t.reportId)]);

/** SMTP TLS reports (RFC 8460) about connections other servers made to ours for our domains. */
export const tlsReports = pgTable("tls_reports", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  domainId: uuid("domain_id").notNull().references(() => domains.id, { onDelete: "cascade" }),
  reporter: text("reporter").notNull(),
  reportId: text("report_id").notNull(),
  beginAt: ts("begin_at").notNull(),
  endAt: ts("end_at").notNull(),
  policyType: text("policy_type").notNull(),
  successCount: integer("success_count").notNull(),
  failureCount: integer("failure_count").notNull(),
  failures: jsonb("failures").$type<{ resultType: string; sendingMtaIp?: string; receivingMx?: string; count: number }[]>().notNull().default([]),
  createdAt: createdAt(),
}, (t) => [
  uniqueIndex("tls_reports_unique").on(t.domainId, t.reporter, t.reportId, t.policyType),
  index("tls_reports_domain_idx").on(t.domainId, t.endAt),
]);

export const mailboxes = pgTable("mailboxes", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  domainId: uuid("domain_id").references(() => domains.id, { onDelete: "restrict" }),
  address: citext("address").notNull().unique(),
  displayName: text("display_name").notNull(),
  kind: mailboxKind("kind").notNull().default("user"),
  quotaBytes: bigint("quota_bytes", { mode: "number" }).notNull(),
  usedBytes: bigint("used_bytes", { mode: "number" }).notNull().default(0),
  disabledAt: ts("disabled_at"),
  /** Mail policy assigned by an admin; null = the organization's default policy. */
  policyId: uuid("policy_id").references((): AnyPgColumn => mailPolicies.id, { onDelete: "set null" }),
  /** Legal hold: nothing in this mailbox can be permanently deleted while set. */
  legalHoldAt: ts("legal_hold_at"),
  /** Shared mailboxes: members send "as" the mailbox, or "on_behalf" (a Sender: header names the person). */
  sendMode: text("send_mode").notNull().default("as"),
  legalHoldNote: text("legal_hold_note"),
  /** Account forwarding: send every incoming message to the confirmed addresses in forwarding_addresses. */
  forwardEnabled: boolean("forward_enabled").notNull().default(false),
  /** What happens to this mailbox's copy: keep | read (keep, marked read) | trash (moved to Trash, never deleted outright). */
  forwardMode: text("forward_mode").notNull().default("keep"),
  createdAt: createdAt(),
}, (t) => [index("mailboxes_org_idx").on(t.orgId), index("mailboxes_address_trgm_idx").using("gin", sql`(address::text) gin_trgm_ops`)]);

/**
 * Send Mail As: outside addresses a person proved they own (6-digit code
 * emailed to the address) and may use as From. Optionally sent through that
 * provider's own SMTP server (smtp_* set), which keeps SPF/DKIM/DMARC intact;
 * otherwise Bishnoi sends it with a Sender: header naming the mailbox.
 */
export const sendAsAddresses = pgTable("send_as_addresses", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references((): AnyPgColumn => mailboxes.id, { onDelete: "cascade" }),
  address: citext("address").notNull(),
  displayName: text("display_name").notNull(),
  replyTo: citext("reply_to"),
  verifiedAt: ts("verified_at"),
  codeHash: text("code_hash"),
  codeExpiresAt: ts("code_expires_at"),
  codeAttempts: integer("code_attempts").notNull().default(0),
  smtpHost: text("smtp_host"),
  smtpPort: integer("smtp_port"),
  /** ssl (implicit TLS, usually 465) | starttls (usually 587) */
  smtpSecurity: text("smtp_security"),
  smtpUsername: text("smtp_username"),
  smtpPasswordEnc: text("smtp_password_enc"),
  lastError: text("last_error"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("send_as_unique").on(t.mailboxId, t.address)]);

/** Account forwarding destinations (at most 3 per mailbox). Mail is forwarded only after the recipient confirms. */
export const forwardingAddresses = pgTable("forwarding_addresses", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references((): AnyPgColumn => mailboxes.id, { onDelete: "cascade" }),
  address: citext("address").notNull(),
  verifiedAt: ts("verified_at"),
  /** Who added it: a delegate's forwarding stops when their access to the mailbox does. */
  createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("forwarding_addresses_unique").on(t.mailboxId, t.address)]);

/**
 * Admin mail policies: named rule sets (who users may send to / receive from,
 * sending limits, attachment rules, external forwarding). Each organization
 * has exactly one default policy, which applies to every mailbox without an
 * explicit assignment. `rules` is validated by policyRulesSchema (mail/policy.ts).
 */
export const mailPolicies = pgTable("mail_policies", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  isDefault: boolean("is_default").notNull().default(false),
  rules: jsonb("rules").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [
  index("mail_policies_org_idx").on(t.orgId),
  uniqueIndex("mail_policies_one_default").on(t.orgId).where(sql`${t.isDefault}`),
  uniqueIndex("mail_policies_unique_name").on(t.orgId, sql`lower(${t.name})`),
]);

/** Organization-wide spam control lists: allowed senders skip spam filtering, blocked senders are refused. */
export const orgListType = pgEnum("org_list_type", ["allow", "block"]);
export const orgListKind = pgEnum("org_list_kind", ["email", "domain", "ip"]);
export const orgSenderLists = pgTable("org_sender_lists", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  list: orgListType("list").notNull(),
  kind: orgListKind("kind").notNull(),
  value: citext("value").notNull(), // address, bare domain, or IP address
  note: text("note").notNull().default(""),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("org_sender_lists_unique").on(t.orgId, t.value)]);

/** Inbound mail held by spam control for an administrator to release or delete. */
export const quarantinedMessages = pgTable("quarantined_messages", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  rawBlobKey: text("raw_blob_key").notNull(),
  mailFrom: citext("mail_from"),
  fromAddress: citext("from_address"),
  fromName: text("from_name"),
  subject: text("subject").notNull().default(""),
  snippet: text("snippet").notNull().default(""),
  reason: text("reason").notNull().default(""),
  score: real("score"),
  remoteIp: text("remote_ip"),
  sizeBytes: integer("size_bytes").notNull().default(0),
  /** Listed in the recipient's quarantine digest at this time (null = not yet). */
  digestedAt: ts("digested_at"),
  createdAt: createdAt(),
}, (t) => [index("quarantined_org_idx").on(t.orgId, t.createdAt), index("quarantined_mailbox_idx").on(t.mailboxId, t.createdAt)]);

/** Messages people reported as phishing (mail/phishing-reports.ts), migration 0123. */
export const phishingReports = pgTable("phishing_reports", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  messageId: uuid("message_id").references((): AnyPgColumn => messages.id, { onDelete: "set null" }),
  reporterUserId: uuid("reporter_user_id").references(() => users.id, { onDelete: "set null" }),
  messageIdHeader: text("message_id_header"),
  fromAddress: text("from_address"),
  fromName: text("from_name"),
  subject: text("subject").notNull().default(""),
  snippet: text("snippet").notNull().default(""),
  /** open | released | deleted */
  status: text("status").$type<"open" | "released" | "deleted">().notNull().default("open"),
  resolvedByUserId: uuid("resolved_by_user_id").references(() => users.id, { onDelete: "set null" }),
  resolvedAt: ts("resolved_at"),
  createdAt: createdAt(),
}, (t) => [index("phishing_reports_org_idx").on(t.orgId, t.status, t.createdAt), index("phishing_reports_msgid_idx").on(t.orgId, t.messageIdHeader),
  uniqueIndex("phishing_reports_once_idx").on(t.mailboxId, t.messageId)]);

/**
 * Copies of permanently deleted mail, kept for a while when the organization turns it on
 * (Admin → Retention). Filled by a database trigger on messages, so every deletion path counts.
 * No foreign key to the mailbox: the copy outlives it.
 */
export const preservedMessages = pgTable("preserved_messages", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull(),
  mailboxAddress: text("mailbox_address").notNull(),
  messageIdHeader: text("message_id_header"),
  subject: text("subject").notNull().default(""),
  fromAddress: text("from_address"),
  toList: jsonb("to_list").$type<AddressJson[]>().notNull().default([]),
  receivedAt: ts("received_at").notNull(),
  rawBlobKey: text("raw_blob_key").notNull(),
  sizeBytes: integer("size_bytes").notNull().default(0),
  deletedAt: ts("deleted_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
}, (t) => [index("preserved_messages_org_idx").on(t.orgId, t.deletedAt)]);

/** eDiscovery review: a reviewer's tag on a message within a case. */
export const ediscoveryReview = pgTable("ediscovery_review", {
  caseId: uuid("case_id").notNull(),
  messageId: uuid("message_id").notNull(),
  /** relevant | not_relevant | privileged | follow_up */
  tag: text("tag").notNull(),
  taggedBy: uuid("tagged_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.caseId, t.messageId] })]);

/** Viruses the scanner found: refused inbound mail, blocked uploads and sends, infected imports (Admin → Security). */
export const virusDetections = pgTable("virus_detections", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
  /** inbound | import | upload | mail_app */
  source: text("source").notNull(),
  signature: text("signature").notNull(),
  filename: text("filename"),
  sender: text("sender"),
  subject: text("subject"),
  createdAt: createdAt(),
}, (t) => [index("virus_detections_org_idx").on(t.orgId, t.createdAt)]);

export const mailboxAliases = pgTable("mailbox_aliases", {
  address: citext("address").primaryKey(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [index("mailbox_aliases_mailbox_idx").on(t.mailboxId)]);

/**
 * Group (distribution list) addresses. Mail sent to the address is delivered
 * to every member mailbox. `access` decides who may send to the group:
 * public = anyone, org = anyone in the organization, members = group members,
 * moderators = group moderators only.
 */
export const groupAccess = pgEnum("group_access", ["public", "org", "members", "moderators"]);
export const groupRole = pgEnum("group_role", ["moderator", "member"]);
export const mailGroups = pgTable("mail_groups", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  domainId: uuid("domain_id").notNull().references(() => domains.id, { onDelete: "restrict" }),
  address: citext("address").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  access: groupAccess("access").notNull().default("org"),
  /** Mail from anyone but a moderator waits for a moderator's approval. */
  moderated: boolean("moderated").notNull().default(false),
  /** Policies for the group's members (see mail/group-policy.ts): a mail policy for members without their own, */
  policyId: uuid("policy_id").references((): AnyPgColumn => mailPolicies.id, { onDelete: "set null" }),
  /** two-factor required for members, */
  requireMfa: boolean("require_mfa").notNull().default(false),
  /** and a spam threshold for members' incoming mail (null = the organization's). */
  spamThreshold: doublePrecision("spam_threshold"),
  /** Group provisioning (admin/group-provisioning.ts): "scim" or "directory" when an outside source manages the group, with its id there. */
  provisionedBy: text("provisioned_by"),
  externalId: text("external_id"),
  /**
   * Group archive (mail/group-archive.ts): a mailbox of kind "group" that keeps a copy of
   * every message sent to the group, readable by its members. Turned off = mailbox disabled.
   */
  archiveMailboxId: uuid("archive_mailbox_id").references((): AnyPgColumn => mailboxes.id, { onDelete: "set null" }),
  /** Group calendar (apps/group-calendar.ts): what members may do — view or edit; null = no group calendar shown. Moderators always edit. */
  calendarAccess: text("calendar_access").$type<"view" | "edit">(),
  createdAt: createdAt(),
}, (t) => [index("mail_groups_org_idx").on(t.orgId), index("mail_groups_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
  index("mail_groups_address_trgm_idx").using("gin", sql`(address::text) gin_trgm_ops`), uniqueIndex("mail_groups_provisioned").on(t.orgId, t.provisionedBy, t.externalId).where(sql`${t.provisionedBy} is not null`)]);

/** Group members outside the organization: group mail is relayed to them. */
export const mailGroupExternalMembers = pgTable("mail_group_external_members", {
  groupId: uuid("group_id").notNull().references(() => mailGroups.id, { onDelete: "cascade" }),
  email: citext("email").notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.groupId, t.email] })]);

/** Groups inside groups: mail to the parent also reaches the child's members. */
export const mailGroupNested = pgTable("mail_group_nested", {
  groupId: uuid("group_id").notNull().references(() => mailGroups.id, { onDelete: "cascade" }),
  memberGroupId: uuid("member_group_id").notNull().references(() => mailGroups.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.groupId, t.memberGroupId] })]);

/** Mail held for a moderated group. */
export const mailGroupHeld = pgTable("mail_group_held", {
  id: id(),
  groupId: uuid("group_id").notNull().references(() => mailGroups.id, { onDelete: "cascade" }),
  rawBlobKey: text("raw_blob_key").notNull(),
  mailFrom: text("mail_from"),
  fromAddress: text("from_address"),
  subject: text("subject").notNull().default(""),
  snippet: text("snippet").notNull().default(""),
  decision: text("decision"), // approved | rejected
  decidedBy: uuid("decided_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  decidedAt: ts("decided_at"),
  createdAt: createdAt(),
}, (t) => [index("mail_group_held_group_idx").on(t.groupId, t.createdAt)]);

export const mailGroupMembers = pgTable("mail_group_members", {
  groupId: uuid("group_id").notNull().references(() => mailGroups.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  role: groupRole("role").notNull().default("member"),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.groupId, t.mailboxId] }), index("mail_group_members_mailbox_idx").on(t.mailboxId)]);

export const mailboxAccess = pgTable("mailbox_access", {
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  permission: mailboxPermission("permission").notNull(),
  /** Who gave this access (drizzle/0119): "admin" (an administrator; shared mailbox members) or "owner" (the owner delegated it, mail/delegation.ts). */
  grantedVia: text("granted_via").$type<"admin" | "owner">().notNull().default("admin"),
  grantedBy: uuid("granted_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  /** A delegate who may send: "as" the mailbox or "on_behalf" (Sender: names them); null follows mailboxes.send_mode. */
  sendMode: text("send_mode").$type<"as" | "on_behalf">(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.mailboxId, t.userId] }), index("mailbox_access_user_idx").on(t.userId)]);

// ---------------------------------------------------------------- mail
export const folders = pgTable("folders", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  parentId: uuid("parent_id"),
  name: text("name").notNull(),
  kind: folderKind("kind").notNull().default("custom"),
  position: integer("position").notNull().default(0),
  color: text("color"),
  /** IMAP: UIDVALIDITY and the next UID; messages.imap_uid is assigned by a trigger (migration 0015). */
  uidValidity: integer("uid_validity").notNull().default(sql`(floor(random() * 2000000000) + 1)::int`),
  uidNext: integer("uid_next").notNull().default(1),
  subscribed: boolean("subscribed").notNull().default(true),
  /** IMAP CONDSTORE: raised when a message leaves the folder, so HIGHESTMODSEQ moves on deletions too (migration 0057). */
  modseqFloor: bigint("modseq_floor", { mode: "number" }).notNull().default(0),
  /** IMAP QRESYNC: imap_vanished is complete only for mod-sequences above this (older entries are pruned). Migration 0059. */
  vanishedFloor: bigint("vanished_floor", { mode: "number" }).notNull().default(0),
  createdAt: createdAt(),
}, (t) => [
  index("folders_mailbox_idx").on(t.mailboxId),
  uniqueIndex("folders_unique_name").on(t.mailboxId, sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000'::uuid)`, sql`lower(${t.name})`),
  uniqueIndex("folders_unique_system").on(t.mailboxId, t.kind).where(sql`${t.kind} <> 'custom'`),
]);

/**
 * IMAP QRESYNC (RFC 7162): UIDs that left a folder (moved, deleted, expunged) and the mod-sequence
 * of that change, so a mail app can be told which messages vanished since it last synced.
 * Filled by triggers (migration 0059); maintenance prunes entries after 90 days and raises folders.vanished_floor.
 */
/** Exchange ActiveSync (access/eas): each phone or app that syncs, per person. */
export const easDevices = pgTable("eas_devices", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: text("device_id").notNull(),
  deviceType: text("device_type").notNull().default(""),
  userAgent: text("user_agent"),
  /** Settings → DeviceInformation (model, OS, friendly name), as the device reported it. */
  info: jsonb("info").$type<Record<string, string>>().notNull().default({}),
  /** The final policy key the device acknowledged (Provision phase 2); every other command must send it (X-MS-PolicyKey). */
  policyKey: text("policy_key"),
  /** The temporary key of Provision phase 1, until the device acknowledges the policy with it. */
  pendingPolicyKey: text("pending_policy_key"),
  /** When the temporary key was handed out: a repeated phase 1 within minutes gets the same key (concurrent requests). */
  pendingPolicyKeyAt: ts("pending_policy_key_at"),
  /** How the device last signed in: the app password's id (revoked with Block, and after a wipe), or null. */
  appPasswordId: uuid("app_password_id"),
  /** "app_password" or "password" (the account password: blocking the device doesn't stop that password). */
  signedInWith: text("signed_in_with").$type<"app_password" | "password">(),
  /** allowed; blocked (403); wipe_pending (the next Provision tells it to wipe); wiped (it confirmed; then refused). */
  status: text("status").$type<"allowed" | "blocked" | "wipe_pending" | "wiped">().notNull().default("allowed"),
  wipeRequestedAt: ts("wipe_requested_at"),
  wipedAt: ts("wiped_at"),
  /** The last Ping's folders and heartbeat (a Ping without a body repeats it). */
  lastPing: jsonb("last_ping").$type<{ heartbeat: number; folders: string[] } | null>(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.deviceId] })]);

/**
 * ActiveSync sync state: for each device and collection ("folders" for the folder list), what the device has
 * at its current sync key, and at the one before (a device that didn't get the last answer repeats it).
 * Snapshots map item ids to versions.
 */
export const easSyncStates = pgTable("eas_sync_states", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: text("device_id").notNull(),
  collectionId: text("collection_id").notNull(),
  syncKey: integer("sync_key").notNull(),
  snapshot: jsonb("snapshot").$type<Record<string, string>>().notNull().default({}),
  prevSyncKey: integer("prev_sync_key"),
  prevSnapshot: jsonb("prev_snapshot").$type<Record<string, string>>(),
  /** Options the device last asked for (FilterType), so a Ping compares against the same window. */
  filterType: integer("filter_type").notNull().default(0),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.deviceId, t.collectionId] })]);

/**
 * ActiveSync item state of a collection (everything but "folders", whose small list stays in eas_sync_states):
 * one row per item version the device has, valid from the sync key that added it up to (not including) the key
 * that replaced or removed it. The state at a key is the rows with key_added <= key < key_removed, so a Sync
 * round writes only what changed, and the previous key's state can still be read for a repeated request.
 */
export const easItems = pgTable("eas_items", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: text("device_id").notNull(),
  collectionId: text("collection_id").notNull(),
  itemId: text("item_id").notNull(),
  version: text("version").notNull(),
  keyAdded: integer("key_added").notNull(),
  keyRemoved: integer("key_removed"),
}, (t) => [primaryKey({ columns: [t.userId, t.deviceId, t.collectionId, t.itemId, t.keyAdded] })]);

/**
 * ActiveSync Add commands a device sent (ClientId → ServerId), by the sync key the round produced: when the
 * device repeats that round (it never got the answer), the stored answer is replayed instead of adding again.
 */
export const easClientIds = pgTable("eas_client_ids", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  deviceId: text("device_id").notNull(),
  collectionId: text("collection_id").notNull(),
  clientId: text("client_id").notNull(),
  serverId: text("server_id").notNull(),
  syncKey: integer("sync_key").notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.deviceId, t.collectionId, t.clientId] })]);

/**
 * JMAP (access/jmap.ts): messages deleted for good, so Email/changes can report them. Filled by a trigger on
 * deleting messages (migration 0089); entries older than 30 days are pruned, and older states start over.
 */
export const jmapDestroyed = pgTable("jmap_destroyed", {
  mailboxId: uuid("mailbox_id").notNull(),
  messageId: uuid("message_id").notNull(),
  conversationId: uuid("conversation_id"),
  modseq: bigint("modseq", { mode: "number" }).notNull().default(sql`nextval('imap_modseq_seq')`),
  createdAt: createdAt(),
}, (t) => [index("jmap_destroyed_mailbox_modseq_idx").on(t.mailboxId, t.modseq)]);

export const imapVanished = pgTable("imap_vanished", {
  folderId: uuid("folder_id").notNull().references(() => folders.id, { onDelete: "cascade" }),
  uid: integer("uid").notNull(),
  modseq: bigint("modseq", { mode: "number" }).notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.folderId, t.uid] }), index("imap_vanished_folder_modseq_idx").on(t.folderId, t.modseq)]);

/**
 * BIMI logos of outside senders, by the domain whose BIMI record was looked up
 * (mail/bimi.ts). Fetched in the background after authenticated mail arrives;
 * status "ok" rows have a validated SVG in the blob store, the others remember
 * why there is no logo so the lookup isn't repeated for every message.
 */
export const bimiLogos = pgTable("bimi_logos", {
  domain: citext("domain").primaryKey(),
  status: text("status").$type<"ok" | "none" | "invalid" | "error">().notNull(),
  blobKey: text("blob_key"),
  /** The record's l= URL (what was fetched). */
  url: text("url"),
  note: text("note"),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
});

/**
 * Folder sharing: one folder of a mailbox shown to a colleague in the same organization.
 * read = open and download; write = also mark read/unread and flag; delete = also move to the owner's Trash.
 * Only that folder (no subfolders, tags, search across the mailbox or sending) is reachable through a share.
 */
export const folderShares = pgTable("folder_shares", {
  id: id(),
  folderId: uuid("folder_id").notNull().references(() => folders.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  permission: text("permission").notNull().default("read"),
  sharedBy: uuid("shared_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("folder_shares_unique").on(t.folderId, t.userId), index("folder_shares_user_idx").on(t.userId)]);

/**
 * Outlook .pst imports (Settings → Import mail). The file is uploaded in chunks to a temporary file,
 * then the worker imports it in time slices; progress.cursor says where to continue.
 * status: uploading → queued → running ⇄ queued → done | failed | stopped
 */
export const mailImports = pgTable("mail_imports", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  folderId: uuid("folder_id").notNull().references(() => folders.id, { onDelete: "cascade" }),
  fileName: text("file_name").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  receivedBytes: bigint("received_bytes", { mode: "number" }).notNull().default(0),
  status: text("status").notNull().default("uploading"),
  progress: jsonb("progress").$type<{ imported: number; duplicates: number; skipped: number; folders: number; errors: string[]; cursor?: { folder: number; child: number } }>()
    .notNull().default({ imported: 0, duplicates: 0, skipped: 0, folders: 0, errors: [] }),
  error: text("error"),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
}, (t) => [index("mail_imports_mailbox_idx").on(t.mailboxId, t.createdAt)]);

/**
 * Large attachments: files over the attachment limit, sent as a download link (mail/large-files.ts).
 * The file lives at STORAGE_LOCAL_DIR/large/<id>; the link's token is stored only as a hash.
 * status: uploading → ready → (revoked | expired, file deleted)
 */
export const largeFiles = pgTable("large_files", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  receivedBytes: bigint("received_bytes", { mode: "number" }).notNull().default(0),
  status: text("status").notNull().default("uploading"),
  tokenHash: text("token_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  maxDownloads: integer("max_downloads"),
  downloadCount: integer("download_count").notNull().default(0),
  lastDownloadAt: ts("last_download_at"),
  scanStatus: text("scan_status").notNull().default("unscanned"),
  createdAt: createdAt(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("large_files_token").on(t.tokenHash), index("large_files_mailbox_idx").on(t.mailboxId, t.createdAt)]);

export const tags = pgTable("tags", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("tags_unique_name").on(t.mailboxId, sql`lower(${t.name})`)]);

export const conversations = pgTable("conversations", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  subjectKey: text("subject_key").notNull(),
  lastMessageAt: ts("last_message_at").notNull().defaultNow(),
  /** Muted (mail/mute.ts): new mail in the conversation skips the Inbox (archived, read) unless it is to this mailbox alone. */
  mutedAt: ts("muted_at"),
  createdAt: createdAt(),
}, (t) => [index("conversations_mailbox_idx").on(t.mailboxId, t.lastMessageAt)]);

export type AddressJson = { name?: string; address: string };
/** Outcome of recalling a sent message, by recipient mailbox address. */
export type RecallResult = {
  /** Unread copies that were removed. */
  recalled: string[];
  /** Copies already read: left in place. */
  alreadyRead: string[];
  /** Copies kept because the mailbox is on legal hold or under minimum retention. */
  kept: string[];
  /** Recipients outside the sender's organization: can't be recalled. */
  outside: string[];
};

export const messages = pgTable("messages", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  folderId: uuid("folder_id").notNull().references(() => folders.id, { onDelete: "restrict" }),
  conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
  direction: messageDirection("direction").notNull(),
  messageIdHeader: text("message_id_header"),
  inReplyTo: text("in_reply_to"),
  references: jsonb("references").$type<string[]>().notNull().default([]),
  subject: text("subject").notNull().default(""),
  fromAddress: citext("from_address"),
  fromName: text("from_name"),
  toList: jsonb("to_list").$type<AddressJson[]>().notNull().default([]),
  ccList: jsonb("cc_list").$type<AddressJson[]>().notNull().default([]),
  bccList: jsonb("bcc_list").$type<AddressJson[]>().notNull().default([]),
  replyTo: jsonb("reply_to").$type<AddressJson[]>().notNull().default([]),
  snippet: text("snippet").notNull().default(""),
  textBody: text("text_body"),
  htmlBody: text("html_body"), // sanitized on ingest; re-sanitized on render
  sizeBytes: integer("size_bytes").notNull().default(0),
  rawBlobKey: text("raw_blob_key"),
  sentAt: ts("sent_at"),
  receivedAt: ts("received_at").notNull().defaultNow(),
  isRead: boolean("is_read").notNull().default(false),
  flag: flagKind("flag").notNull().default("none"),
  priority: priorityKind("priority").notNull().default("normal"),
  hasAttachments: boolean("has_attachments").notNull().default(false),
  isArchived: boolean("is_archived").notNull().default(false),
  isAnswered: boolean("is_answered").notNull().default(false),
  isForwarded: boolean("is_forwarded").notNull().default(false),
  /** IMAP CONDSTORE mod-sequence: from imap_modseq_seq, bumped by triggers on every flag, tag or folder change (migration 0057). */
  imapModseq: bigint("imap_modseq", { mode: "number" }).notNull().default(sql`nextval('imap_modseq_seq')`),
  readReceiptRequested: boolean("read_receipt_requested").notNull().default(false),
  /** S/MIME (mail/smime.ts): what the sender asked for (sign / encrypt), or what was found on incoming mail. */
  smime: jsonb("smime").$type<{ request?: { sign: boolean; encrypt: boolean }; status?: import("../mail/smime").SmimeStatus }>(),
  /** OpenPGP (mail/pgp.ts): what was asked for when sending, and what was found when receiving. */
  pgp: jsonb("pgp").$type<{ request?: { sign: boolean; encrypt: boolean }; status?: import("../mail/pgp").PgpStatus }>(),
  /** Confidential mail (mail/confidential.ts): recipients read it on this server, until it expires or is revoked. */
  confidential: jsonb("confidential").$type<{ expiresDays: number; passcode: boolean; expiresAt?: string; revokedAt?: string }>(),
  snoozedUntil: ts("snoozed_until"),
  /** When the message came back into view (unsnoozed by hand): JMAP reports it as created again. */
  returnedAt: ts("returned_at"),
  snoozeReturnFolderId: uuid("snooze_return_folder_id"),
  trashedFromFolderId: uuid("trashed_from_folder_id"),
  trashedAt: ts("trashed_at"),
  scheduledSendAt: ts("scheduled_send_at"),
  /** Recurring scheduled send: when this occurrence goes out, the next one is queued (see send-repeat.ts). */
  /** Plain-text mail: the exact text sendMessage appended (filter signatures, organization signature, disclaimer), so undo send can take it off again. */
  sendAppendedText: text("send_appended_text"),
  sendRepeat: jsonb("send_repeat").$type<{ freq: "daily" | "weekdays" | "weekly" | "monthly"; timeZone: string; endsOn?: string; remaining?: number; dayOfMonth?: number }>(),
  spamScore: real("spam_score"),
  authResults: jsonb("auth_results").$type<Record<string, string>>(),
  headers: jsonb("headers").$type<Array<[string, string]>>(),
  /** Sent messages: when the sender recalled it, and what happened per recipient (mail/recall.ts). */
  recalledAt: ts("recalled_at"),
  recallResult: jsonb("recall_result").$type<RecallResult>(),
  /** Shared mailboxes: who is looking after this message, and who marked it handled (and when). */
  assignedUserId: uuid("assigned_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  handledByUserId: uuid("handled_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  handledAt: ts("handled_at"),
  /** Who sent it from the web app (shared mailboxes: for "on behalf of"). */
  sentByUserId: uuid("sent_by_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  /** IMAP UID within its folder (assigned by trigger on insert and on every folder change). */
  imapUid: integer("imap_uid"),
  /** IMAP \Deleted flag (removed by EXPUNGE). */
  imapDeleted: boolean("imap_deleted").notNull().default(false),
  /** Smart views (mail/smart-views.ts, migration 0104): received bulk mail is a newsletter or a notification; null otherwise. */
  category: text("category").$type<"newsletter" | "notification">(),
  /** The user took it out of the smart views ("Not a newsletter"; migration 0106): never categorized again. */
  categoryLocked: boolean("category_locked").notNull().default(false),
  searchVector: tsvector("search_vector").generatedAlwaysAs(
    sql`setweight(to_tsvector('simple', coalesce(subject, '')), 'A') ||
        setweight(to_tsvector('simple', coalesce(from_name, '') || ' ' || coalesce(from_address::text, '')), 'B') ||
        setweight(to_tsvector('simple', coalesce(text_body, '')), 'C')`,
  ),
  createdAt: createdAt(),
}, (t) => [
  index("messages_folder_list_idx").on(t.mailboxId, t.folderId, t.receivedAt.desc()),
  index("messages_conversation_idx").on(t.conversationId, t.receivedAt),
  index("messages_unread_idx").on(t.mailboxId, t.folderId).where(sql`${t.isRead} = false`),
  index("messages_msgid_idx").on(t.mailboxId, t.messageIdHeader),
  // Every copy of a reported message in the organization (mail/phishing-reports.ts), migration 0123.
  index("messages_msgid_header_idx").on(t.messageIdHeader).where(sql`${t.messageIdHeader} is not null`),
  index("messages_snooze_idx").on(t.snoozedUntil).where(sql`${t.snoozedUntil} is not null`),
  index("messages_scheduled_send_idx").on(t.scheduledSendAt).where(sql`${t.scheduledSendAt} is not null`),
  index("messages_search_idx").using("gin", t.searchVector),
  // "Subject contains" searches (ilike '%word%'), migration 0116.
  index("messages_subject_trgm_idx").using("gin", t.subject.op("gin_trgm_ops")),
  index("messages_imap_idx").on(t.folderId, t.imapUid),
  index("messages_folder_modseq_idx").on(t.folderId, t.imapModseq),
  index("messages_category_idx").on(t.mailboxId, t.category, t.receivedAt.desc()).where(sql`${t.category} is not null`),
  // The newsletter re-check walks newsletters in id order (mail/smart-views.ts recheckNewsletters), migration 0114.
  index("messages_newsletter_id_idx").on(t.id).where(sql`${t.category} = 'newsletter'`),
  // The admin mail log: an organization's sent mail by time (admin/mail-log.ts), migration 0118.
  index("messages_outbound_sent_idx").on(t.mailboxId, t.sentAt.desc()).where(sql`${t.direction} = 'outbound' and ${t.sentAt} is not null`),
]);

/** App passwords: for mail clients (IMAP, POP, SMTP), required when two-factor is on. Only a SHA-256 is stored. */
export const appPasswords = pgTable("app_passwords", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull().unique(),
  lastUsedAt: ts("last_used_at"),
  lastUsedIp: text("last_used_ip"),
  createdAt: createdAt(),
}, (t) => [index("app_passwords_user_idx").on(t.userId)]);

export const messageTags = pgTable("message_tags", {
  messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  tagId: uuid("tag_id").notNull().references(() => tags.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.messageId, t.tagId] }), index("message_tags_tag_idx").on(t.tagId)]);

export const attachments = pgTable("attachments", {
  id: id(),
  messageId: uuid("message_id").references(() => messages.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  blobKey: text("blob_key").notNull(), // sha256 → content-addressed, deduplicated storage
  contentId: text("content_id"),
  isInline: boolean("is_inline").notNull().default(false),
  scanStatus: text("scan_status").notNull().default("unscanned"),
  /** Text of text-based files, for the attachment: search operator (see attachment-text.ts). */
  textContent: text("text_content"),
  createdAt: createdAt(),
}, (t) => [index("attachments_message_idx").on(t.messageId), index("attachments_mailbox_idx").on(t.mailboxId, t.createdAt),
  // The attachments browser (mail/attachment-files.ts): a mailbox's files, joined to their messages.
  index("attachments_mailbox_files_idx").on(t.mailboxId, t.messageId).where(sql`${t.isInline} = false`),
  // Uploads not in a message yet (mail/pending-uploads.ts), migration 0116.
  index("attachments_unattached_idx").on(t.mailboxId, t.createdAt).where(sql`${t.messageId} is null`)]);

export const deliveries = pgTable("deliveries", {
  id: id(),
  messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  recipient: citext("recipient").notNull(),
  state: deliveryState("state").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  remoteResponse: text("remote_response"),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  /**
   * A local recipient's copy (delivered into their mailbox here) rather than a remote delivery; set when the delivery
   * is created (migration 0114). Null for rows made before: not known (sendState then looks at the jobs).
   */
  local: boolean("local"),
  updatedAt: updatedAt(),
}, (t) => [index("deliveries_message_idx").on(t.messageId)]);

// ---------------------------------------------------------------- automation
export const filters = pgTable("filters", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  direction: filterDirection("direction").notNull(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  position: integer("position").notNull().default(0),
  match: filterMatch("match").notNull().default("all"),
  /** match = "pattern": e.g. "(1 or 2) and not 3", numbers referring to conditions in order. */
  pattern: text("pattern"),
  conditions: jsonb("conditions").$type<unknown[]>().notNull().default([]),
  actions: jsonb("actions").$type<unknown[]>().notNull().default([]),
  stopProcessing: boolean("stop_processing").notNull().default(false),
  matchCount: integer("match_count").notNull().default(0),
  /** Made from this Sieve script (mail/sieve.ts): replaced whenever the script changes, removed with it. */
  sieveScriptId: uuid("sieve_script_id").references((): AnyPgColumn => sieveScripts.id, { onDelete: "cascade" }),
  /** Who last saved it: a delegate's forwarding and auto-reply filters stop when their access to the mailbox does. */
  createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [index("filters_mailbox_idx").on(t.mailboxId, t.direction, t.position)]);

/** Sieve scripts mail apps upload over ManageSieve (access/managesieve.ts), kept as sent. One may be active. */
export const sieveScripts = pgTable("sieve_scripts", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  content: text("content").notNull(),
  active: boolean("active").notNull().default(false),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("sieve_scripts_name_idx").on(t.mailboxId, t.name)]);

/** Auto-archive: mail in a folder older than N days is archived (hidden from the folder, kept in Archived) by the hourly maintenance job. */
export const autoArchiveRules = pgTable("auto_archive_rules", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  folderId: uuid("folder_id").notNull().references(() => folders.id, { onDelete: "cascade" }),
  olderThanDays: integer("older_than_days").notNull(),
  skipUnread: boolean("skip_unread").notNull().default(true),
  skipFlagged: boolean("skip_flagged").notNull().default(true),
  lastRunAt: ts("last_run_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("auto_archive_rules_folder_idx").on(t.mailboxId, t.folderId)]);

export const filterRuns = pgTable("filter_runs", {
  id: id(),
  filterId: uuid("filter_id").notNull().references(() => filters.id, { onDelete: "cascade" }),
  messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
  actions: jsonb("actions").$type<unknown[]>().notNull(),
  createdAt: createdAt(),
}, (t) => [index("filter_runs_filter_idx").on(t.filterId, t.createdAt)]);

export const senderLists = pgTable("sender_lists", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  listType: senderListType("list_type").notNull(),
  value: citext("value").notNull(), // full address or @domain
  createdAt: createdAt(),
}, (t) => [uniqueIndex("sender_lists_unique").on(t.mailboxId, t.listType, t.value)]);

/** Mailing lists this mailbox unsubscribed from (mail/unsubscribe.ts), keyed by List-Id or sender address. */
export const mailUnsubscribes = pgTable("mail_unsubscribes", {
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  listKey: citext("list_key").notNull(),
  /** one_click (RFC 8058 POST by the server), mailto (an email sent from the mailbox) or link (the sender's page, opened by the person). */
  method: text("method").notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.mailboxId, t.listKey] })]);

/** "Remind me if no reply" on a sent message (mail/reply-reminders.ts). */
export const replyReminders = pgTable("reply_reminders", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  messageId: uuid("message_id").notNull().unique().references(() => messages.id, { onDelete: "cascade" }),
  /** Who is reminded. */
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  remindAt: ts("remind_at").notNull(),
  /** pending → replied (someone answered in time) or reminded (nobody did). */
  status: text("status").notNull().default("pending"),
  createdAt: createdAt(),
}, (t) => [index("reply_reminders_mailbox_idx").on(t.mailboxId)]);

export const vacationResponders = pgTable("vacation_responders", {
  mailboxId: uuid("mailbox_id").primaryKey().references(() => mailboxes.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  startsAt: ts("starts_at"),
  endsAt: ts("ends_at"),
  subject: text("subject").notNull().default(""),
  body: text("body").notNull().default(""),
  externalBody: text("external_body"),
  replyToOrg: boolean("reply_to_org").notNull().default(true),
  replyToExternal: boolean("reply_to_external").notNull().default(true),
  externalScope: text("external_scope").notNull().default("all"), // all | contacts | non_contacts
  intervalDays: integer("interval_days").notNull().default(0), // 0 = once for the whole period
  directOnly: boolean("direct_only").notNull().default(false),
  /** Days of the week (0 = Sunday … 6, in the owner's time zone) on which it replies; null = every day. */
  activeDays: integer("active_days").array(),
  /** Also reply while the owner has a calendar event marked "Out of office" (in a calendar they own). */
  calendarLinked: boolean("calendar_linked").notNull().default(false),
  /** Who last saved it (a delegate's reply is switched off when they lose access: auth/authz.ts). */
  updatedBy: uuid("updated_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
});

export const vacationLog = pgTable("vacation_log", {
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  sender: citext("sender").notNull(),
  lastSentAt: ts("last_sent_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.mailboxId, t.sender] })]);

/**
 * Organization signature templates (Admin → Signatures): one branded signature with fields filled in per person.
 * scope: who it applies to (everyone, some domains, some groups); the most specific match wins (group, then domain,
 * then everyone), then position. mode: "default" = offered as the person's signature, which they may change;
 * "auto" = added to every message when it is sent (also from mail apps), not shown while writing;
 * "locked" = shown read-only while writing and added to every message. Images are cid:sigasset-<id>@relaymail.
 */
export const orgSignatureTemplates = pgTable("org_signature_templates", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  html: text("html").notNull(),
  scopeKind: text("scope_kind").notNull().default("org"),
  scopeIds: jsonb("scope_ids").$type<string[]>().notNull().default([]),
  mode: text("mode").notNull().default("default"),
  /** Also for replies and forwards (otherwise new messages only). */
  inReplies: boolean("in_replies").notNull().default(true),
  enabled: boolean("enabled").notNull().default(true),
  position: integer("position").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("org_signature_templates_org_idx").on(t.orgId)]);

/** Images used by signature templates (logos, banners), sent inside each message as inline parts. */
export const orgSignatureAssets = pgTable("org_signature_assets", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  blobKey: text("blob_key").notNull(),
  createdAt: createdAt(),
}, (t) => [index("org_signature_assets_org_idx").on(t.orgId)]);

export const signatures = pgTable("signatures", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  html: text("html").notNull(),
  defaultForNew: jsonb("default_for_new").$type<string[]>().notNull().default([]), // mailbox/alias addresses
  defaultForReply: jsonb("default_for_reply").$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

/** Saved searches: named search queries shown in the folder pane. Shared by everyone who can open the mailbox. */
export const savedSearches = pgTable("saved_searches", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  query: text("query").notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("saved_searches_unique_name").on(t.mailboxId, sql`lower(${t.name})`)]);

/**
 * External accounts a person connects (Gmail, Outlook…). New mail is fetched
 * over IMAP on a schedule (job `external.sync`); the source is never changed.
 * sync_state: per source folder, UIDVALIDITY + highest UID already fetched.
 */
export const externalAccounts = pgTable("external_accounts", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  /** The external address, shown in the UI ("ann@gmail.com"). */
  email: text("email").notNull().default(""),
  /** imap, or pop3 (Inbox only; read-only, nothing is deleted on the server). */
  protocol: text("protocol").notNull().default("imap"),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  secure: boolean("secure").notNull().default(true),
  username: text("username").notNull(),
  passwordEnc: text("password_enc").notNull(),
  targetFolderId: uuid("target_folder_id").references(() => folders.id, { onDelete: "set null" }),
  syncState: jsonb("sync_state").$type<Record<string, { uidValidity: string; lastUid: number; /** POP3: unique ids already fetched (or skipped) that are still on the server. */ uidls?: string[]; /** POP3: the first pass ("last 30 days") hasn't finished; `since` is its cutoff (ms). */ initial?: boolean; since?: number | null }>>().notNull().default({}),
  /** active | paused | error (needs the person's attention, e.g. a changed password) */
  status: text("status").notNull().default("active"),
  /** inbox: only the source Inbox; all: every folder, as subfolders of the target folder. */
  folderScope: text("folder_scope").notNull().default("inbox"),
  intervalMinutes: integer("interval_minutes").notNull().default(10),
  /** First sync: new (only mail arriving from now), recent (last 30 days) or all. */
  initialSync: text("initial_sync").notNull().default("recent"),
  /** password, or oauth (IMAP with XOAUTH2: oauthProvider microsoft | google, oauthEnc the encrypted token set). Migration 0124. */
  authKind: text("auth_kind").notNull().default("password"),
  oauthProvider: text("oauth_provider"),
  oauthEnc: text("oauth_enc"),
  /** periodic (fetch every intervalMinutes) or once (a one-time import: status becomes "done" after the first full pass). */
  mode: text("mode").notNull().default("periodic"),
  /** POP3: false deletes each message on the server once it is safely copied here. */
  leaveOnServer: boolean("leave_on_server").notNull().default(true),
  /** Failed runs in a row (not counting a rejected password): the next run waits longer each time. */
  failCount: integer("fail_count").notNull().default(0),
  messagesImported: integer("messages_imported").notNull().default(0),
  lastSyncAt: ts("last_sync_at"),
  lastSuccessAt: ts("last_success_at"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("external_accounts_mailbox_idx").on(t.mailboxId)]);

// ---------------------------------------------------------------- contacts
export const contacts = pgTable("contacts", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "cascade" }), // null = organization contact
  firstName: text("first_name").notNull().default(""),
  lastName: text("last_name").notNull().default(""),
  displayName: text("display_name").notNull(),
  emails: jsonb("emails").$type<string[]>().notNull().default([]),
  phones: jsonb("phones").$type<string[]>().notNull().default([]),
  company: text("company"),
  jobTitle: text("job_title"),
  address: text("address"),
  birthday: text("birthday"),
  groups: jsonb("groups").$type<string[]>().notNull().default([]),
  favorite: boolean("favorite").notNull().default(false),
  notes: text("notes"),
  /** Photo (PNG/JPEG/WebP) in the blob store. */
  photoKey: text("photo_key"),
  photoType: text("photo_type"),
  /** In Trash since; permanently deleted 30 days later. */
  deletedAt: ts("deleted_at"),
  /** vCard UID (null: the contact's id is used). */
  uid: text("uid"),
  ...davColumns(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("contacts_owner_idx").on(t.orgId, t.ownerUserId), index("contacts_dav_name_idx").on(t.ownerUserId, t.davName)]);

export const recipientStats = pgTable("recipient_stats", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  address: citext("address").notNull(),
  name: text("name"),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: ts("last_used_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.address] })]);

// ---------------------------------------------------------------- platform
export const jobs = pgTable("jobs", {
  id: id(),
  queue: text("queue").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  status: jobStatus("status").notNull().default("pending"),
  runAt: ts("run_at").notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(8),
  lockedAt: ts("locked_at"),
  lockedBy: text("locked_by"),
  lastError: text("last_error"),
  dedupeKey: text("dedupe_key"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
  /** Times a worker shutting down handed it back (platform/jobs.ts releaseJobs). */
  releases: integer("releases").notNull().default(0),
}, (t) => [
  index("jobs_ready_idx").on(t.status, t.runAt).where(sql`${t.status} = 'pending'`),
  uniqueIndex("jobs_dedupe_idx").on(t.queue, t.dedupeKey).where(sql`${t.dedupeKey} is not null and ${t.status} in ('pending','running')`),
]);

export const auditLogs = pgTable("audit_logs", {
  id: id(),
  orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  ip: text("ip"),
  meta: jsonb("meta").$type<Record<string, unknown>>(),
  createdAt: createdAt(),
}, (t) => [
  index("audit_logs_org_idx").on(t.orgId, t.createdAt),
  // Per-address limits on public actions (password reset requests, sign-ups).
  index("audit_logs_action_ip_idx").on(t.action, t.ip, t.createdAt),
]);

/** Permalink to one message (Reader → Share link): who can open it, until when; revocable. Only the token's hash is stored. */
export const messageShares = pgTable("message_shares", {
  id: id(),
  messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  tokenHash: text("token_hash").notNull().unique(),
  /** "org": signed-in people of the organization; "anyone": anyone with the link. */
  access: text("access").notNull().default("org"),
  includeAttachments: boolean("include_attachments").notNull().default(false),
  expiresAt: ts("expires_at"),
  revokedAt: ts("revoked_at"),
  viewCount: integer("view_count").notNull().default(0),
  lastViewedAt: ts("last_viewed_at"),
  createdAt: createdAt(),
}, (t) => [index("message_shares_message_idx").on(t.messageId)]);

/** Secrets the platform generates for itself (e.g. the Web Push signing key), encrypted with APP_ENCRYPTION_KEY. */
export const platformSecrets = pgTable("platform_secrets", {
  key: text("key").primaryKey(),
  valueEnc: text("value_enc").notNull(),
  createdAt: createdAt(),
});

/**
 * Personal API tokens (api/tokens.ts): scripts and integrations call the JSON API as the person with
 * `Authorization: Bearer rm_…`. Only the token's SHA-256 is stored; it's shown once when created.
 */
export const apiTokens = pgTable("api_tokens", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  /** The first characters, to recognise it in the list. */
  prefix: text("prefix").notNull(),
  /** read: GET requests only; write: also changes and sending. */
  access: text("access").$type<"read" | "write">().notNull(),
  expiresAt: ts("expires_at"),
  lastUsedAt: ts("last_used_at"),
  lastUsedIp: text("last_used_ip"),
  createdAt: createdAt(),
}, (t) => [index("api_tokens_user_idx").on(t.userId)]);

/** Webhooks (platform/webhooks.ts): signed HTTPS POSTs to a person's endpoint when things happen in their mailbox. */
export const webhooks = pgTable("webhooks", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  secretEnc: text("secret_enc").notNull(),
  /** message.received, message.sent, message.bounced */
  events: jsonb("events").$type<string[]>().notNull(),
  description: text("description").notNull().default(""),
  /** Turned off after too many failed deliveries in a row (or by the person). */
  disabledAt: ts("disabled_at"),
  failures: integer("failures").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [index("webhooks_mailbox_idx").on(t.mailboxId)]);

export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: id(),
  webhookId: uuid("webhook_id").notNull().references(() => webhooks.id, { onDelete: "cascade" }),
  event: text("event").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  /** pending, delivered, failed (gave up) */
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  responseStatus: integer("response_status"),
  error: text("error"),
  createdAt: createdAt(),
  deliveredAt: ts("delivered_at"),
}, (t) => [index("webhook_deliveries_hook_idx").on(t.webhookId, t.createdAt)]);

/**
 * Outbound TLS sessions per recipient domain and day, for the TLS reports we send (RFC 8460,
 * mail/tls-report.ts). Only domains with a policy (MTA-STS enforce, or DANE) are counted.
 */
export const tlsRptSessions = pgTable("tls_rpt_sessions", {
  day: text("day").notNull(),
  domain: citext("domain").notNull(),
  policyType: text("policy_type").$type<"sts" | "tlsa">().notNull(),
  policyStrings: jsonb("policy_strings").$type<string[]>().notNull().default([]),
  mxHosts: jsonb("mx_hosts").$type<string[]>().notNull().default([]),
  success: integer("success").notNull().default(0),
  failures: jsonb("failures").$type<{ resultType: string; mxHost: string; count: number }[]>().notNull().default([]),
  reportedAt: ts("reported_at"),
}, (t) => [primaryKey({ columns: [t.day, t.domain, t.policyType] })]);

/** Blocklist (DNSBL) results for the sending IPs and the organizations' domains (mail/reputation.ts). */
export const reputationChecks = pgTable("reputation_checks", {
  target: text("target").notNull(),
  list: text("list").notNull(),
  kind: text("kind").$type<"ip" | "domain">().notNull(),
  listed: boolean("listed").notNull(),
  /** The list's answer (127.0.0.x), or why it couldn't be checked. */
  detail: text("detail"),
  listedSince: ts("listed_since"),
  checkedAt: ts("checked_at").notNull(),
}, (t) => [primaryKey({ columns: [t.target, t.list] })]);

/** Mail merge (mail/mail-merge.ts): one message, personalized for each row of a spreadsheet. */
export const mailMerges = pgTable("mail_merges", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  fromAddress: citext("from_address").notNull(),
  subject: text("subject").notNull(),
  html: text("html").notNull(),
  attachmentIds: jsonb("attachment_ids").$type<string[]>().notNull().default([]),
  /** queued, sending, paused (sending limit reached; resumes by itself), done, cancelled */
  status: text("status").notNull().default("queued"),
  note: text("note"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("mail_merges_mailbox_idx").on(t.mailboxId, t.createdAt)]);

export const mailMergeRecipients = pgTable("mail_merge_recipients", {
  id: id(),
  mergeId: uuid("merge_id").notNull().references(() => mailMerges.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  email: citext("email").notNull(),
  fields: jsonb("fields").$type<Record<string, string>>().notNull(),
  /** The sent message (its deliveries say whether it arrived). */
  messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
  error: text("error"),
  sentAt: ts("sent_at"),
}, (t) => [index("mail_merge_recipients_merge_idx").on(t.mergeId, t.position)]);

/** Shared mailboxes: internal notes on a conversation, visible to the mailbox's members only (mail/assignment.ts). */
export const messageNotes = pgTable("message_notes", {
  id: id(),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  /** The conversation the note belongs to (or, without one, the message). */
  conversationId: uuid("conversation_id"),
  messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  body: text("body").notNull(),
  createdAt: createdAt(),
}, (t) => [index("message_notes_conv_idx").on(t.mailboxId, t.conversationId), index("message_notes_msg_idx").on(t.messageId)]);

/** Each running service process says it's alive every minute (platform/heartbeat.ts), for Admin console → Status. */
export const serviceHeartbeats = pgTable("service_heartbeats", {
  instance: text("instance").primaryKey(),
  kind: text("kind").notNull(),
  host: text("host").notNull(),
  startedAt: ts("started_at").notNull(),
  lastSeenAt: ts("last_seen_at").notNull(),
  /** Worker only: outgoing mail is held by its relay settings (null: not known). */
  outgoingPaused: boolean("outgoing_paused"),
  /** Inbound SMTP only: why it runs without TLS (no readable certificate); null when TLS is fine or not known. */
  tlsProblem: text("tls_problem"),
});

/**
 * Mailbox backups (admin/backups.ts): one row per snapshot file in BACKUP_DIR. mailboxId has no
 * foreign key on purpose: a snapshot outlives its mailbox.
 */
export const backupSnapshots = pgTable("backup_snapshots", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull(),
  address: citext("address").notNull(),
  displayName: text("display_name").notNull(),
  file: text("file").notNull(),
  messageCount: integer("message_count").notNull(),
  contactCount: integer("contact_count").notNull().default(0),
  eventCount: integer("event_count").notNull().default(0),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  createdAt: createdAt(),
}, (t) => [index("backup_snapshots_mailbox_idx").on(t.orgId, t.mailboxId, t.createdAt)]);

export const backupRestores = pgTable("backup_restores", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  snapshotId: uuid("snapshot_id").notNull().references(() => backupSnapshots.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
  /** What to restore: mail (missing messages), contacts, calendar. */
  parts: jsonb("parts").$type<{ mail: boolean; contacts: boolean; calendar: boolean }>().notNull(),
  status: text("status").notNull().default("pending"),
  restored: jsonb("restored").$type<{ messages: number; contacts: number; events: number; skipped: number }>().notNull().default({ messages: 0, contacts: 0, events: 0, skipped: 0 }),
  folderName: text("folder_name"),
  error: text("error"),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("backup_restores_org_idx").on(t.orgId, t.createdAt)]);

/** A person's S/MIME certificates with their private keys (mail/smime.ts), the key encrypted with APP_ENCRYPTION_KEY. */
export const smimeCertificates = pgTable("smime_certificates", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  emails: jsonb("emails").$type<string[]>().notNull(),
  name: text("name").notNull(),
  issuer: text("issuer").notNull(),
  serial: text("serial").notNull(),
  fingerprint: text("fingerprint").notNull(),
  notBefore: ts("not_before").notNull(),
  notAfter: ts("not_after").notNull(),
  certPem: text("cert_pem").notNull(),
  chainPem: text("chain_pem").notNull().default(""),
  keyEnc: text("key_enc").notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("smime_certificates_fp_idx").on(t.userId, t.fingerprint)]);

/** Certificate authorities an organization trusts for S/MIME, besides the built-in roots (e.g. its own CA). */
export const smimeTrustedCas = pgTable("smime_trusted_cas", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  fingerprint: text("fingerprint").notNull(),
  certPem: text("cert_pem").notNull(),
  notAfter: ts("not_after").notNull(),
  addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("smime_trusted_cas_idx").on(t.orgId, t.fingerprint)]);

/** Other people's S/MIME certificates, collected from correctly signed mail, for encrypting to them. */
export const smimePublicCerts = pgTable("smime_public_certs", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  email: citext("email").notNull(),
  name: text("name").notNull(),
  issuer: text("issuer").notNull(),
  fingerprint: text("fingerprint").notNull(),
  notAfter: ts("not_after").notNull(),
  certPem: text("cert_pem").notNull(),
  trusted: boolean("trusted").notNull().default(false),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("smime_public_certs_idx").on(t.orgId, t.email, t.fingerprint)]);

/** Web Push subscriptions (platform/web-push.ts): one per browser or installed app a person turned notifications on in. */
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  /** "Chrome on Windows" etc., for the list in Settings. */
  device: text("device").notNull(),
  failures: integer("failures").notNull().default(0),
  lastSuccessAt: ts("last_success_at"),
  createdAt: createdAt(),
}, (t) => [index("push_subscriptions_user_idx").on(t.userId)]);

export const notifications = pgTable("notifications", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  body: text("body"),
  link: text("link"),
  readAt: ts("read_at"),
  createdAt: createdAt(),
}, (t) => [index("notifications_user_idx").on(t.userId, t.createdAt)]);

// ---------------------------------------------------------------- productivity apps
export const taskPriority = pgEnum("task_priority", ["high", "medium", "low", "none"]);
export const taskStatus = pgEnum("task_status", ["open", "in_progress", "completed"]);

export const calendars = pgTable("calendars", {
  id: id(),
  /** The owner; null for a group calendar (apps/group-calendar.ts), which belongs to groupId instead. */
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  groupId: uuid("group_id").unique().references((): AnyPgColumn => mailGroups.id, { onDelete: "cascade" }),
  /** Subscription link (apps/calendar-feed.ts): SHA-256 of its secret token, and what it shows (full details or busy times). */
  feedTokenHash: text("feed_token_hash").unique(),
  feedDetail: text("feed_detail").$type<"full" | "busy">(),
  name: text("name").notNull(),
  color: text("color").notNull().default("#2563eb"),
  isDefault: boolean("is_default").notNull().default(false),
  visible: boolean("visible").notNull().default(true),
  /** CalDAV: the URL name a device chose when it created this calendar (null: its id is used). */
  davSlug: text("dav_slug"),
  createdAt: createdAt(),
}, (t) => [index("calendars_user_idx").on(t.userId), uniqueIndex("calendars_dav_slug_idx").on(t.userId, t.davSlug)]);

/** A calendar shared with someone in the same organization. */
export const calendarShares = pgTable("calendar_shares", {
  calendarId: uuid("calendar_id").notNull().references(() => calendars.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  /** free_busy: only busy times; view: all details; edit: add, change and delete events (no guest invitations). */
  permission: text("permission").notNull().default("view"),
  /** Shown in the recipient's calendar list and views. */
  visible: boolean("visible").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.calendarId, t.userId] }), index("calendar_shares_user_idx").on(t.userId)]);

/** Group calendars someone has hidden from their calendar list. */
export const groupCalendarHidden = pgTable("group_calendar_hidden", {
  calendarId: uuid("calendar_id").notNull().references(() => calendars.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.calendarId, t.userId] })]);

export type Attendee = { email: string; name?: string; status: "needs_action" | "accepted" | "declined" | "tentative" };

export const events = pgTable("events", {
  id: id(),
  calendarId: uuid("calendar_id").notNull().references(() => calendars.id, { onDelete: "cascade" }),
  uid: text("uid").notNull(), // iCalendar UID (stable across import/export)
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  location: text("location").notNull().default(""),
  startsAt: ts("starts_at").notNull(),
  endsAt: ts("ends_at").notNull(),
  allDay: boolean("all_day").notNull().default(false),
  timezone: text("timezone").notNull().default("UTC"),
  rrule: text("rrule"), // RFC 5545 subset: FREQ, INTERVAL, COUNT, UNTIL, BYDAY
  exdates: jsonb("exdates").$type<string[]>().notNull().default([]),
  /**
   * Invitation copies: the organizer's own cancelled dates (EXDATE) as last received. The copy's other exdates are
   * the person's own (dates they declined, dates kept as changed events), so an organizer who restores a date
   * shows it again while the person's own declines stay. Empty for events the user organizes.
   */
  organizerExdates: jsonb("organizer_exdates").$type<string[]>().notNull().default([]),
  reminderMinutes: integer("reminder_minutes"),
  /** busy | free | out_of_office (out of office can turn on the vacation reply). */
  showAs: text("show_as").notNull().default("busy"),
  attendees: jsonb("attendees").$type<Attendee[]>().notNull().default([]),
  organizer: citext("organizer"), // null = owned by this user; otherwise an invitation copy from this organizer
  sequence: integer("sequence").notNull().default(0), // iTIP SEQUENCE, bumped on every organizer update
  /** Guests' "propose new time" (iTIP COUNTER), waiting for the organizer. */
  proposals: jsonb("proposals").$type<{ email: string; name?: string; startsAt: string; endsAt: string; comment?: string; receivedAt: string }[]>().notNull().default([]),
  ...davColumns(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("events_calendar_time_idx").on(t.calendarId, t.startsAt), uniqueIndex("events_uid_idx").on(t.calendarId, t.uid),
  uniqueIndex("events_dav_name_idx").on(t.calendarId, t.davName)]);

/**
 * CalDAV / CardDAV change log, written by database triggers on events, contacts and dav_resources, so
 * every change (web, devices, invitations, imports) reaches devices' incremental sync. `collection`:
 * "cal:<calendarId>", "ab:<ownerUserId>" or "ab-org:<orgId>". The sync token is the highest seq.
 */
export const davChanges = pgTable("dav_changes", {
  seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  collection: text("collection").notNull(),
  name: text("name").notNull(),
  deleted: boolean("deleted").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [index("dav_changes_collection_idx").on(t.collection, t.seq)]);

/** One row: change-log entries up to `floor` were pruned, so sync tokens below it are no longer valid. */
export const davSyncState = pgTable("dav_sync_state", {
  id: integer("id").primaryKey().default(1),
  floor: bigint("floor", { mode: "number" }).notNull().default(0),
});

/** Resources devices store that Bishnoi doesn't model (Apple contact groups), kept as sent. */
export const davResources = pgTable("dav_resources", {
  id: id(),
  collection: text("collection").notNull(),
  name: text("name").notNull(),
  uid: text("uid"),
  raw: text("raw").notNull(),
  davVersion: integer("dav_version").notNull().default(0),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("dav_resources_name_idx").on(t.collection, t.name)]);

export const tasks = pgTable("tasks", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  parentId: uuid("parent_id"),
  list: text("list").notNull().default("Personal"),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  priority: taskPriority("priority").notNull().default("none"),
  status: taskStatus("status").notNull().default("open"),
  dueAt: ts("due_at"),
  completedAt: ts("completed_at"),
  reminderAt: ts("reminder_at"),
  reminderVia: text("reminder_via").notNull().default("both"), // both | notification | email
  sourceMessageId: uuid("source_message_id"),
  position: integer("position").notNull().default(0),
  /** Someone in the organization doing the task (sees it in their list and can update its status). */
  assigneeUserId: uuid("assignee_user_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  /** Repeating task: completing it creates the next one (daily | weekdays | weekly | monthly | yearly). */
  repeat: text("repeat"),
  /** The next task its completion created (a repeating task completed again after reopening doesn't make another). */
  nextTaskId: uuid("next_task_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("tasks_user_idx").on(t.userId, t.status), index("tasks_parent_idx").on(t.parentId), index("tasks_assignee_idx").on(t.assigneeUserId)]);

export const notes = pgTable("notes", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: text("title").notNull().default(""),
  html: text("html").notNull().default(""),
  text: text("text").notNull().default(""),
  color: text("color").notNull().default("default"),
  pinned: boolean("pinned").notNull().default(false),
  /** Notebook the note belongs to. */
  notebook: text("notebook").notNull().default("Notes"),
  /** Remind me about this note (notification and email). */
  remindAt: ts("remind_at"),
  sourceMessageId: uuid("source_message_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("notes_user_idx").on(t.userId, t.updatedAt)]);

/** A note shared with a colleague, to view or to edit (see apps/note-sharing.ts). */
export const noteShares = pgTable("note_shares", {
  noteId: uuid("note_id").notNull().references(() => notes.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  canEdit: boolean("can_edit").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.noteId, t.userId] }), index("note_shares_user_idx").on(t.userId)]);

/** Files attached to notes and tasks (see apps/app-files.ts). owner_kind: note | task. */
export const appFiles = pgTable("app_files", {
  id: id(),
  ownerKind: text("owner_kind").notNull(),
  ownerId: uuid("owner_id").notNull(),
  uploadedBy: uuid("uploaded_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  filename: text("filename").notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  blobKey: text("blob_key").notNull(),
  scanStatus: text("scan_status").notNull().default("unscanned"),
  createdAt: createdAt(),
}, (t) => [index("app_files_owner_idx").on(t.ownerKind, t.ownerId),
  index("app_files_chat_uploader_idx").on(t.uploadedBy).where(sql`${t.ownerKind} in ('chat', 'chat-draft')`)]); // 0105: chat file quota

export const bookmarks = pgTable("bookmarks", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  collection: text("collection").notNull().default("Unsorted"),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  favorite: boolean("favorite").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [index("bookmarks_user_idx").on(t.userId, t.collection)]);

/**
 * A bookmark collection (and the collections inside it) shared with a colleague
 * (apps/bookmark-sharing.ts): to view, or to add, change and delete its bookmarks.
 */
export const bookmarkShares = pgTable("bookmark_shares", {
  id: id(),
  ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  collection: text("collection").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  canEdit: boolean("can_edit").notNull().default(false),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("bookmark_shares_unique").on(t.ownerId, t.collection, t.userId), index("bookmark_shares_user_idx").on(t.userId)]);

// ---------------------------------------------------------------- streams (team collaboration)
export const streamRole = pgEnum("stream_role", ["moderator", "member"]);

export const streamGroups = pgTable("stream_groups", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  color: text("color").notNull().default("#2563eb"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  /** Post by email: members' mail to this address becomes a post (null = off). */
  postAddress: text("post_address").unique(),
  createdAt: createdAt(),
}, (t) => [index("stream_groups_org_idx").on(t.orgId)]);

export const streamMembers = pgTable("stream_members", {
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: streamRole("role").notNull().default("member"),
  lastReadAt: ts("last_read_at").notNull().defaultNow(),
  joinedAt: ts("joined_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index("stream_members_user_idx").on(t.userId)]);

export type SharedEmail = { subject: string; from: string; date: string; html: string; snippet: string };

export const streamPosts = pgTable("stream_posts", {
  id: id(),
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
  text: text("text").notNull().default(""),
  html: text("html").notNull().default(""),
  sharedEmail: jsonb("shared_email").$type<SharedEmail>(),
  pinned: boolean("pinned").notNull().default(false),
  /** Set on a group space's activity entry (apps/group-spaces.ts; 0120): what happened, shown in the reader's language. */
  activity: jsonb("activity").$type<StreamActivity>(),
  createdAt: createdAt(),
  editedAt: ts("edited_at"),
}, (t) => [index("stream_posts_group_idx").on(t.groupId, t.createdAt)]);

export const streamComments = pgTable("stream_comments", {
  id: id(),
  postId: uuid("post_id").notNull().references(() => streamPosts.id, { onDelete: "cascade" }),
  authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
  text: text("text").notNull(),
  html: text("html").notNull(),
  createdAt: createdAt(),
  editedAt: ts("edited_at"),
}, (t) => [index("stream_comments_post_idx").on(t.postId, t.createdAt)]);

export const streamLikes = pgTable("stream_likes", {
  postId: uuid("post_id").notNull().references(() => streamPosts.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.postId, t.userId] })]);

// ---------------------------------------------------------------- group spaces: a Streams group's tasks, events and notes (apps/group-spaces.ts; 0120)
export type StreamActivity = {
  kind: "task" | "event" | "note"; action: "created" | "assigned" | "status" | "changed" | "deleted"; id: string; title: string;
  status?: "open" | "in_progress" | "done";
};
export const streamTasks = pgTable("stream_tasks", {
  id: id(),
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  notes: text("notes").notNull().default(""),
  priority: text("priority").$type<"high" | "medium" | "low" | "none">().notNull().default("none"),
  status: text("status").$type<"open" | "in_progress" | "done">().notNull().default("open"),
  dueAt: ts("due_at"),
  completedAt: ts("completed_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("stream_tasks_group_idx").on(t.groupId, t.status)]);

export const streamTaskAssignees = pgTable("stream_task_assignees", {
  taskId: uuid("task_id").notNull().references(() => streamTasks.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.taskId, t.userId] }), index("stream_task_assignees_user_idx").on(t.userId)]);

export const streamTaskComments = pgTable("stream_task_comments", {
  id: id(),
  taskId: uuid("task_id").notNull().references(() => streamTasks.id, { onDelete: "cascade" }),
  authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
  text: text("text").notNull(),
  createdAt: createdAt(),
}, (t) => [index("stream_task_comments_task_idx").on(t.taskId, t.createdAt)]);

export const streamEvents = pgTable("stream_events", {
  id: id(),
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  uid: text("uid").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  location: text("location").notNull().default(""),
  startsAt: ts("starts_at").notNull(),
  endsAt: ts("ends_at").notNull(),
  allDay: boolean("all_day").notNull().default(false),
  timezone: text("timezone").notNull().default("UTC"),
  rrule: text("rrule"),
  exdates: jsonb("exdates").$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("stream_events_group_idx").on(t.groupId, t.startsAt)]);

export const streamEventRsvps = pgTable("stream_event_rsvps", {
  eventId: uuid("event_id").notNull().references(() => streamEvents.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  status: text("status").$type<"accepted" | "tentative" | "declined">().notNull(),
  updatedAt: updatedAt(),
}, (t) => [primaryKey({ columns: [t.eventId, t.userId] })]);

/** Groups whose events someone turned off in their Calendar (shown by default). */
export const streamCalendarHidden = pgTable("stream_calendar_hidden", {
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.groupId, t.userId] })]);

export const streamNotes = pgTable("stream_notes", {
  id: id(),
  groupId: uuid("group_id").notNull().references(() => streamGroups.id, { onDelete: "cascade" }),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  title: text("title").notNull().default(""),
  html: text("html").notNull().default(""),
  text: text("text").notNull().default(""),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("stream_notes_group_idx").on(t.groupId, t.updatedAt)]);

// ---------------------------------------------------------------- reports + retention
/**
 * Daily mail counters per organization (and mailbox when known), written by the
 * mail pipeline so reports survive message deletion. Metrics: received, spam,
 * quarantined, rejected, sent, external_recipients, bounced.
 */
export const mailStatsDaily = pgTable("mail_stats_daily", {
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  day: text("day").notNull(), // YYYY-MM-DD (UTC)
  metric: text("metric").notNull(),
  mailboxId: uuid("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
  count: integer("count").notNull().default(0),
}, (t) => [
  uniqueIndex("mail_stats_daily_key").on(t.orgId, t.day, t.metric, sql`coalesce(${t.mailboxId}, '00000000-0000-0000-0000-000000000000'::uuid)`),
  index("mail_stats_daily_org_day").on(t.orgId, t.day),
]);

/**
 * Retention rules: permanently delete mail older than `days` in the chosen
 * folder kinds, for everyone or for selected mailboxes. Mailboxes on legal
 * hold and mail inside the organization's minimum retention are never deleted.
 */
export const retentionPolicies = pgTable("retention_policies", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  folderKinds: jsonb("folder_kinds").$type<string[]>().notNull(),
  days: integer("days").notNull(),
  appliesToAll: boolean("applies_to_all").notNull().default(true),
  /** Optional filters: only mail with any of these tags (by name, any mailbox) … */
  tagNames: jsonb("tag_names").$type<string[]>().notNull().default([]),
  /** … and/or only mail from any of these senders (an address, or a domain for everyone there). */
  senders: jsonb("senders").$type<string[]>().notNull().default([]),
  lastRunAt: ts("last_run_at"),
  lastDeleted: integer("last_deleted").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("retention_policies_org_idx").on(t.orgId)]);

export const retentionPolicyMembers = pgTable("retention_policy_members", {
  policyId: uuid("policy_id").notNull().references(() => retentionPolicies.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.policyId, t.mailboxId] })]);

// ---------------------------------------------------------------- migration + eDiscovery
/**
 * Admin mail migration: a batch copies mail from one IMAP server into
 * organization mailboxes. Each account maps a source login to a destination
 * mailbox; the `migration.account` job copies it folder by folder and is
 * resumable (per-folder UIDVALIDITY + last copied UID in `folder_state`).
 */
export const migrations = pgTable("migrations", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  secure: boolean("secure").notNull().default(true),
  /** { skipSpamTrash, since (YYYY-MM-DD) | null, excludeFolders: string[] } */
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
  /** imap (any server), microsoft or google (IMAP with XOAUTH2; host and port are the provider's). Migration 0124. */
  provider: text("provider").notNull().default("imap"),
  /** password | consent (each account signs in once) | service (the organization's app reads every mailbox). */
  authMode: text("auth_mode").notNull().default("password"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("migrations_org_idx").on(t.orgId)]);

/** The organization's sign-in app per provider (migration/oauth.ts). Secrets are encrypted; never returned. Migration 0124. */
export const migrationOauthApps = pgTable("migration_oauth_apps", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  /** microsoft | google */
  provider: text("provider").notNull(),
  clientId: text("client_id").notNull().default(""),
  clientSecretEnc: text("client_secret_enc"),
  /** Microsoft: the directory (tenant) id or domain; "common" for personal and work accounts alike. */
  tenantId: text("tenant_id"),
  /** Google: the service account key (JSON, encrypted) for domain-wide delegation. */
  serviceAccountEnc: text("service_account_enc"),
  serviceAccountEmail: text("service_account_email"),
  /** People may import their own mailbox from this provider (Settings → External accounts). */
  allowUserImport: boolean("allow_user_import").notNull().default(false),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [uniqueIndex("migration_oauth_apps_org_provider").on(t.orgId, t.provider)]);

/** Provider sign-ins in progress: the state parameter (hashed), its purpose and PKCE verifier (encrypted). Used once. */
export const migrationOauthStates = pgTable("migration_oauth_states", {
  id: id(),
  stateHash: text("state_hash").notNull(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  /** admin_account | user_import */
  purpose: text("purpose").notNull(),
  target: jsonb("target").$type<Record<string, unknown>>().notNull().default({}),
  verifierEnc: text("verifier_enc").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("migration_oauth_states_hash").on(t.stateHash), index("migration_oauth_states_expires").on(t.expiresAt)]);

export type MigrationFolderState = { uidValidity: string; lastUid: number; total: number; imported: number; skipped: number; localFolderId?: string };

export const migrationAccounts = pgTable("migration_accounts", {
  id: id(),
  migrationId: uuid("migration_id").notNull().references(() => migrations.id, { onDelete: "cascade" }),
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  username: text("username").notNull(),
  passwordEnc: text("password_enc").notNull(),
  /** Consent sign-in (provider migrations): the encrypted token set. Migration 0124. */
  oauthEnc: text("oauth_enc"),
  /** pending (not started) | queued | running | done | failed | stopped */
  status: text("status").notNull().default("pending"),
  folderState: jsonb("folder_state").$type<Record<string, MigrationFolderState>>().notNull().default({}),
  messagesTotal: integer("messages_total").notNull().default(0),
  messagesImported: integer("messages_imported").notNull().default(0),
  messagesSkipped: integer("messages_skipped").notNull().default(0),
  bytesImported: bigint("bytes_imported", { mode: "number" }).notNull().default(0),
  lastError: text("last_error"),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("migration_accounts_migration_idx").on(t.migrationId), uniqueIndex("migration_accounts_unique").on(t.migrationId, t.mailboxId, t.username)]);

/** eDiscovery: a case groups searches and exports, and every content access is audit-logged against it. */
export const ediscoveryCases = pgTable("ediscovery_cases", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  status: text("status").notNull().default("open"), // open | closed
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  closedAt: ts("closed_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("ediscovery_cases_org_idx").on(t.orgId)]);

export const ediscoverySearches = pgTable("ediscovery_searches", {
  id: id(),
  caseId: uuid("case_id").notNull().references(() => ediscoveryCases.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** Search language (search-query.ts), e.g. `from:a@b.com "invoice" after:2025-01-01`. */
  query: text("query").notNull().default(""),
  allMailboxes: boolean("all_mailboxes").notNull().default(true),
  mailboxIds: jsonb("mailbox_ids").$type<string[]>().notNull().default([]),
  includeSpamTrash: boolean("include_spam_trash").notNull().default(true),
  lastRunAt: ts("last_run_at"),
  lastCount: integer("last_count"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (t) => [index("ediscovery_searches_case_idx").on(t.caseId)]);

export const ediscoveryExports = pgTable("ediscovery_exports", {
  id: id(),
  caseId: uuid("case_id").notNull().references(() => ediscoveryCases.id, { onDelete: "cascade" }),
  searchId: uuid("search_id").references(() => ediscoverySearches.id, { onDelete: "set null" }),
  /** Snapshot of the search at export time, so the export stays explainable if the search changes. */
  criteria: jsonb("criteria").$type<Record<string, unknown>>().notNull(),
  status: text("status").notNull().default("pending"), // pending | running | done | failed
  messageCount: integer("message_count").notNull().default(0),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
  blobKey: text("blob_key"),
  manifestBlobKey: text("manifest_blob_key"),
  /** The same mail as one .eml per message (mailbox/folder/…), with the manifest, in a ZIP. */
  zipBlobKey: text("zip_blob_key"),
  error: text("error"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  finishedAt: ts("finished_at"),
}, (t) => [index("ediscovery_exports_case_idx").on(t.caseId)]);

/** The learned spam filter (mail/spam-learning.ts): token counts per organization, never message text. */
export const spamTokens = pgTable("spam_tokens", {
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  spam: integer("spam").notNull().default(0),
  ham: integer("ham").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.orgId, t.token] })]);

/** How many spam and wanted messages the organization's filter has learned from. */
export const spamCorpus = pgTable("spam_corpus", {
  orgId: uuid("org_id").primaryKey().references(() => organizations.id, { onDelete: "cascade" }),
  spamMessages: integer("spam_messages").notNull().default(0),
  hamMessages: integer("ham_messages").notNull().default(0),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Messages the filter learned from, and as what (so a change of mind unlearns first). */
export const spamTrained = pgTable("spam_trained", {
  messageId: uuid("message_id").primaryKey().references(() => messages.id, { onDelete: "cascade" }),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  trainedAt: ts("trained_at").notNull().defaultNow(),
});

/** Rooms and equipment people book with events (apps/resources.ts). */
export const calendarResources = pgTable("calendar_resources", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind").$type<"room" | "equipment">().notNull().default("room"),
  capacity: integer("capacity"),
  location: text("location").notNull().default(""),
  description: text("description").notNull().default(""),
  /** Bookings wait for one of the approvers (apps/resource-approvals.ts), migration 0123. */
  requiresApproval: boolean("requires_approval").notNull().default(false),
  approverUserIds: jsonb("approver_user_ids").$type<string[]>().notNull().default([]),
  archivedAt: ts("archived_at"),
  createdAt: createdAt(),
}, (t) => [index("calendar_resources_org_idx").on(t.orgId)]);

/** A resource booked by an event (all its occurrences). */
export const resourceBookings = pgTable("resource_bookings", {
  resourceId: uuid("resource_id").notNull().references(() => calendarResources.id, { onDelete: "cascade" }),
  eventId: uuid("event_id").notNull().references(() => events.id, { onDelete: "cascade" }),
  /** confirmed | pending (an approver hasn't decided; holds the slot as tentative) | declined (frees it). Migration 0123. */
  status: text("status").$type<"confirmed" | "pending" | "declined">().notNull().default("confirmed"),
  /** The event's time and repeat rule the request or decision was for (a moved event asks again). */
  timing: text("timing"),
  decidedByUserId: uuid("decided_by_user_id").references(() => users.id, { onDelete: "set null" }),
  decidedAt: ts("decided_at"),
  note: text("note").notNull().default(""),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.resourceId, t.eventId] }), index("resource_bookings_event_idx").on(t.eventId)]);

/** Files attached to an event (apps/event-attachments.ts): attachment rows with no message, kept while linked. Migration 0123. */
export const eventAttachments = pgTable("event_attachments", {
  eventId: uuid("event_id").notNull().references(() => events.id, { onDelete: "cascade" }),
  attachmentId: uuid("attachment_id").notNull().references(() => attachments.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.eventId, t.attachmentId] }), index("event_attachments_attachment_idx").on(t.attachmentId)]);

/** Public scheduling links (apps/booking-pages.ts): /book/<slug>. */
export const bookingPages = pgTable("booking_pages", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  calendarId: uuid("calendar_id").references(() => calendars.id, { onDelete: "set null" }),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  description: text("description").notNull().default(""),
  durationMinutes: integer("duration_minutes").notNull().default(30),
  bufferMinutes: integer("buffer_minutes").notNull().default(0),
  hours: jsonb("hours").$type<Record<string, { start: string; end: string }[]>>().notNull(),
  timezone: text("timezone").notNull().default("UTC"),
  minNoticeHours: integer("min_notice_hours").notNull().default(4),
  maxDaysAhead: integer("max_days_ahead").notNull().default(30),
  location: text("location").notNull().default(""),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
}, (t) => [index("booking_pages_user_idx").on(t.userId)]);

/** Confidential mail (mail/confidential.ts): one personal link per recipient of a confidential message. */
export const secureLinks = pgTable("secure_links", {
  id: id(),
  messageId: uuid("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  recipient: citext("recipient").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  codeHash: text("code_hash"),
  codeExpiresAt: ts("code_expires_at"),
  codeTries: integer("code_tries").notNull().default(0),
  viewedAt: ts("viewed_at"),
  createdAt: createdAt(),
}, (t) => [index("secure_links_message_idx").on(t.messageId)]);

/** People's own OpenPGP keys (mail/pgp.ts); the private key encrypted with the server's key. */
export const pgpKeys = pgTable("pgp_keys", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  fingerprint: text("fingerprint").notNull(),
  emails: jsonb("emails").$type<string[]>().notNull(),
  publicArmored: text("public_armored").notNull(),
  privateEnc: text("private_enc").notNull(),
  expiresAt: ts("expires_at"),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("pgp_keys_user_fp_idx").on(t.userId, t.fingerprint)]);

/** Others' OpenPGP public keys an organization knows (Autocrypt, import, Web Key Directory). */
export const pgpPublicKeys = pgTable("pgp_public_keys", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  email: citext("email").notNull(),
  fingerprint: text("fingerprint").notNull(),
  armored: text("armored").notNull(),
  source: text("source").$type<"autocrypt" | "import" | "wkd">().notNull(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("pgp_public_keys_idx").on(t.orgId, t.email, t.fingerprint)]);

/**
 * The server's relay refusing our login (535), one row (id 1, migration 0114): until when held deliveries don't try it
 * (mail/relay-breaker.ts). probe_at: one delivery is trying it now; detail: the relay's answer, for the operator only.
 */
export const relayBreaker = pgTable("relay_breaker", {
  id: integer("id").primaryKey().default(1),
  failures: integer("failures").notNull().default(0),
  refusedUntil: ts("refused_until"),
  probeAt: ts("probe_at"),
  detail: text("detail"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Side effects of handling one message that must happen once even when it is handled again (mail/once.ts). */
export const mailOnce = pgTable("mail_once", {
  key: text("key").primaryKey(),
  /** What the claimed side effect produced (a send key: the message it sent), migration 0110. */
  ref: text("ref"),
  createdAt: createdAt(),
}, (t) => [index("mail_once_created_idx").on(t.createdAt)]);

// ---------------------------------------------------------------- team chat (server/chat, migration 0101)
/**
 * Conversations inside one organization: direct (two people, dm_key = the two user ids sorted, so there is one per
 * pair), group (a few people) and channels (named; public = any active member of the organization may join,
 * private = by invitation only).
 */
export const chatConversations = pgTable("chat_conversations", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"dm" | "group" | "channel">().notNull(),
  name: text("name"),
  description: text("description").notNull().default(""),
  visibility: text("visibility").$type<"public" | "private">().notNull().default("private"),
  dmKey: text("dm_key").unique(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  lastMessageAt: ts("last_message_at").notNull().defaultNow(),
}, (t) => [index("chat_conversations_org_idx").on(t.orgId, t.kind),
  uniqueIndex("chat_conversations_channel_name_idx").on(t.orgId, sql`lower(${t.name})`).where(sql`${t.kind} = 'channel'`)]); // 0105

export const chatMembers = pgTable("chat_members", {
  conversationId: uuid("conversation_id").notNull().references(() => chatConversations.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role").$type<"owner" | "member">().notNull().default("member"),
  lastReadAt: ts("last_read_at").notNull().defaultNow(),
  /** Pinned to the person's "My pins". */
  pinnedAt: ts("pinned_at"),
  muted: boolean("muted").notNull().default(false),
  joinedAt: ts("joined_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index("chat_members_user_idx").on(t.userId)]);

/** parent_id set: a reply in the thread of that message. Deleted messages keep their row (body emptied). */
export const chatMessages = pgTable("chat_messages", {
  id: id(),
  conversationId: uuid("conversation_id").notNull().references(() => chatConversations.id, { onDelete: "cascade" }),
  senderId: uuid("sender_id").references(() => users.id, { onDelete: "set null" }),
  parentId: uuid("parent_id").references((): AnyPgColumn => chatMessages.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  mentions: uuid("mentions").array().notNull().default(sql`'{}'::uuid[]`),
  createdAt: createdAt(),
  editedAt: ts("edited_at"),
  deletedAt: ts("deleted_at"),
}, (t) => [index("chat_messages_conv_idx").on(t.conversationId, t.createdAt), index("chat_messages_parent_idx").on(t.parentId),
  // 0105: mentions, search, messages by sender
  index("chat_messages_mentions_idx").using("gin", t.mentions), index("chat_messages_body_trgm_idx").using("gin", t.body.op("gin_trgm_ops")),
  index("chat_messages_sender_idx").on(t.senderId, t.createdAt)]);

export const chatMessagePins = pgTable("chat_message_pins", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  messageId: uuid("message_id").notNull().references(() => chatMessages.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.userId, t.messageId] })]);

/** How far the person has read a thread (the replies to one message). */
export const chatThreadReads = pgTable("chat_thread_reads", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  parentId: uuid("parent_id").notNull().references(() => chatMessages.id, { onDelete: "cascade" }),
  lastReadAt: ts("last_read_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.parentId] })]);

/** status: available | busy | away | offline (appear offline), as chosen; manual_status is null when it is automatic. */
export const chatPresence = pgTable("chat_presence", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("available"),
  manualStatus: text("manual_status").$type<"busy" | "away" | "offline">(),
  lastActiveAt: ts("last_active_at"),
  lastHeartbeatAt: ts("last_heartbeat_at"),
});

// ---------------------------------------------------------------- chat reactions, Streams polls (migration 0103)
/** One person's emoji reaction to a chat message (server/chat/service.ts). Files of messages live in app_files. */
export const chatReactions = pgTable("chat_reactions", {
  messageId: uuid("message_id").notNull().references(() => chatMessages.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  emoji: text("emoji").notNull(),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.messageId, t.userId, t.emoji] })]);

/** A poll on a Streams post (one per post; apps/stream-polls.ts). Closed when closed_at is set or closes_at has passed. */
export const streamPolls = pgTable("stream_polls", {
  id: id(),
  postId: uuid("post_id").notNull().references(() => streamPosts.id, { onDelete: "cascade" }),
  question: text("question").notNull(),
  multiple: boolean("multiple").notNull().default(false),
  closesAt: ts("closes_at"),
  closedAt: ts("closed_at"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [uniqueIndex("stream_polls_post_idx").on(t.postId)]);

export const streamPollOptions = pgTable("stream_poll_options", {
  id: id(),
  pollId: uuid("poll_id").notNull().references(() => streamPolls.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  label: text("label").notNull(),
}, (t) => [index("stream_poll_options_poll_idx").on(t.pollId, t.position)]);

export const streamPollVotes = pgTable("stream_poll_votes", {
  pollId: uuid("poll_id").notNull().references(() => streamPolls.id, { onDelete: "cascade" }),
  optionId: uuid("option_id").notNull().references(() => streamPollOptions.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.optionId, t.userId] }), index("stream_poll_votes_poll_idx").on(t.pollId, t.userId)]);

/**
 * Smart views (mail/smart-views.ts): senders a mailbox said are not newsletters / notifications ("Not a newsletter"
 * in the reader). Their later mail is never categorized, in either view. category: which view it was taken out of
 * (shown in Settings); created_by: who did it. Primary key named smart_view_senders_mailbox_id_address_pk (0106).
 */
export const smartViewSenders = pgTable("smart_view_senders", {
  mailboxId: uuid("mailbox_id").notNull().references(() => mailboxes.id, { onDelete: "cascade" }),
  address: citext("address").notNull(),
  category: text("category").notNull(),
  createdBy: uuid("created_by").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
}, (t) => [primaryKey({ columns: [t.mailboxId, t.address] })]);

/** Where the one-time smart views backfill of older mail stands (smart-views.ts backfillStep; migration 0106). One row, id 1. */
export const smartViewBackfill = pgTable("smart_view_backfill", {
  id: integer("id").primaryKey(),
  after: uuid("after").notNull().default("00000000-0000-0000-0000-000000000000"),
  doneAt: ts("done_at"),
});

/**
 * Admin console → Mail log (mail/mail-log.ts, admin/mail-log.ts; migration 0118): what isn't stored anywhere else.
 * Per recipient of incoming mail (accepted, spam, quarantined, refused, mailbox full ...) with the connecting address
 * and sender checks; refusals while the sending server was still connected; each attempt to hand outgoing mail to a
 * remote server and its answer. Metadata only (never the message body). Kept MAIL_LOG_RETENTION_DAYS (30) days.
 * trace_id groups the rows written for one received message.
 */
export const mailLogEvents = pgTable("mail_log_events", {
  id: id(),
  orgId: uuid("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
  traceId: uuid("trace_id").notNull(),
  /** What happened: received (one recipient of incoming mail), smtp_rejected, relay_attempt. */
  event: text("event").notNull(),
  /** delivered, spam, quarantined, queued, rejected, bounced (see admin/mail-log.ts STATUSES). */
  status: text("status").notNull(),
  mailFrom: citext("mail_from"),
  fromAddress: citext("from_address"),
  recipient: citext("recipient"),
  subject: text("subject").notNull().default(""),
  messageIdHeader: text("message_id_header"),
  remoteIp: text("remote_ip"),
  helo: text("helo"),
  /** No foreign keys: the log outlives the message, mailbox or delivery. */
  messageId: uuid("message_id"),
  mailboxId: uuid("mailbox_id"),
  deliveryId: uuid("delivery_id"),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
}, (t) => [
  index("mail_log_events_org_time_idx").on(t.orgId, t.createdAt.desc(), t.id.desc()),
  index("mail_log_events_org_recipient_idx").on(t.orgId, t.recipient, t.createdAt.desc()),
  index("mail_log_events_org_from_idx").on(t.orgId, t.fromAddress, t.createdAt.desc()),
  index("mail_log_events_org_msgid_idx").on(t.orgId, t.messageIdHeader).where(sql`${t.messageIdHeader} is not null`),
  index("mail_log_events_delivery_idx").on(t.deliveryId).where(sql`${t.deliveryId} is not null`),
  index("mail_log_events_trace_idx").on(t.traceId),
  index("mail_log_events_time_idx").on(t.createdAt),
]);
