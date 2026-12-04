#!/usr/bin/env bash
# Shared startup and database gate for the web and scheduler containers.

abort_bootstrap() {
    echo "[Entrypoint] Signal received during bootstrap; aborting startup" >&2
    # Bootstrap runs one job at a time. Address the job directly so a signal
    # between launch and wait still reaches the child, not a stale PID.
    if kill -TERM %+ 2>/dev/null; then
        wait %+ 2>/dev/null || true
    fi
    exit 143
}

run_bootstrap_step() {
    # Bash dispatches traps during wait, not while an external command runs
    # in the foreground. Preserve stdin for the database probe's here-document.
    "$@" <&0 &
    wait "$!"
}

# Every runtime (production, development, preview) reaches the one shared database
# through the internal tailnet route; only off-tailnet GitHub-hosted builds use the
# public listener, and their workflow points INTERNAL_DATABASE_* at it.
EXTERNAL_PRODUCTION_DB_HOST="167.234.219.57"
EXTERNAL_PRODUCTION_DB_PORT="5438"

rewrite_database_url_for_internal_service() {
    if [ -z "${DATABASE_URL:-}" ]; then
        return 0
    fi

    local internal_host="${INTERNAL_DATABASE_HOST:-}"
    local internal_port="${INTERNAL_DATABASE_PORT:-}"
    local rewritten_url

    if ! rewritten_url="$(
        DATABASE_URL="$DATABASE_URL" \
        EXTERNAL_DB_HOST="$EXTERNAL_PRODUCTION_DB_HOST" \
        EXTERNAL_DB_PORT="$EXTERNAL_PRODUCTION_DB_PORT" \
        INTERNAL_DB_HOST="$internal_host" \
        INTERNAL_DB_PORT="$internal_port" \
        node <<'NODE'
const raw = process.env.DATABASE_URL ?? "";
if (!raw) {
  process.exit(0);
}
try {
  const parsed = new URL(raw);
  const currentPort = parsed.port || "5432";
  const isExternalEndpoint =
    parsed.hostname === process.env.EXTERNAL_DB_HOST &&
    currentPort === process.env.EXTERNAL_DB_PORT;
  if (!isExternalEndpoint) {
    process.exit(0);
  }
  const targetHost = process.env.INTERNAL_DB_HOST;
  const targetPort = process.env.INTERNAL_DB_PORT;
  if (!targetHost || !targetPort) {
    console.error("[Entrypoint] INTERNAL_DATABASE_HOST and INTERNAL_DATABASE_PORT are required to route DATABASE_URL off the public proxy listener.");
    process.exit(1);
  }
  const targetChanged = parsed.hostname !== targetHost || currentPort !== targetPort;
  if (targetChanged) {
    parsed.hostname = targetHost;
    parsed.port = targetPort;
    process.stdout.write(parsed.toString());
  }
} catch (e) {
  console.error("[Entrypoint] Failed to parse DATABASE_URL for internal rewrite:", e?.message ?? e);
  process.exit(1);
}
NODE
    )"; then
        return 1
    fi

    if [ -n "$rewritten_url" ]; then
        export DATABASE_URL="$rewritten_url"
        echo "✅ [Entrypoint] Rewrote DATABASE_URL to internal DB service (${internal_host}:${internal_port})"
    fi
}

check_database_endpoint_once() {
    run_bootstrap_step node <<'NODE'
const net = require("node:net");
const raw = process.env.DATABASE_URL ?? "";
if (!raw) {
  process.exit(0);
}
let host;
let port;
try {
  const parsed = new URL(raw);
  host = parsed.hostname;
  port = Number.parseInt(parsed.port || "5432", 10);
  if (!host || !Number.isInteger(port) || port <= 0) {
    process.exit(1);
  }
} catch {
  process.exit(1);
}
const timeoutMs = Number.parseInt(process.env.DATABASE_CONNECTIVITY_TIMEOUT_MS || "3000", 10);
const socket = net.connect({ host, port });
const onFailure = () => {
  socket.destroy();
  process.exit(1);
};
const timer = setTimeout(onFailure, timeoutMs);
socket.on("connect", () => {
  clearTimeout(timer);
  socket.end();
  process.exit(0);
});
socket.on("error", onFailure);
NODE
}

wait_for_database_readiness() {
    if [ -z "${DATABASE_URL:-}" ]; then
        echo "⚠️  [Entrypoint] DATABASE_URL is empty; skipping database readiness gate"
        return 0
    fi

    local max_attempts="${DATABASE_STARTUP_MAX_ATTEMPTS:-30}"
    local retry_seconds="${DATABASE_STARTUP_RETRY_SECONDS:-2}"
    local attempt=1

    echo "🩺 [Entrypoint] Waiting for database endpoint readiness before startup..."
    while [ "$attempt" -le "$max_attempts" ]; do
        if check_database_endpoint_once; then
            echo "✅ [Entrypoint] Database endpoint is reachable"
            return 0
        fi
        echo "⏳ [Entrypoint] Database not reachable yet (attempt ${attempt}/${max_attempts}); retrying in ${retry_seconds}s"
        run_bootstrap_step sleep "$retry_seconds"
        attempt=$((attempt + 1))
    done

    echo "❌ [Entrypoint] Database endpoint did not become reachable in time; exiting"
    return 1
}

require_embedding_failures_migration() {
    if [ -z "${AI_DEFAULT_EMBEDDING_MODEL:-}" ]; then
        return 0
    fi
    if [ -z "${DATABASE_URL:-}" ]; then
        echo "❌ [Entrypoint] Cannot verify required migration 0024_embedding-failures: DATABASE_URL is empty" >&2
        return 1
    fi

    run_bootstrap_step node --input-type=module <<'NODE'
import postgres from "postgres";

const requiredMigrationError =
  "Required database migration 0024_embedding-failures is missing: public.embedding_failures does not exist. Run Drizzle migrations before deploying the scheduler.";
const sql = postgres(process.env.DATABASE_URL, {
  max: 1,
  connect_timeout: 5,
  idle_timeout: 1,
  prepare: false,
  ssl: "require",
});

try {
  const [migration] =
    await sql`SELECT to_regclass('public.embedding_failures') IS NOT NULL AS present`;
  if (migration?.present !== true) throw new Error(requiredMigrationError);
  console.log("✅ [Entrypoint] Required migration 0024_embedding-failures is present");
} catch (error) {
  console.error(
    "❌ [Entrypoint] Scheduler database preflight failed:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 1 });
}
NODE
}
