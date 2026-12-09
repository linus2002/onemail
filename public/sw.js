/*
 * Relaymail service worker: push notifications (src/server/platform/web-push.ts), opening the right page when
 * one is clicked, and working offline.
 *
 * Offline: the app's code (/_next/static, never changes once built) is kept; pages and a short list of mail
 * requests (your account, folders, message lists, messages and conversations) are fetched fresh whenever
 * possible and the last copy is used without a connection, marked so the app can say it's offline. Nothing
 * else is kept (no attachments, no settings, nothing sent). Signing out or switching accounts clears the saved
 * mail (the page posts "clear-mail").
 */
const OFFLINE = "/offline.html";
const SHELL = "relaymail-shell-v2";
const MAIL = "relaymail-mail-v1";
const MAX_MAIL_ENTRIES = 600;

// Only these GET requests are kept for offline reading.
const OFFLINE_API = [
  /^\/api\/me$/,
  /^\/api\/mailboxes\/[^/]+\/folders$/,
  /^\/api\/mailboxes\/[^/]+\/tags$/,
  /^\/api\/mailboxes\/[^/]+\/messages$/,
  /^\/api\/mailboxes\/[^/]+\/messages\/[0-9a-f-]{36}$/,
  /^\/api\/mailboxes\/[^/]+\/conversations\/[0-9a-f-]{36}$/,
  /^\/api\/me\/preferences$/,
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll([OFFLINE, "/icon.svg"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== SHELL && key !== MAIL) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "clear-mail") event.waitUntil(caches.delete(MAIL));
});

/** A copy of a cached response marked as coming from this device (the app shows it's offline). */
async function fromDevice(cached) {
  const headers = new Headers(cached.headers);
  headers.set("X-Relaymail-Offline", "1");
  return new Response(await cached.blob(), { status: cached.status, statusText: cached.statusText, headers });
}

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_MAIL_ENTRIES; i++) await cache.delete(keys[i]);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // The app's built code: kept, never changes.
  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(caches.open(SHELL).then(async (c) => (await c.match(req)) || fetch(req).then((res) => { if (res.ok) c.put(req, res.clone()); return res; })));
    return;
  }

  // Pages: fresh when possible, the last copy (or the offline page) without a connection.
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok && (url.pathname === "/mail" || url.pathname === "/admin")) (await caches.open(SHELL)).put(url.pathname, res.clone());
        return res;
      } catch {
        return (await caches.match(url.pathname)) || (await caches.match(OFFLINE)) || Response.error();
      }
    })());
    return;
  }

  // Mail for offline reading: fresh when possible, the last copy without a connection.
  if (OFFLINE_API.some((re) => re.test(url.pathname))) {
    event.respondWith((async () => {
      const cache = await caches.open(MAIL);
      try {
        const res = await fetch(req);
        if (res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
          await cache.put(req, res.clone());
          if (Math.random() < 0.05) await trim(cache);
        }
        return res;
      } catch {
        const cached = await cache.match(req);
        // Machine-readable only: the page shows the text in the person's language (src/client/api.ts).
        return cached ? fromDevice(cached) : new Response(JSON.stringify({ error: { code: "offline", message: "offline" } }), { status: 503, headers: { "Content-Type": "application/json", "X-Relaymail-Offline": "1" } });
      }
    })());
  }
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
