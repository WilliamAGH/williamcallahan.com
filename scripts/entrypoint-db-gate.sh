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

# Runtimes use a direct database route. Off-network builds may explicitly select
# their reachable endpoint via INTERNAL_DATABASE_HOST and INTERNAL_DATABASE_PORT.
rewrite_database_url_for_internal_service() {
    if [ -z "${DATABASE_URL:-}" ]; then
        return 0
    fi

    local rewritten_url
    if ! rewritten_url="$(
        DATABASE_URL="$DATABASE_URL" \
        EXTERNAL_PRODUCTION_DB_HOST="${EXTERNAL_PRODUCTION_DB_HOST:-}" \
        EXTERNAL_PRODUCTION_DB_PORT="${EXTERNAL_PRODUCTION_DB_PORT:-}" \
        INTERNAL_DATABASE_HOST="${INTERNAL_DATABASE_HOST:-}" \
        INTERNAL_DATABASE_PORT="${INTERNAL_DATABASE_PORT:-}" \
        node <<'NODE'
const { BlockList, isIP } = require("node:net");
const normalizeHost = (host) => host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
const directNetworks = new BlockList();
directNetworks.addSubnet("10.0.0.0", 8);
directNetworks.addSubnet("172.16.0.0", 12);
directNetworks.addSubnet("192.168.0.0", 16);
directNetworks.addSubnet("100.64.0.0", 10); // Tailnet IPv4 range.
directNetworks.addSubnet("fd7a:115c:a1e0::", 48, "ipv6"); // Tailnet IPv6 range.

try {
  const parsed = new URL(process.env.DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error("Expected a PostgreSQL URL with a host.");
  }
  const currentHost = normalizeHost(parsed.hostname);
  const currentPort = parsed.port || "5432";
  const loopback = currentHost === "localhost" || currentHost === "::1" ||
    (isIP(currentHost) === 4 && currentHost.startsWith("127."));
  if (loopback) process.exit(0);

  const externalHost = normalizeHost(process.env.EXTERNAL_PRODUCTION_DB_HOST.trim());
  const externalPort = process.env.EXTERNAL_PRODUCTION_DB_PORT.trim();
  const knownExternal = externalHost && currentHost === externalHost &&
    (!externalPort || currentPort === externalPort);
  const ipVersion = isIP(currentHost);
  const directRoute = ipVersion
    ? directNetworks.check(currentHost, ipVersion === 6 ? "ipv6" : "ipv4")
    : /^[a-z0-9-]+$/.test(currentHost) || /\.(internal|local|ts\.net)$/.test(currentHost);
  if (!knownExternal && directRoute) process.exit(0);

  const targetHost = process.env.INTERNAL_DATABASE_HOST.trim();
  const targetPort = process.env.INTERNAL_DATABASE_PORT.trim();
  if (!targetHost || !targetPort) {
    throw new Error("INTERNAL_DATABASE_HOST and INTERNAL_DATABASE_PORT are required for a non-direct DATABASE_URL.");
  }
  const host = normalizeHost(targetHost);
  const portNumber = Number(targetPort);
  if (!(isIP(host) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) ||
      !/^\d+$/.test(targetPort) || portNumber < 1 || portNumber > 65535) {
    throw new Error("Invalid INTERNAL_DATABASE_HOST or INTERNAL_DATABASE_PORT.");
  }
  const port = String(portNumber);
  if (host === currentHost && port === currentPort) process.exit(0);
  parsed.hostname = isIP(host) === 6 ? `[${host}]` : host;
  parsed.port = port;
  process.stdout.write(parsed.toString());
} catch (error) {
  console.error("[Entrypoint] Failed to route DATABASE_URL:", error.message);
  process.exitCode = 1;
}
NODE
    )"; then
        return 1
    fi

    if [ -n "$rewritten_url" ]; then
        export DATABASE_URL="$rewritten_url"
        echo "✅ [Entrypoint] Rewrote DATABASE_URL to the configured database endpoint"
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
  host = parsed.hostname.replace(/^\[|\]$/g, "");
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
