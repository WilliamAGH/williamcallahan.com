#!/usr/bin/env bash
# Web container entrypoint: database gate, then the Next.js server.
# Background data work (scheduler, populator, sitemap submission) runs in the
# dedicated scheduler container — see scheduler/entrypoint.sh.
set -euo pipefail

# shellcheck source=scripts/entrypoint-db-gate.sh
source /app/scripts/entrypoint-db-gate.sh
trap abort_bootstrap TERM INT

rewrite_database_url_for_internal_service
wait_for_database_readiness

echo "🔑 [Entrypoint] Ensuring cache directory exists..."
mkdir -p /app/cache/s3_data
echo "✅ [Entrypoint] Cache directory /app/cache/s3_data ensured."

echo "🚀 [Entrypoint] Starting main application..."

# Hand PID 1 to the command passed to the entrypoint (CMD in Dockerfile),
# ["node", "--import", "./scripts/web-shutdown.mjs", "./node_modules/next/dist/bin/next", "start"].
# Replacing bash with `exec "$@"` keeps Node as PID 1 so our shutdown preload
# intercepts SIGTERM and drains in-flight requests cleanly. Runs as non-root user 'nextjs' (UID 1001).
exec "$@"
