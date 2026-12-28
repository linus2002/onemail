#!/bin/sh
# Starts one Bishnoi process. Usage: bishnoi-entrypoint <web|worker|smtp|mail-access|dav|migrate|create-org>
set -e

role="${1:-web}"
export BISHNOI_ROLE="$role"
# The container's role, read by the HEALTHCHECK (web is checked over HTTP, the others are healthy while running).
# Written only for a long-running service started as the container's own command (tini, PID 1, is our parent, or we
# are PID 1 ourselves without tini): a
# one-off "bishnoi-entrypoint migrate" or "create-org" run with docker exec inside a running web container has
# another parent and must not overwrite it, or the healthcheck would stop checking web.
role_file="${BISHNOI_ROLE_FILE:-/tmp/bishnoi-role}"
case "$role" in
  web|worker|smtp|mail-access|dav)
    if [ "$PPID" = 1 ] || [ "$$" = 1 ]; then echo "$role" > "$role_file"; fi
    ;;
esac

if [ -z "$DATABASE_URL" ]; then
  echo "[bishnoi] DATABASE_URL is not set" >&2
  exit 1
fi

migrate() {
  echo "[bishnoi] applying database migrations"
  node_modules/.bin/tsx scripts/migrate.ts
}

case "$role" in
  web)
    # Apply migrations before serving (safe to repeat; each migration runs once). Set MIGRATE_ON_START=false
    # when a separate "migrate" container does it, or when running more than one web replica.
    if [ "${MIGRATE_ON_START:-true}" = "true" ]; then migrate; fi
    # BIND_HOST, not HOSTNAME: Docker sets HOSTNAME to the container id.
    exec node_modules/.bin/next start -H "${BIND_HOST:-0.0.0.0}" -p "${PORT:-3000}"
    ;;
  migrate)
    migrate
    ;;
  create-org)
    # One-off: the first organization and its administrator from ORG_NAME, ORG_DOMAIN, ADMIN_PASSWORD
    # (optional ADMIN_LOCAL_PART, ADMIN_NAME). Extra arguments pass through, e.g. --allow-more.
    shift
    exec node_modules/.bin/tsx scripts/create-org.ts "$@"
    ;;
  worker)
    exec node_modules/.bin/tsx services/worker/index.ts
    ;;
  smtp)
    exec node_modules/.bin/tsx services/smtp-inbound/index.ts
    ;;
  mail-access)
    exec node_modules/.bin/tsx services/mail-access/index.ts
    ;;
  dav)
    exec node_modules/.bin/tsx services/dav/index.ts
    ;;
  *)
    # Anything else runs as a command, e.g. "npm run backfill:smart-views".
    exec "$@"
    ;;
esac
