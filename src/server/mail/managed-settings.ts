/**
 * Settings and apps an administrator manages (Admin console → Mail policies → a policy → "Settings people can
 * change" and "Apps"). The person's own mailbox decides: its policy (assigned to them, else from one of their groups,
 * else the organization's default; policy.ts policyForMailbox), so an administrator can lock settings or turn apps
 * off for the whole organization (the default policy) or for a team (a group's policy).
 *
 * Enforced on the server (assertManagedRoute, called by the API dispatcher for every signed-in request): a hidden app's
 * API refuses the person, and a locked or hidden settings area refuses changes. The interface shows locked areas
 * read-only and leaves hidden ones and hidden apps out (GET me → managed).
 *
 * Cached for a short while per person, since the dispatcher asks on every request that touches a managed area;
 * a policy change clears the cache of this process (others catch up within CACHE_MS).
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { policyForMailbox } from "./policy";
import { OPEN_MANAGED, type Managed, type ManagedApp, type SettingArea } from "./managed-areas";

export { type Managed } from "./managed-areas";

const CACHE_MS = 15_000;
const cache = new Map<string, { at: number; value: Promise<Managed> }>();

/** Forget cached answers (a policy, its assignment, or a group's policy changed). */
export function clearManagedCache() { cache.clear(); }

async function load(userId: string): Promise<Managed> {
  const [own] = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner"), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
    .orderBy(sql`${schema.mailboxes.createdAt}`).limit(1);
  if (!own) return OPEN_MANAGED;
  const { rules } = await policyForMailbox(own.id);
  return { settings: { ...OPEN_MANAGED.settings, ...rules.settingsAccess }, hiddenApps: [...rules.hiddenApps] };
}

/** What the person's mail policy manages (open settings and no hidden apps when nothing is managed). */
export function managedFor(userId: string): Promise<Managed> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = load(userId).catch((e: unknown) => { cache.delete(userId); throw e; });
  cache.set(userId, { at: Date.now(), value });
  if (cache.size > 5000) for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
  return value;
}

export const MANAGED_SETTING_ERROR = "This setting is managed by your administrator";
export const APP_OFF_ERROR = "This app is turned off for your account by your administrator";

/** Throws when the person may not change this settings area (locked or hidden by their mail policy). */
export async function assertSettingOpen(userId: string, area: SettingArea) {
  if ((await managedFor(userId)).settings[area] !== "open") throw new AppError("forbidden", MANAGED_SETTING_ERROR);
}

/** Whether the app is turned off for the person. */
export async function appHidden(userId: string, app: ManagedApp): Promise<boolean> {
  return (await managedFor(userId)).hiddenApps.includes(app);
}

/** API routes of each app (the route pattern, as registered). Mail's own address suggestions stay available. */
const APP_ROUTES: [ManagedApp, RegExp][] = [
  ["chat", /^chat(\/|$)/],
  ["streams", /^streams(\/|$)/],
  ["calendar", /^(calendar|calendars)(\/|$)/],
  ["contacts", /^contacts(\/(?!suggest$)|$)/],
  ["tasks", /^tasks(\/|$)|^mailboxes\/:mb\/messages\/:id\/to-task$/],
  ["notes", /^notes(\/|$)|^mailboxes\/:mb\/messages\/:id\/to-note$/],
  ["bookmarks", /^bookmarks(\/|$)/],
];

/** Changes (any method but GET) to a settings area, by route pattern. */
const SETTING_ROUTES: [SettingArea, RegExp, string[]?][] = [
  ["forwarding", /^mailboxes\/:mb\/forwarding(\/|$)/],
  ["autoReply", /^mailboxes\/:mb\/vacation$/],
  // Running a filter on mail already there isn't a change to the filters.
  ["filters", /^mailboxes\/:mb\/filters(\/:id|\/reorder|\/:id\/reset-count)?$/],
  ["signatures", /^signatures(\/|$)/],
  ["mailApps", /^me\/mail-apps$/],
  // Revoking an app password stays possible (it only takes access away).
  ["appPasswords", /^me\/app-passwords$/, ["POST"]],
  // Personal delegation (src/server/mail/delegation.ts): granting or widening access is managed;
  // removing a delegate stays possible, like revoking an app password.
  ["delegation", /^mailboxes\/:mb\/delegates(\/:uid)?$/, ["POST", "PATCH"]],
];

/** The managed area a route belongs to, if any (no database access: most requests stop here). */
export function managedRouteArea(method: string, pattern: string): { app: ManagedApp } | { setting: SettingArea } | null {
  for (const [app, re] of APP_ROUTES) if (re.test(pattern)) return { app };
  if (method === "GET" || method === "HEAD") return null;
  for (const [setting, re, methods] of SETTING_ROUTES) if (re.test(pattern) && (!methods || methods.includes(method))) return { setting };
  return null;
}

/** Called by the API dispatcher before a signed-in request's handler: refuses hidden apps and managed settings. */
export async function assertManagedRoute(userId: string, method: string, pattern: string) {
  const area = managedRouteArea(method, pattern);
  if (!area) return;
  if ("app" in area) {
    if (await appHidden(userId, area.app)) throw new AppError("forbidden", APP_OFF_ERROR);
    return;
  }
  await assertSettingOpen(userId, area.setting);
}
