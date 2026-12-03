/**
 * Admin console → Directory sync routes (permission "directory"; registered
 * through registerAdminRoutes so the central permission check applies).
 */
import { z } from "zod";
import { adminContext } from "../admin/admin";
import type { RouteRegistrar } from "../api/router";
import { directoryOverview, removeDirectoryConfig, saveDirectoryConfig, syncDirectory, testDirectory } from "./sync";
import { createScimToken, listScimTokens, revokeScimToken } from "./scim";

export function registerDirectoryRoutes(route: RouteRegistrar) {
  route("GET", "admin/directory", async ({ user }) => directoryOverview((await adminContext(user.userId)).orgId));
  route("PUT", "admin/directory", async ({ user, body }) => { const c = await adminContext(user.userId); return saveDirectoryConfig(c.orgId, c.userId, body); });
  route("DELETE", "admin/directory", async ({ user }) => { const c = await adminContext(user.userId); return removeDirectoryConfig(c.orgId, c.userId); });
  route("POST", "admin/directory/test", async ({ user }) => testDirectory((await adminContext(user.userId)).orgId));
  route("POST", "admin/directory/preview", async ({ user }) => syncDirectory((await adminContext(user.userId)).orgId, user.userId, { dryRun: true }));
  route("POST", "admin/directory/sync", async ({ user, body }) => {
    const c = await adminContext(user.userId);
    return syncDirectory(c.orgId, c.userId, { force: z.object({ force: z.boolean().default(false) }).prefault({}).parse(body ?? {}).force });
  });
  // SCIM provisioning tokens (the SCIM API itself is in api/router.ts).
  route("GET", "admin/directory/scim-tokens", async ({ user }) => listScimTokens((await adminContext(user.userId)).orgId));
  route("POST", "admin/directory/scim-tokens", async ({ user, body }) => { const c = await adminContext(user.userId); return createScimToken(c.orgId, c.userId, (body as { name?: unknown } | undefined)?.name); });
  route("DELETE", "admin/directory/scim-tokens/:id", async ({ user, params }) => { const c = await adminContext(user.userId); await revokeScimToken(c.orgId, c.userId, z.string().uuid().parse(params.id)); return { ok: true }; });
}
