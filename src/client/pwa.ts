/**
 * Browser side of the installable app and push notifications (server: src/server/platform/web-push.ts,
 * worker: public/sw.js).
 */
import { api, isOffline } from "./api";
import { t } from "./i18n";

export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
/** iPhone / iPad only deliver push to Bishnoi when it's added to the Home Screen. */
export const needsHomeScreen = () => typeof window !== "undefined" && /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.matchMedia("(display-mode: standalone)").matches;

let registration: Promise<ServiceWorkerRegistration | null> | null = null;
/** Registers the service worker once per page (makes the app installable; needed for push). */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return Promise.resolve(null);
  // In development the worker must not keep the app's code: `next dev` rewrites chunks under the same URLs.
  const script = process.env.NODE_ENV === "production" ? "/sw.js" : "/sw.js?dev";
  registration ??= navigator.serviceWorker.register(script, { scope: "/" }).catch(() => null);
  return registration;
}

const keyBytes = (b64url: string) => {
  const s = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

/** This browser's current push subscription, if any. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await registerServiceWorker();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Asks for permission, subscribes this browser and registers it with the server. Throws with a message for the person. */
export async function enablePush(publicKey: string): Promise<void> {
  if (!pushSupported()) throw new Error(t("This browser can't receive notifications"));
  if (needsHomeScreen()) throw new Error(t("On iPhone and iPad, first add Bishnoi to the Home Screen (Share → Add to Home Screen), then turn notifications on from there"));
  if ((await Notification.requestPermission()) !== "granted") throw new Error(t("Notifications are blocked for this site in the browser's settings"));
  const reg = await registerServiceWorker();
  if (!reg) throw new Error(t("Couldn't start the notification service in this browser"));
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // A subscription made for another server key (e.g. a reinstalled server) can't be reused.
  const key = keyBytes(publicKey);
  const existing = sub?.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (sub && (!existing || existing.length !== key.length || existing.some((b, i) => b !== key[i]))) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  try { await api("me/push/subscriptions", { body: sub.toJSON() }); }
  catch (e) {
    // Not registered (e.g. this browser is registered to another account): the browser's subscription goes too, so
    // notifications aren't shown as on here. The error is shown by the caller.
    await sub.unsubscribe().catch(() => undefined);
    throw e;
  }
}

/** Stops notifications on this browser. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await api("me/push/remove", { body: { endpoint: sub.endpoint } }).catch(() => undefined);
  await sub.unsubscribe().catch(() => undefined);
}

// ---------------------------------------------------------------- offline (public/sw.js)

/**
 * Signing out or switching accounts: mail saved for offline reading (and the saved page copies) is removed from
 * this device. The worker also does that by itself when a request is answered 401 or /api/me names someone else.
 * Mail waiting to be sent (the offline outbox below) belongs to one person: switching accounts keeps it for
 * when they're back (it never goes out as someone else); signing out (`signedOut`: that person's id, or "all")
 * removes it together with the saved mail.
 */
/** signedOut: whose queued mail to drop ("all" for everyone); null keeps every queue (switching accounts). */
export async function clearOfflineMail(signedOut?: string | null) {
  // Signing out from a page that doesn't know who is signed in (admin console, account security):
  // ask, so that person's queued mail doesn't stay on the device.
  const who = signedOut === null ? undefined : signedOut ?? offlineUser ?? await api<{ user?: { id?: string } }>("me").then((r) => r.user?.id, () => undefined);
  if (who) clearOfflineOutbox(who);
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
  for (const r of regs) r.active?.postMessage("clear-mail");
  if (typeof caches === "undefined") return;
  await caches.delete("relaymail-mail-v1").catch(() => undefined);
  // The worker's copies of pages for offline use are the signed-in person's too (also without a worker running).
  for (const key of await caches.keys().catch(() => [] as string[])) {
    if (!key.startsWith("relaymail-shell")) continue;
    const shell = await caches.open(key).catch(() => null);
    for (const page of ["/mail", "/admin"]) await shell?.delete(page).catch(() => undefined);
  }
}

/**
 * Mail sent while offline waits here (this device only, one queue per person) and goes out once there's a
 * connection. Only one tab sends at a time (a Web Lock, or a claim in localStorage where locks aren't
 * available), and each message leaves the queue on its own once handled, so mail queued meanwhile stays.
 */
const OUTBOX = "rm.offline-outbox";
/** `refused`: the server refused to send it and saving it to Drafts failed too; next time only the draft is tried. */
type Queued = { id: string; mailboxId: string; body: unknown; subject: string; queuedAt: string; refused?: string };
const outboxKey = (userId: string) => `${OUTBOX}:${userId}`;
/** Who is signed in on this page (set once the account has loaded); the queue used by queueOfflineSend. */
let offlineUser: string | null = null;
export function setOfflineUser(userId: string | null) { offlineUser = userId; }
const readOutbox = (userId: string): Queued[] => { try { return JSON.parse(localStorage.getItem(outboxKey(userId)) || "[]") as Queued[]; } catch { return []; } };
function editOutbox(userId: string, change: (q: Queued[]) => Queued[]) {
  try {
    const next = change(readOutbox(userId));
    if (next.length) localStorage.setItem(outboxKey(userId), JSON.stringify(next)); else localStorage.removeItem(outboxKey(userId));
  } catch { /* storage full or off */ }
}
function clearOfflineOutbox(userId: string) {
  try {
    if (userId !== "all") { localStorage.removeItem(outboxKey(userId)); return; }
    for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k?.startsWith(`${OUTBOX}:`)) localStorage.removeItem(k); }
  } catch { /* storage unavailable */ }
}
/** Queues a message for the signed-in person; false when that isn't known yet (nothing was queued). */
export function queueOfflineSend(mailboxId: string, body: unknown, subject: string): boolean {
  const user = offlineUser;
  if (!user) return false;
  editOutbox(user, (q) => [...q, { id: crypto.randomUUID(), mailboxId, body, subject, queuedAt: new Date().toISOString() }]);
  return true;
}
export const offlineOutboxCount = () => (offlineUser ? readOutbox(offlineUser).length : 0);

