#!/bin/sh
set -e

echo "🚀 Starting SlickSync..."
echo "INSTANCE=${INSTANCE:-unknown}"

# Something the person setting this up has to fix first. Said once, in a box,
# and then the container waits instead of restarting in a loop that buries the
# message. "docker stop" still ends it at once.
setup_message() {
  echo ""
  echo "=================================================================="
  printf '%s\n' "$@"
  echo "=================================================================="
  echo ""
}
wait_a_moment() {
  sleep "${SLICKSYNC_SETUP_WAIT_SECONDS:-5}" &
  wait $! || true
}
can_write_to() {
  touch "$1/.test" 2>/dev/null && rm -f "$1/.test" 2>/dev/null
}

# Set configuration based on INSTANCE
case "$INSTANCE" in
  'private')
    export INSTANCE_TYPE="private"
    export NEXT_PUBLIC_INSTANCE_TYPE="private"
    export DATABASE_URL="file:///app/data/sqlite.db"
    export SCHEMA="/app/prisma/schema.sqlite.prisma"
    ;;
  'public')
    export INSTANCE_TYPE="public"
    export NEXT_PUBLIC_INSTANCE_TYPE="public"
    export SCHEMA="/app/prisma/schema.postgres.prisma"
    # DATABASE_URL should be set by compose file
    if [ -z "${DATABASE_URL:-}" ]; then
      setup_message \
        "This is the public version of SlickSync, for many separate" \
        "households. It needs a Postgres database, and none is set." \
        "" \
        "For one household, use this image instead:" \
        "    ghcr.io/slicknsliding/slicksync:private"
      trap 'exit 0' TERM INT
      while true; do wait_a_moment; done
    fi
    ;;
  *)
    echo "❌ Unknown INSTANCE: $INSTANCE. Must be 'private' or 'public'"
    exit 1
    ;;
esac

export PRISMA_SCHEMA_PATH="$SCHEMA"
echo "Using Prisma schema: $PRISMA_SCHEMA_PATH"
# Never print the database password: this line lands in `docker logs` and in
# any log viewer. user:password@ becomes user:***@; file: URLs are unchanged.
SAFE_DATABASE_URL=$(printf '%s' "$DATABASE_URL" | sed -E 's#(://[^:/@]*:)[^@]*@#\1***@#')
echo "INSTANCE_TYPE=${INSTANCE_TYPE} DATABASE_URL=${SAFE_DATABASE_URL}"

