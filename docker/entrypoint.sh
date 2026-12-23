#!/bin/sh
# Starts one Bishnoi process. Usage: bishnoi-entrypoint <web|worker|smtp|mail-access|dav|migrate>
set -e

role="${1:-web}"
export BISHNOI_ROLE="$role"
echo "$role" > /tmp/bishnoi-role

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
