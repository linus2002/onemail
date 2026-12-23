# One image for every Bishnoi process. The first argument picks the role:
#   web | worker | smtp | mail-access | dav | migrate | create-org
# See docker-compose.yml (ready for Coolify) and DEPLOYMENT.md → "Docker and Coolify".

ARG NODE_VERSION=22

# ---- dependencies (dev included: the build and the tsx-run services need them) ----
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

# ---- production build of the web app ----
FROM deps AS build
WORKDIR /app
COPY . .
# Afterwards embedded-postgres (only the local development database; the build type-checks its script) is dropped.
# The build runs with NODE_ENV=production, which requires these (src/server/env.ts). Placeholders only:
# nothing is encrypted, stored or served with them, and they are not carried into the final image.
RUN NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    APP_ORIGIN=https://build.invalid \
    APP_ENCRYPTION_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    DATABASE_URL=postgres://build:build@127.0.0.1:5432/build \
    npm run build \
 && rm -rf node_modules/embedded-postgres node_modules/@embedded-postgres node_modules/.cache .next/cache

# ---- runtime ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    STORAGE_LOCAL_DIR=/app/storage \
    BACKUP_DIR=/app/backups \
    PORT=3000

# tini: forwards SIGTERM so each service shuts down cleanly; ca-certificates: TLS to the relay, AI and DNS-over-HTTPS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build --chown=node:node /app/public ./public
COPY --from=build --chown=node:node /app/drizzle ./drizzle
COPY --from=build --chown=node:node /app/src ./src
COPY --from=build --chown=node:node /app/services ./services
COPY --from=build --chown=node:node /app/scripts ./scripts
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json /app/next.config.ts /app/tsconfig.json ./
COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/bishnoi-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/bishnoi-entrypoint \
 && chmod +x /usr/local/bin/bishnoi-entrypoint \
 && mkdir -p /app/storage /app/backups /app/certs \
 && chown -R node:node /app/storage /app/backups /app/certs

# Runs without root. Mail ports below 1024 are mapped by the host (25 → 2525, 993 → 1993, ...).
USER node
# No VOLUME line: it would give every role anonymous volumes it never uses. docker-compose.yml mounts named
# volumes (storage, backups) where they are needed and the TLS directory (CERTS_DIR) read-only.
EXPOSE 3000 5232 2525 1143 1110 1587 1465 1993 1995 4190

# The web role answers /api/health (200 when the database answers). The other roles have no HTTP port and
# report healthy while running; the entrypoint records the role in /tmp/bishnoi-role.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD [ "sh", "-c", "[ \"$(cat /tmp/bishnoi-role 2>/dev/null)\" != web ] || node -e \"fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))\"" ]

ENTRYPOINT ["/usr/bin/tini", "--", "bishnoi-entrypoint"]
CMD ["web"]