# Ensure SQLite dir exists and is writable if using file: URL
if echo "$DATABASE_URL" | grep -q '^file:'; then
  DB_FILE=${DATABASE_URL#file:}
  DB_DIR=$(dirname "$DB_FILE")
  mkdir -p "$DB_DIR" || true
  # Take ownership and ensure write perms for current user
  chown -R "$(id -u):$(id -g)" "$DB_DIR" 2>/dev/null || true
  chmod 775 "$DB_DIR" 2>/dev/null || true
  # A folder Docker made for a "./somewhere:/app/data" mapping belongs to root,
  # and nothing works until it can be written to. Carries on by itself once it can.
  if ! can_write_to "$DB_DIR"; then
    setup_message \
      "SlickSync can't save to its data folder yet." \
      "" \
      "On your server, run this on the folder you mapped to /app/data:" \
      "    sudo chown -R $(id -u):$(id -g) /path/to/that/folder" \
      "" \
      "It carries on by itself a few seconds later."
    trap 'exit 0' TERM INT
    until can_write_to "$DB_DIR"; do wait_a_moment; done
    trap - TERM INT
    echo "The data folder is fine now, carrying on."
  fi
  # Ensure DB file exists
  touch "$DB_FILE" 2>/dev/null || true
fi

# If Full-data backups are on and the SQLite file is damaged, start from the
# newest snapshot that verifies (never touches a missing/empty file, Postgres,
# or an instance with backups off). Before anything opens the database.
if [ "$INSTANCE" != "public" ]; then
  bun scripts/boot-restore.js || true
fi

echo "📊 Prisma client already generated in Docker build..."
# Skip Prisma generation since it's already done in the Docker build stage
# bunx prisma generate --schema "$PRISMA_SCHEMA_PATH"

echo "📊 Applying Prisma schema..."
if [ "$INSTANCE" = "public" ]; then
  echo "➡️ Running migrate deploy (Postgres)"
  bunx prisma migrate deploy --schema "$PRISMA_SCHEMA_PATH" || true
else
  echo "➡️ Skipping migrate deploy for SQLite (private)"
  # Clean up any migration conflicts for SQLite (ignore permission errors)
  if [ -f "prisma/migration_lock.toml" ]; then
    echo "➡️ Cleaning up migration lock for SQLite"
    rm -f prisma/migration_lock.toml 2>/dev/null || echo "⚠️ Could not remove migration lock (permission denied)"
  fi
  if [ -d "prisma/migrations" ]; then
    echo "➡️ Cleaning up migrations directory for SQLite"
    rm -rf prisma/migrations 2>/dev/null || echo "⚠️ Could not remove migrations directory (permission denied)"
  fi
fi
echo "➡️ Ensuring schema is applied (db push)"
if [ "$INSTANCE" = "public" ]; then
  # NEVER --accept-data-loss against the live multi-tenant Postgres DB - that
  # would silently force-apply ANY diff, including destructive ones, on every
  # container restart with zero review.
  #
  # A plain "bunx prisma db push" is all-or-nothing per invocation: if a
  # single deploy's schema diff mixes safe (ADD COLUMN) and destructive (DROP
  # COLUMN) changes - completely normal for a real batch of feature work -
  # push refuses the WHOLE batch, INCLUDING the safe half, and used to just
  # log a warning and boot anyway on the stale schema (see git history on this
  # line for the incident that caused - 2026-08-19, slicksync.vip down for
  # ~15min because four tables' worth of already-shipped-code-needs-them
  # columns never got applied, bundled with two unrelated drops). This script
  # splits the diff and auto-applies the safe half. Loudly logs (does NOT
  # silently swallow) anything destructive that's still pending - but does
  # NOT exit non-zero for it, because start.sh runs under "set -e": a
  # non-zero exit here aborts the ENTIRE boot script before the server ever
  # starts, which is worse than the original bug (a fully-down container
  # instead of one serving everything except whatever the pending drift
  # touches). Confirmed live 2026-08-20: this exact mistake took
  # slicksync.vip down a second time, immediately after "fixing" the first
  # outage - see scripts/safe-db-push.js for the full writeup.
  # >>> db-update-status
  # Leaves a small status in the data folder for the server's next boot
  # (utils/dbUpdateStatus.js): {"status":"ok"|"failed","left":N|null,"at":...}.
  # Counts and a time only - never the database address. Every step is
  # guarded: this must never end the script (set -e) or hold the boot up.
  DB_STATUS_DIR=${SLICKSYNC_DATA_DIR:-/app/data}
  DB_STATUS_FILE="$DB_STATUS_DIR/db-update.json"
  rm -f "$DB_STATUS_FILE" 2>/dev/null || true
  DB_PUSH_RC=0
  ${DB_PUSH_CMD:-node scripts/safe-db-push.js} || DB_PUSH_RC=$?
  if [ "$DB_PUSH_RC" = "0" ]; then
    printf '{"status":"ok","at":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DB_STATUS_FILE" 2>/dev/null || true
  elif [ ! -s "$DB_STATUS_FILE" ]; then
    # The helper died before it could say how many changes were left.
    printf '{"status":"failed","left":null,"at":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DB_STATUS_FILE" 2>/dev/null || true
  fi
  # <<< db-update-status
else
  # --skip-generate: the client is generated when the image is built. A
  # container run as a different user than the image's (common, to match a
  # data folder's owner) cannot write node_modules, so generating here only
  # printed a "Can't write to node_modules/prisma" error on every boot.
  # A copy of the database first when the schema is about to change, since
  # --accept-data-loss would take a dropped column's data with it (see
  # scripts/sqlite-schema-backup.js). It never stops the boot.
  node scripts/sqlite-schema-backup.js || true
  bunx prisma db push --schema "$PRISMA_SCHEMA_PATH" --accept-data-loss --skip-generate || \
    echo "❌ The database schema could not be brought up to date. SlickSync is starting anyway, but anything new in this version may fail. A copy taken before the change, if one was needed, is next to the database as *.pre-schema-*."
fi

export NODE_OPTIONS="--dns-result-order=ipv4first"

echo "🌐 Starting frontend server on port ${FRONTEND_PORT:-3000}..."

# Check if we should run in development mode (non-minified React errors)
WANT_DEV=false
if [ "${NEXT_DEV:-false}" = "true" ] || [ "${NODE_ENV:-production}" = "development" ]; then
  # Development mode needs the client's full node_modules, which the image no
  # longer ships (it runs the slim standalone server) - only a source
  # checkout has it.
  if [ -d "/app/client/node_modules/next" ]; then
    WANT_DEV=true
  else
    echo "⚠️  Development mode needs a source checkout; this image runs production mode"
  fi
fi
if [ "$WANT_DEV" = "true" ]; then
  echo "🔧 Running Next.js in DEVELOPMENT mode (non-minified errors enabled)"
  cd /app/client && npx next dev -H 0.0.0.0 -p ${FRONTEND_PORT:-3000} &
else
  echo "🚀 Running Next.js in PRODUCTION mode"
  # The standalone server (output: 'standalone') reads its port from PORT,
  # not a -p flag, and finds its files beside itself.
  if [ -f "/app/client/.next/standalone/server.js" ]; then
    # next-body-cap.js: a body declared over Next's proxy cap gets 413 at once
    # instead of hanging for a minute, and the visitor's address is passed on
    # when no reverse proxy did (see that file).
    cd /app/client/.next/standalone && HOSTNAME=0.0.0.0 PORT=${FRONTEND_PORT:-3000} bun --preload /app/scripts/next-body-cap.js server.js &
  else
    cd /app/client && HOSTNAME=0.0.0.0 PORT=${FRONTEND_PORT:-3000} bun run start &
  fi
fi
FRONTEND_PID=$!

sleep 2

echo "🔧 Starting backend server on port ${BACKEND_PORT:-4000}..."
# stdbuf -oL -eL forces line-buffered stdout/stderr. Without it, bun appears
# to fully-buffer output once backgrounded in a non-TTY context (this
# container), meaning console.log/console.warn/console.error from the app
# itself accumulate in an internal buffer and may never flush — the process
# runs and serves requests completely normally, but produces no visible
# logs at all. stdbuf execs directly into the wrapped command (it does not
# stay around as a separate parent process), so $! below still correctly
# captures bun's own PID for the cleanup/kill logic further down.
cd /app && HOST=0.0.0.0 PORT=${BACKEND_PORT:-4000} INSTANCE_TYPE=${INSTANCE_TYPE} DATABASE_URL=${DATABASE_URL} stdbuf -oL -eL bun server/index.js &
BACKEND_PID=$!

stop_children() {
  echo "🛑 Shutting down services..."
  kill $BACKEND_PID 2>/dev/null || true
  kill $FRONTEND_PID 2>/dev/null || true
  # Then wait - but never forever. Every open page holds a live-update
  # stream, and the frontend will not finish draining while one is open, so
  # this wait used to sit here until Docker gave up at its ten-second limit
  # and killed the whole container. Measured: a stop with one page open took
  # 10.4s and ended in a kill; with none, 1.8s and a clean exit. So a
  # watchdog ends the stragglers, and the wait below is scoped to the two
  # services rather than every background job this script ever started.
  # Every kill here needs its own "|| true": this script runs under set -e,
  # and the backend has usually already exited by the time the watchdog
  # fires, so without it the first kill fails, the subshell aborts on the
  # spot, and the frontend - the one actually holding things open - is never
  # ended at all. Measured that exact mistake: the container sat for 33
  # seconds with the frontend still running.
  # The frontend still goes at 3s. The backend gets until 8s (still inside
  # Docker's 10) because it may be waiting for an addon sync to finish
  # writing - see shutdown() in server/index.js; it exits as soon as none is
  # running, so a normal stop is no slower.
  ( sleep 3
    kill -9 $FRONTEND_PID 2>/dev/null || true
    sleep 5
    kill -9 $BACKEND_PID 2>/dev/null || true ) &
  wait $BACKEND_PID $FRONTEND_PID 2>/dev/null || true
}

# docker stop: clean exit.
cleanup() {
  stop_children
  exit 0
}

trap cleanup SIGTERM SIGINT

# ---------------------------------------------------------------------------
# Supervision. This script used to end with "wait $BACKEND_PID $FRONTEND_PID",
# which only returns when BOTH have died: a dead backend with a live web
# server kept the container "up" (and Docker's restart policy idle) forever.
# Now either one dying ends the script with a non-zero exit, and Docker's
# restart: unless-stopped brings the whole container back. A freeze watchdog
# does the same when the app's own health check (the Dockerfile HEALTHCHECK:
# backend /health with its database round trip, plus the web page) keeps
# failing for FREEZE_SECONDS.
#
# Everything here runs under set -e, so every test, curl and kill is inside
# an if / || true: a failing probe must never end this script by accident.
# Waits are "sleep & wait $!" so a docker stop (SIGTERM -> trap) is handled at
# once instead of after the sleep or a hung curl finishes.
# ---------------------------------------------------------------------------
DATA_DIR=${SLICKSYNC_DATA_DIR:-/app/data}
FREEZE_SECONDS=${SLICKSYNC_FREEZE_SECONDS:-300}
BOOT_GRACE_SECONDS=${SLICKSYNC_BOOT_GRACE_SECONDS:-900}
TICK_SECONDS=${SLICKSYNC_TICK_SECONDS:-5}
PROBE_EVERY=${SLICKSYNC_PROBE_EVERY:-15}

# A process still in the table as a zombie counts as dead.
is_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  if [ -r "/proc/$1/status" ]; then
    case "$(sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "/proc/$1/status" 2>/dev/null)" in
      Z|X) return 1 ;;
    esac
  fi
  return 0
}

