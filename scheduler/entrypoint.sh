#!/usr/bin/env bash
# Scheduler container entrypoint: database gate, then the cron scheduler as PID 1.
# The scheduler runs the initial data bootstrap and sitemap submission as its first job,
# so it heartbeats from its first seconds however long or badly the bootstrap goes.
# The web container (scripts/entrypoint.sh) serves traffic only.
set -euo pipefail

# shellcheck source=scripts/entrypoint-db-gate.sh
source /app/scripts/entrypoint-db-gate.sh
trap abort_bootstrap TERM INT

rewrite_database_url_for_internal_service
wait_for_database_readiness

echo "🔑 [Entrypoint] Ensuring cache directory exists..."
mkdir -p /app/cache/s3_data

is_scheduler_command() {
    [ "$#" -eq 5 ] \
        && [ "$1" = "node" ] \
        && [ "$2" = "--import" ] \
        && [ "$3" = "tsx" ] \
        && [ "$4" = "scheduler/scheduler.ts" ] \
        && [ "$5" = "--bootstrap" ]
}

if ! is_scheduler_command "$@"; then
    echo "[Entrypoint] Running one-shot command: $*"
    exec "$@"
fi

require_embedding_failures_migration

echo "🕒 [Entrypoint] Starting scheduler..."

# Hand PID 1 to the command passed to the entrypoint (CMD in Dockerfile),
# ["node", "--import", "tsx", "scheduler/scheduler.ts", "--bootstrap"]. Loading the scheduler
# in-process is what makes this work: a `node --run` or `tsx` CLI parent would
# fork the real script and register no handler of its own, and the kernel
# discards signals sent to a PID 1 that still has the default disposition.
# scheduler/scheduler.ts installs the SIGTERM handler that drains in-flight work.
trap - TERM INT
exec "$@"
