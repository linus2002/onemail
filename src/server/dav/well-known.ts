/**
 * RFC 6764: calendar and contacts apps look for CalDAV / CardDAV at /.well-known/caldav and /.well-known/carddav
 * on the web app's domain. The DAV service runs separately (services/dav), so these answer with a temporary
 * redirect (307, keeps the method: apps send PROPFIND here) to DAV_PUBLIC_URL.
 *
 * Read per request (src/proxy.ts), not in next.config.ts redirects(): those are fixed when the app is built, so a
 * Docker image built without DAV_PUBLIC_URL never had them. Unset or not a URL: null (the path is left to the app,
 * which answers 404, as in development).
 */
export const WELL_KNOWN_DAV_PATHS = ["/.well-known/caldav", "/.well-known/carddav"] as const;

export function wellKnownDavRedirect(pathname: string, davPublicUrl: string | undefined): Response | null {
  if (!(WELL_KNOWN_DAV_PATHS as readonly string[]).includes(pathname.replace(/\/+$/, ""))) return null;
  const target = davPublicUrl?.trim();
  if (!target) return null;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return new Response(null, { status: 307, headers: { location: url.toString(), "cache-control": "no-store" } });
}