# Leaves a note for the server's next boot (utils/bootNotes.js).
leave_restart_note() {
  printf '{"reason":"%s","at":"%s"}' "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DATA_DIR/self-restart.json" 2>/dev/null || true
}

restart_exit() {
  echo "🔁 $2 - stopping everything so the container restarts"
  leave_restart_note "$1"
  stop_children
  exit 1
}

# The same two checks as the Dockerfile HEALTHCHECK.
probe_health() {
  curl -fsS -m 8 -o /dev/null "http://127.0.0.1:${BACKEND_PORT:-4000}/health" &&
    curl -fsS -m 8 -o /dev/null "http://127.0.0.1:${FRONTEND_PORT:-3000}/"
}

# A self-update is running (or just ran): the update helper has its own
# two-minute health gate and rollback, and writes this marker first.
update_in_progress() {
  [ -f "$DATA_DIR/pending-update-check.json" ] || return 1
  [ -n "$(find "$DATA_DIR/pending-update-check.json" -mmin -15 2>/dev/null)" ]
}

watchdog_enabled() {
  [ "$(cat "$DATA_DIR/auto-restart" 2>/dev/null)" != "off" ]
}

STARTED_AT=$(date +%s)
SEEN_HEALTHY=0
FAILING_SINCE=0
LAST_PROBE=0

