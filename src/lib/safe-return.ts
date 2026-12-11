/**
 * Where to go after signing in: only a path on this site. Rejects other sites ("//evil.com", "/\evil.com") and
 * any whitespace or control character, which browsers drop when reading a URL ("/\t/evil.com" becomes
 * "//evil.com"). Shared by the sign-in page, its form and SAML single sign-on.
 */
export const safeReturnTo = (p: string | null | undefined): string => {
  if (!p || !/^\/(?![/\\])[\x21-\x7e]*$/.test(p)) return "/mail";
  // Judge the path the browser will actually open ("/mail/../api/x" and "/API/x" are API paths too).
  let path: string;
  // Percent escapes are decoded too ("/%61pi/x" is "/api/x"); anything that doesn't decode is refused.
  try { path = decodeURIComponent(new URL(p, "http://local").pathname).toLowerCase(); } catch { return "/mail"; }
  return path === "/api" || path.startsWith("/api/") ? "/mail" : p;
};
