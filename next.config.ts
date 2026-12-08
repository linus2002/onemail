import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  serverExternalPackages: ["pg", "mailparser", "nodemailer", "imapflow", "smtp-server", "sanitize-html", "pst-extractor", "unpdf",
    // @peculiar/x509 (used by SAML keys and @simplewebauthn/server) relies on tsyringe, which needs the
    // reflect-metadata polyfill loaded first; bundling reorders that, so Node loads them directly.
    "@simplewebauthn/server", "@peculiar/x509", "tsyringe", "reflect-metadata"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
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