while true; do
  sleep "$TICK_SECONDS" &
  wait $! || true

  if ! is_alive "$BACKEND_PID"; then
    restart_exit backend-exited "The backend process exited"
  fi
  if ! is_alive "$FRONTEND_PID"; then
    restart_exit web-exited "The web server process exited"
  fi

  NOW=$(date +%s)
  if [ $((NOW - LAST_PROBE)) -lt "$PROBE_EVERY" ]; then
    continue
  fi
  LAST_PROBE=$NOW

  # Never count anything during a self-update or with the switch off.
  if update_in_progress || ! watchdog_enabled; then
    FAILING_SINCE=0
    continue
  fi

  probe_health >/dev/null 2>&1 &
  PROBE_PID=$!
  if wait $PROBE_PID; then
    SEEN_HEALTHY=1
    FAILING_SINCE=0
    continue
  fi

  # Not healthy. Boot gets a long grace: until the app has been healthy once,
  # failures only count after BOOT_GRACE_SECONDS (schema update, big database).
  if [ "$SEEN_HEALTHY" = "0" ] && [ $((NOW - STARTED_AT)) -lt "$BOOT_GRACE_SECONDS" ]; then
    continue
  fi
  if [ "$FAILING_SINCE" = "0" ]; then
    FAILING_SINCE=$NOW
    echo "⚠️  Health check failing; will restart if it is still failing in ${FREEZE_SECONDS}s"
  fi
  if [ $((NOW - FAILING_SINCE)) -ge "$FREEZE_SECONDS" ]; then
    restart_exit frozen "The health check has failed for ${FREEZE_SECONDS}s"
  fi
done
