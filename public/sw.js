/*
 * Bishnoi service worker: push notifications (src/server/platform/web-push.ts), opening the right page when
 * one is clicked, and working offline.
 *
 * Offline: the app's code (/_next/static, never changes once built) is kept; pages and a short list of mail
 * requests (your account, folders, message lists, messages and conversations) are fetched fresh whenever
 * possible and the last copy is used without a connection, marked so the app can say it's offline. Nothing
 * else is kept (no attachments, no settings, nothing sent). Signing out or switching accounts clears the saved
 * mail and pages (the page posts "clear-mail"); so does a request answered 401 (the session ran out or was
 * revoked) and /api/me naming someone else than the person the saved mail belongs to.
 * The app's code is kept up to MAX_CODE_ENTRIES files, least recently used first out (old builds' files go).
 */
const OFFLINE = "/offline.html";
const SHELL = "relaymail-shell-v3";
const MAIL = "relaymail-mail-v1";
const MAX_MAIL_ENTRIES = 600;
const MAX_CODE_ENTRIES = 400;
// In MAIL: whose mail it is (their user id, learned from /api/me).
const OWNER = "/__relaymail/owner";
// Copies of pages kept in SHELL for offline use (they're the signed-in person's).
const PAGES = ["/mail", "/admin"];
// Registered as /sw.js?dev by `next dev` (src/client/pwa.ts): there chunks change under the same URL, so
// the app's code is never kept and any copy kept before is dropped.
const DEV = new URL(self.location.href).searchParams.has("dev");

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
    if (DEV) {
      const shell = await caches.open(SHELL);
      for (const req of await shell.keys()) if (new URL(req.url).pathname.startsWith("/_next/")) await shell.delete(req);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "clear-mail") event.waitUntil(forgetMail());
});

/** Removes everything kept of the signed-in person: saved mail and the page copies. */
async function forgetMail() {
  await caches.delete(MAIL);
  const shell = await caches.open(SHELL);
  for (const p of PAGES) await shell.delete(p);
}

/** /api/me answered: saved mail of someone else (or of no one known) is removed before this person's is kept. */
async function checkOwner(res) {
  let id = null, until = null;
  try {
    const body = await res.clone().json();
    id = (body && body.user && body.user.id) || null;
    until = (body && body.sessionValidUntil) || null;
  } catch { return; }
  if (!id) return;
  const cache = await caches.open(MAIL);
  const owner = (await readOwner()).id;
  if (owner !== id && (owner !== null || (await cache.keys()).length)) await forgetMail();
  // Also remembers until when the sign-in can still be good, for when the server can't be asked (offline).
  await (await caches.open(MAIL)).put(OWNER, new Response(JSON.stringify({ id, until })));
}

/** Whose saved mail this is, and until when their sign-in can still be good ({} when nothing is saved). */
async function readOwner() {
  const prev = await (await caches.open(MAIL)).match(OWNER);
  if (!prev) return { id: null, until: null };
  const text = await prev.text();
  try { const o = JSON.parse(text); return { id: o.id || null, until: o.until || null }; }
  catch { return { id: text || null, until: null }; } // saved by an older version of this worker: just the id
}

/**
 * An API answer carries until when the session is good now (X-Session-Valid-Until, src/server/api/http.ts): under
 * an idle timeout that moves on while the person is active, so the saved owner's `until` follows it.
 */
async function noteSessionUntil(res) {
  // "<ISO time>; user=<id>": only the account whose mail is saved here extends how long it stays readable offline.
  const [until, ...rest] = (res.headers.get("X-Session-Valid-Until") || "").split(";").map((x) => x.trim());
  if (!until || Number.isNaN(Date.parse(until))) return;
  const forUser = rest.find((x) => x.startsWith("user="))?.slice(5) || null;
  const owner = await readOwner();
  if (!owner.id || owner.until === until || (forUser && forUser !== owner.id)) return;
  await (await caches.open(MAIL)).put(OWNER, new Response(JSON.stringify({ id: owner.id, until })));
}

/**
 * Offline, the server can't say whether the sign-in still holds. Past the latest moment it could (its expiry,
 * idle timeout or maximum lifetime), the saved mail and pages are removed instead of shown to whoever opens the
 * browser next.
 */
