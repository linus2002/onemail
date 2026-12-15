import type { NextConfig } from "next";

/**
 * Content Security Policy for the app's pages: a backstop if anything in mail content ever got past the sanitizer.
 * Next.js puts inline bootstrap scripts in every page, so without per-request nonces script-src needs
 * 'unsafe-inline' (see node_modules/next/dist/docs/01-app/02-guides/content-security-policy.md); everything else is
 * locked to this origin. img-src allows remote images because a message's frame (Reader, srcdoc) inherits this
 * policy and shows remote pictures when the person asks for them. API responses set their own, stricter policies.
 *
 * Deliberately left out: upgrade-insecure-requests (it would rewrite http:// pictures in mail to https://, which
 * many senders don't serve, and the http:// development server's own requests); HSTS includeSubDomains (it binds
 * every subdomain of the app's domain, which this app doesn't own); nonces (they need every page rendered per
 * request). So this policy limits where content can load from, but inline script still runs: the HTML sanitizer
 * (mail/sanitize.ts) and the sandboxed message frame remain the main defence against script in mail.
 */
const isDev = process.env.NODE_ENV === "development";
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "media-src 'self' blob: data:",
  "connect-src 'self'",
  "frame-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ");

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  // Browsers ignore HSTS received over plain http, so it's safe to always send; behind https it pins the site to https.
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ["pg", "mailparser", "nodemailer", "imapflow", "smtp-server", "sanitize-html", "pst-extractor", "unpdf",
    // @peculiar/x509 (used by SAML keys and @simplewebauthn/server) relies on tsyringe, which needs the
    // reflect-metadata polyfill loaded first; bundling reorders that, so Node loads them directly.
    "@simplewebauthn/server", "@peculiar/x509", "tsyringe", "reflect-metadata"],
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // Pages only: API routes answer JSON, or set their own policy (attachments, share pages, previews).
      { source: "/((?!api/|_next/static|_next/image).*)", headers: [{ key: "Content-Security-Policy", value: csp }] },
    ];
  },
  async redirects() {
    // Calendar and contacts apps look for CalDAV / CardDAV here (RFC 6764); the service runs separately (services/dav).
    const dav = process.env.DAV_PUBLIC_URL;
    return dav ? [
      { source: "/.well-known/caldav", destination: dav, permanent: false },
      { source: "/.well-known/carddav", destination: dav, permanent: false },
    ] : [];
  },
  async rewrites() {
    // MTA-STS: https://mta-sts.<domain>/.well-known/mta-sts.txt (src/server/mail/mta-sts.ts).
    return [
      { source: "/.well-known/mta-sts.txt", destination: "/api/mta-sts/policy" },
      // JMAP (access/jmap.ts): the session resource.
      { source: "/.well-known/jmap", destination: "/api/jmap/session" },
      // Automatic setup for mail apps (src/server/access/autoconfig.ts).
      { source: "/mail/config-v1.1.xml", destination: "/api/autoconfig" },
      { source: "/.well-known/autoconfig/mail/config-v1.1.xml", destination: "/api/autoconfig" },
      { source: "/autodiscover/autodiscover.xml", destination: "/api/autodiscover" },
      { source: "/Autodiscover/Autodiscover.xml", destination: "/api/autodiscover" },
      // OpenPGP Web Key Directory (src/server/mail/pgp.ts): direct and advanced (openpgpkey.<domain>) forms.
      { source: "/.well-known/openpgpkey/hu/:hash", destination: "/api/wkd/:hash" },
      { source: "/.well-known/openpgpkey/:domain/hu/:hash", destination: "/api/wkd/:hash?d=:domain" },
      { source: "/.well-known/openpgpkey/policy", destination: "/api/wkd-policy" },
      { source: "/.well-known/openpgpkey/:domain/policy", destination: "/api/wkd-policy" },
    ];
  },
};

export default config;
