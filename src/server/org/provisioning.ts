/**
 * Multi-tenant organization engine: creates organizations, domains, users and
 * mailboxes with their system folder sets, always inside one transaction.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { randomToken } from "../security/crypto";
import { AppError } from "../platform/errors";
import { allowUnverifiedDomainAccounts } from "../env";

export const UNVERIFIED_DOMAIN_ERROR = "Verify this domain (Admin console → Domains) before adding people, groups or addresses on it";

/**
 * People, shared mailboxes, groups and aliases go only on domains the organization has proven it owns (see
 * allowUnverifiedDomainAccounts): otherwise anyone could hold a domain they don't own by filling it with mailboxes.
 */
export async function assertDomainUsable(tx: DBOrTx, domainId: string): Promise<void> {
  if (allowUnverifiedDomainAccounts()) return;
  const d = await tx.query.domains.findFirst({ where: eq(schema.domains.id, domainId), columns: { verifiedAt: true } });
  if (d && !d.verifiedAt) throw new AppError("invalid_input", UNVERIFIED_DOMAIN_ERROR);
}

export const SYSTEM_FOLDERS: { kind: (typeof schema.folderKind.enumValues)[number]; name: string }[] = [
  { kind: "inbox", name: "Inbox" },
  { kind: "drafts", name: "Drafts" },
  { kind: "templates", name: "Templates" },
  { kind: "snoozed", name: "Snoozed" },
  { kind: "sent", name: "Sent" },
  { kind: "spam", name: "Spam" },
  { kind: "trash", name: "Trash" },
  { kind: "outbox", name: "Outbox" },
];

export async function createSystemFolders(tx: DBOrTx, mailboxId: string): Promise<void> {
  await tx.insert(schema.folders).values(SYSTEM_FOLDERS.map((f, i) => ({ mailboxId, kind: f.kind, name: f.name, position: i })));
}

export async function createMailbox(
  tx: DBOrTx,
  input: { orgId: string; domainId: string | null; address: string; displayName: string; kind?: "user" | "shared" | "group"; quotaBytes: number; ownerUserId?: string },
  /** allowUnverified: only the sign-up owner's own mailbox, on the organization's brand-new domain. */
  opts: { allowUnverified?: boolean } = {},
) {
  if (input.domainId && !opts.allowUnverified) await assertDomainUsable(tx, input.domainId);
  const [mb] = await tx.insert(schema.mailboxes).values({
    orgId: input.orgId,
    domainId: input.domainId,
    address: input.address.toLowerCase(),
    displayName: input.displayName,
    kind: input.kind ?? "user",
    quotaBytes: input.quotaBytes,
  }).returning();
  if (!mb) throw new AppError("internal", "Mailbox creation failed");
  await createSystemFolders(tx, mb.id);
  if (input.ownerUserId) await tx.insert(schema.mailboxAccess).values({ mailboxId: mb.id, userId: input.ownerUserId, permission: "owner" });
  return mb;
}

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "org";
}

export async function createOrganizationWithOwner(input: {
  orgName: string;
  domain: string;
  localPart: string;
  displayName: string;
  passwordHash: string;
}, opts: { onlyIfNone?: boolean; claim?: { heldDomainId: string; token: string } } = {}) {
  const db = getDb();
  return db.transaction(async (tx) => {
    // Organizations are created one at a time (sign-up and scripts/create-org.ts alike), so "no organization yet"
    // checked here still holds when this one is committed.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('bishnoi:create-organization'))`);
    if (opts.onlyIfNone) {
      const [row] = await tx.select({ n: count() }).from(schema.organizations);
      if ((row?.n ?? 0) > 0) throw new AppError("conflict", "An organization already exists; sign in as its administrator to add more (or pass --allow-more)");
    }
    const existingDomain = await tx.query.domains.findFirst({ where: eq(schema.domains.name, input.domain) });
    // Held, unverified, by another organization: sign-up proved ownership in DNS (auth/service.ts register), so the
    // other organization's claim is moved off the domain below, once this organization exists.
    const takeOver = existingDomain && opts.claim?.heldDomainId === existingDomain.id && !existingDomain.verifiedAt ? existingDomain : null;
    if (existingDomain && !takeOver) throw new AppError("conflict", "This domain is already registered by another organization");

    const address = `${input.localPart}@${input.domain}`.toLowerCase();
    const assertAddressFree = async () => {
      if (await tx.query.users.findFirst({ where: eq(schema.users.email, address) })) throw new AppError("conflict", "An account with this address already exists");
    };
    // Taking a domain over moves the other organization's people off it first (below).
    if (!takeOver) await assertAddressFree();

    let slug = slugify(input.orgName);
    if (await tx.query.organizations.findFirst({ where: eq(schema.organizations.slug, slug) })) slug = `${slug}-${randomToken(4).toLowerCase()}`;

    const [org] = await tx.insert(schema.organizations).values({ name: input.orgName, slug }).returning();
    let claimed: { fromOrgId: string; name: string; placeholder: string } | null = null;
    if (takeOver) {
      const { evictUnverifiedHolder } = await import("../admin/domain-dns");
      claimed = await evictUnverifiedHolder(tx, takeOver, { orgId: org!.id, userId: null });
      await assertAddressFree();
    }
    const [domain] = await tx.insert(schema.domains).values({
      orgId: org!.id, name: input.domain.toLowerCase(), isPrimary: true,
      ...(takeOver ? { verificationToken: opts.claim!.token, verifiedAt: new Date() } : { verificationToken: `bishnoi-verify=${randomToken(16)}` }),
    }).returning();
    const [user] = await tx.insert(schema.users).values({ email: address, passwordHash: input.passwordHash, displayName: input.displayName }).returning();
    await tx.insert(schema.orgMembers).values({ orgId: org!.id, userId: user!.id, role: "super_admin" });
    const mailbox = await createMailbox(tx, {
      orgId: org!.id, domainId: domain!.id, address, displayName: input.displayName, quotaBytes: org!.defaultQuotaBytes, ownerUserId: user!.id,
    }, { allowUnverified: true });
    return { org: org!, domain: domain!, user: user!, mailbox, claimed };
  });
}

/**
 * Templates and its subfolders (template categories). Given a mailbox's folder rows,
 * returns the ids of every folder whose ancestor chain reaches the Templates folder.
 */
export function templateFolderIds(folders: { id: string; parentId: string | null; kind: string }[]): Set<string> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out = new Set<string>();
  for (const f of folders) {
    let cur: typeof f | undefined = f;
    for (let depth = 0; cur && depth < 50; depth++) {
      if (cur.kind === "templates") { out.add(f.id); break; }
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }
  return out;
}

export async function folderByKind(tx: DBOrTx, mailboxId: string, kind: (typeof schema.folderKind.enumValues)[number]) {
  const f = await tx.query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, kind)) });
  if (!f) throw new AppError("internal", `Mailbox is missing system folder ${kind}`);
  return f;
}