async function savedMailUsable() {
  const { until } = await readOwner();
  if (until && Date.parse(until) < Date.now()) { await forgetMail(); return false; }
  return true;
}

/** A copy of a cached response marked as coming from this device (the app shows it's offline). */
async function fromDevice(cached) {
  const headers = new Headers(cached.headers);
  headers.set("X-Relaymail-Offline", "1");
  return new Response(await cached.blob(), { status: cached.status, statusText: cached.statusText, headers });
}

async function trim(cache) {
  const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname !== OWNER);
  for (let i = 0; i < keys.length - MAX_MAIL_ENTRIES; i++) await cache.delete(keys[i]);
}

/** Keeps the newest MAX_CODE_ENTRIES code files (entries are in the order last put; a file in use is put again). */
async function trimCode(cache) {
  const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname.startsWith("/_next/static/"));
  for (let i = 0; i < keys.length - MAX_CODE_ENTRIES; i++) await cache.delete(keys[i]);
}
// Code files moved to the end of the cache's order by this worker (once each while it runs).
const refreshed = new Set();

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // The app's built code: kept, never changes.
  if (DEV && url.pathname.startsWith("/_next/")) return;
  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith((async () => {
      const c = await caches.open(SHELL);
      const hit = await c.match(req);
      if (hit) {
        // Used again: put back at the end, so trimming takes files no page has asked for longest.
        if (!refreshed.has(req.url)) { refreshed.add(req.url); event.waitUntil(c.put(req, hit.clone()).catch(() => undefined)); }
        return hit;
      }
      const res = await fetch(req);
      if (res.ok) {
        refreshed.add(req.url);
        event.waitUntil(c.put(req, res.clone()).then(() => (Math.random() < 0.1 ? trimCode(c) : undefined)).catch(() => undefined));
      }
      return res;
    })());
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
        const page = PAGES.includes(url.pathname) && (await savedMailUsable()) ? await caches.match(url.pathname) : undefined;
        return page || (await caches.match(OFFLINE)) || Response.error();
      }
    })());
    return;
  }

  // Mail for offline reading: fresh when possible, the last copy without a connection.
  if (OFFLINE_API.some((re) => re.test(url.pathname))) {
    event.respondWith((async () => {
      let res;
      try { res = await fetch(req); }
      catch {
        const cached = (await savedMailUsable()) ? await (await caches.open(MAIL)).match(req) : undefined;
        // Machine-readable only: the page shows the text in the person's language (src/client/api.ts).
        return cached ? fromDevice(cached) : new Response(JSON.stringify({ error: { code: "offline", message: "offline" } }), { status: 503, headers: { "Content-Type": "application/json", "X-Relaymail-Offline": "1" } });
      }
      // Signed out on the server (expired or revoked): nothing of that person stays readable on this device.
      if (res.status === 401) await forgetMail().catch(() => undefined);
      else if (res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
        if (url.pathname === "/api/me") await checkOwner(res).catch(() => undefined);
        else await noteSessionUntil(res).catch(() => undefined);
        const cache = await caches.open(MAIL);
        await cache.put(req, res.clone());
        if (Math.random() < 0.05) await trim(cache);
      }
      return res;
    })());
  }
});

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(data.title || "Bishnoi", {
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
    // "/mail?panel=notifications": the bell panel is opened in the window that comes forward.
    const panel = target.searchParams.get("panel");
    const show = async (w) => {
      const focused = await w.focus().catch(() => w);
      if (panel) (focused || w).postMessage({ type: "open-panel", panel });
      return focused;
    };
    // This page is already open (the message's own window, clicked twice): bring it forward instead of another.
    const same = windows.find((w) => { const u = new URL(w.url); return u.pathname === target.pathname && u.search === target.search; });
    if (same) return show(same);
    // A message opens in its own window; anything else brings the open Bishnoi mail window forward. Only the main
    // one (exactly /mail): a message or compose window (/mail/...) doesn't have the panels, so a new main window opens
    // (with ?panel=... it shows the panel when it loads).
    if (target.pathname === "/mail") {
      const open = windows.find((w) => new URL(w.url).pathname === "/mail");
      if (open) return show(open);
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
