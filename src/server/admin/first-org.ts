/**
 * Creates the first organization and its administrator from the command line (scripts/create-org.ts, the Docker
 * image's "create-org" role), so a production install doesn't need public sign-up turned on, even briefly.
 * Same validation and provisioning as the sign-up page (auth/service.ts registerSchema, org/provisioning.ts).
 * Refuses once any organization exists unless `allowMore` is set: it's for setting up, not a back door.
 */
import { count } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { hashPassword } from "../security/crypto";
import { registerSchema } from "../auth/service";
import { assertPasswordAllowed, DEFAULT_SECURITY } from "../auth/security-policy";
import { createOrganizationWithOwner } from "../org/provisioning";

export type FirstOrgInput = { orgName?: string; domain?: string; localPart?: string; displayName?: string; password?: string };

/** ORG_NAME, ORG_DOMAIN, ADMIN_LOCAL_PART (default "admin"), ADMIN_NAME (default "Administrator"), ADMIN_PASSWORD. */
export function firstOrgInputFromEnv(envVars: Record<string, string | undefined> = process.env): FirstOrgInput {
  return {
    orgName: envVars.ORG_NAME || undefined,
    domain: envVars.ORG_DOMAIN || undefined,
    localPart: envVars.ADMIN_LOCAL_PART || "admin",
    displayName: envVars.ADMIN_NAME || "Administrator",
    password: envVars.ADMIN_PASSWORD || undefined,
  };
}

export async function createFirstOrganization(raw: FirstOrgInput, opts: { allowMore?: boolean } = {}) {
  const input = registerSchema.parse(raw);
  if (!opts.allowMore) {
    const [row] = await getDb().select({ n: count() }).from(schema.organizations);
    if ((row?.n ?? 0) > 0) throw new AppError("conflict", "An organization already exists; sign in as its administrator to add more (or pass --allow-more)");
  }
  await assertPasswordAllowed(DEFAULT_SECURITY, input.password);
  const passwordHash = await hashPassword(input.password);
  const result = await createOrganizationWithOwner({ ...input, passwordHash });
  await audit({ orgId: result.org.id, actorUserId: result.user.id, action: "org.create", targetType: "organization", targetId: result.org.id, ip: null });
  return { orgId: result.org.id, orgName: result.org.name, email: result.user.email };
}