const CLAIM_MS = 30_000;
/** Runs fn in one tab at a time; null when another tab is already doing it. */
async function exclusive<T>(name: string, fn: () => Promise<T>): Promise<T | null> {
  if (typeof navigator !== "undefined" && "locks" in navigator && navigator.locks?.request) {
    return navigator.locks.request(name, { ifAvailable: true }, async (lock) => (lock ? fn() : null));
  }
  // No Web Locks: claim it in localStorage (renewed while working; a claim left by a closed tab runs out).
  const me = crypto.randomUUID();
  const holder = () => { try { return JSON.parse(localStorage.getItem(name) || "null") as { id: string; until: number } | null; } catch { return null; } };
  const claim = () => { try { localStorage.setItem(name, JSON.stringify({ id: me, until: Date.now() + CLAIM_MS })); } catch { /* storage off */ } };
  const cur = holder();
  if (cur && cur.id !== me && cur.until > Date.now()) return null;
  claim();
  await new Promise((r) => setTimeout(r, 60)); // another tab claiming at the same moment: the last write wins
  const won = holder();
  if (won && won.id !== me) return null;
  const renew = setInterval(claim, CLAIM_MS / 3);
  try { return await fn(); }
  finally {
    clearInterval(renew);
    try { if (holder()?.id === me) localStorage.removeItem(name); } catch { /* storage off */ }
  }
}

/** The server's refusal of a message that has already gone (compose-service.ts ALREADY_SENT). */
const ALREADY_SENT = "This message is already being sent or was sent";

export type OutboxResult = { sent: number; failed: { subject: string; error: string; savedToDrafts: boolean }[] };
/**
 * Sends what `userId` queued. Each message leaves the queue once it's sent or saved to Drafts; it stays on a
 * connection error, and also when the server refused it and saving the draft failed (reported as not saved).
 * Returns null when there was nothing to do here: another tab is sending, or the session now belongs to
 * someone else (after an account switch the queue waits for its owner).
 */
export async function flushOfflineOutbox(userId: string): Promise<OutboxResult | null> {
  if (!readOutbox(userId).length) return null;
  return exclusive(`${OUTBOX}.lock:${userId}`, async () => {
    // Who this browser's session belongs to now (another tab may have switched accounts).
    const me = await api<{ user?: { id: string } }>("me").catch(() => null);
    if (!me?.user || me.user.id !== userId || isOffline()) return null;
    const result: OutboxResult = { sent: 0, failed: [] };
    const tried = new Set<string>();
    for (;;) {
      // Read the queue afresh each time: other tabs may add to it meanwhile.
      const item = readOutbox(userId).find((x) => !tried.has(x.id));
      if (!item) break;
      tried.add(item.id);
      const done = () => editOutbox(userId, (q) => q.filter((x) => x.id !== item.id));
      let refusal = item.refused;
      if (!refusal) {
        try { await api(`mailboxes/${item.mailboxId}/send`, { body: item.body }); done(); result.sent++; continue; }
        catch (e) {
          const err = e as { code?: string; status?: number; message?: string };
          if (err.code === "offline" || err.status === 401) break; // try again with a connection / after signing in
          // Already sent (an earlier try got through, its answer was lost; a repeat of the same send key is normally
          // answered as sent): it leaves the queue, nothing is saved again as a new draft.
          if (err.code === "conflict" && err.message === ALREADY_SENT) { done(); result.sent++; continue; }
          refusal = err.message ?? String(e);
        }
      }
      // Refused (e.g. a wrong address): saved as a draft, so nothing written is lost.
      const message = (item.body as { message?: unknown }).message;
      let saved = false;
      if (message) {
        try { await api(`mailboxes/${item.mailboxId}/drafts`, { body: { ...(message as object), draftId: undefined } }); saved = true; }
        catch (e) { if ((e as { code?: string }).code === "offline") break; }
      }
      if (saved) done();
      else editOutbox(userId, (q) => q.map((x) => (x.id === item.id ? { ...x, refused: refusal } : x)));
      result.failed.push({ subject: item.subject, error: refusal ?? "", savedToDrafts: saved });
    }
    return result;
  });
}
