/**
 * Browser side of the installable app and push notifications (server: src/server/platform/web-push.ts,
 * worker: public/sw.js).
 */
import { api } from "./api";

export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
/** iPhone / iPad only deliver push to Relaymail when it's added to the Home Screen. */
export const needsHomeScreen = () => typeof window !== "undefined" && /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.matchMedia("(display-mode: standalone)").matches;

let registration: Promise<ServiceWorkerRegistration | null> | null = null;
/** Registers the service worker once per page (makes the app installable; needed for push). */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return Promise.resolve(null);
  registration ??= navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => null);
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
  if (!pushSupported()) throw new Error("This browser can't receive notifications");
  if (needsHomeScreen()) throw new Error("On iPhone and iPad, first add Relaymail to the Home Screen (Share → Add to Home Screen), then turn notifications on from there");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site in the browser's settings");
  const reg = await registerServiceWorker();
  if (!reg) throw new Error("Couldn't start the notification service in this browser");
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // A subscription made for another server key (e.g. a reinstalled server) can't be reused.
  const key = keyBytes(publicKey);
  const existing = sub?.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  if (sub && (!existing || existing.length !== key.length || existing.some((b, i) => b !== key[i]))) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("me/push/subscriptions", { body: sub.toJSON() });
}

/** Stops notifications on this browser. */
export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await api("me/push/remove", { body: { endpoint: sub.endpoint } }).catch(() => undefined);
  await sub.unsubscribe().catch(() => undefined);
}
