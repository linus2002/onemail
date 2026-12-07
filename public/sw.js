/*
 * Relaymail service worker: push notifications (src/server/platform/web-push.ts), opening the right
 * page when one is clicked, and an offline page when the app is opened without a connection.
 * Nothing else is cached: mail always comes fresh from the server.
 */
const OFFLINE = "/offline.html";
const CACHE = "relaymail-shell-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll([OFFLINE, "/icon.svg"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Page loads go to the network; only when that fails is the offline page shown.
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(async () => (await caches.match(OFFLINE)) || Response.error()));
});

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(data.title || "Relaymail", {
    body: data.body || "",
    tag: data.tag || undefined,
    icon: "/pwa-icon/192",
    badge: "/pwa-icon/badge",
    data: { url: data.url || "/mail" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "/mail", self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // A message opens in its own window; anything else brings an open Relaymail window forward.
    if (target.pathname === "/mail") {
      const open = windows.find((w) => new URL(w.url).pathname.startsWith("/mail"));
      if (open) return open.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});

// The browser replaced the subscription (keys rotated): register the new one.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    const options = event.oldSubscription ? event.oldSubscription.options : null;
    if (!options || !options.applicationServerKey) return;
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: options.applicationServerKey });
    await fetch("/api/me/push/subscriptions", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
  })());
});
