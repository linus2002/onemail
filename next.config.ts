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
  async rewrites() {
    // MTA-STS: https://mta-sts.<domain>/.well-known/mta-sts.txt (src/server/mail/mta-sts.ts).
    return [{ source: "/.well-known/mta-sts.txt", destination: "/api/mta-sts/policy" }];
  },
};

export default config;
