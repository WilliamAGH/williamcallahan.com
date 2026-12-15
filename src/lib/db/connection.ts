/**
 * PostgreSQL Connection (Drizzle + postgres.js)
 *
 * Supports both:
 * 1. Cloudflare Workers runtime via Hyperdrive (`getCloudflareContext().env.HYPERDRIVE.connectionString`)
 *    with per-request client isolation (required by `workerd` I/O boundaries).
 * 2. Node.js runtime (scheduler, scripts, local dev, Docker) via `process.env.DATABASE_URL`
 *    with a long-lived connection pool and `ssl: "require"`.
 *
 * WARNING [RT1]: The Node.js path uses `ssl: "require"`. Bun's TLS implementation
 * fails to negotiate signature algorithms with the PostgreSQL server. All
 * standalone database scripts MUST run under Node.js (not bun).
 * See CLAUDE.md [RT1] for the full runtime isolation policy.
 *
 * @module db/connection
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { PRODUCTION_HOSTNAME, SUBDOMAIN_PATTERN } from "@/lib/config/site-identity";
import { registerShutdownCleanup } from "@/lib/server/shutdown-cleanup";
import { isCloudflareWorkerRuntime, readCloudflareContext } from "@/lib/utils/cloudflare-runtime";

const DEFAULT_DATABASE_POOL_MAX = 5;
const PRODUCTION_ENVIRONMENT = "production";
const PHASE_ENV_KEY = "NEXT_PHASE" as const;
const BUILD_PHASE_VALUE = "phase-production-build" as const;

const normalizeEnvironmentName = (value: string | undefined): string => {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "prod") {
    return PRODUCTION_ENVIRONMENT;
  }
  if (normalized === "testing") {
    return "test";
  }
  return normalized;
};

/**
 * Derives the deployment environment from NEXT_PUBLIC_SITE_URL.
 * This is the most reliable signal because it reflects the actual deployment target,
 * not a separately-managed env var that can drift out of sync.
 *
 * For the production URL, NODE_ENV must also be "production" to prevent local
 * development (NODE_ENV=development) from accidentally writing to the shared database
 * when NEXT_PUBLIC_SITE_URL happens to point at the production domain.
 */
const resolveEnvironmentFromSiteUrl = (): { environment: string; source: string } | null => {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!siteUrl) return null;

  let parsed: URL;
  try {
    parsed = new URL(siteUrl);
  } catch {
    console.warn(
      `[db/connection] NEXT_PUBLIC_SITE_URL is not a valid URL: "${siteUrl}"; skipping site-URL resolution.`,
    );
    return null;
  }

  if (parsed.hostname === PRODUCTION_HOSTNAME) {
    // Guard: only resolve to production when NODE_ENV also confirms production runtime.
    // This prevents local dev with NEXT_PUBLIC_SITE_URL=production from writing.
    if (process.env.NODE_ENV?.trim() === PRODUCTION_ENVIRONMENT) {
      return { environment: PRODUCTION_ENVIRONMENT, source: "NEXT_PUBLIC_SITE_URL" };
    }
    return null;
  }

  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
    return { environment: "development", source: "NEXT_PUBLIC_SITE_URL" };
  }

  const DEV_SUBDOMAIN_PREFIXES = ["alpha", "dev", "sandbox"];
  const subdomainMatch = parsed.hostname.match(SUBDOMAIN_PATTERN);
  if (subdomainMatch?.[1]) {
    if (DEV_SUBDOMAIN_PREFIXES.includes(subdomainMatch[1])) {
      return { environment: "development", source: "NEXT_PUBLIC_SITE_URL" };
    }
    // Unknown subdomain of production host — treat as non-production to prevent
    // accidental writes from new/unrecognized deployments (e.g. beta.williamcallahan.com).
    console.warn(
      `[db/connection] Unrecognized subdomain "${subdomainMatch[1]}.williamcallahan.com"; resolving as development.`,
    );
    return { environment: "development", source: "NEXT_PUBLIC_SITE_URL" };
  }

  return null;
};

const resolveWriteEnvironment = (): { environment: string; source: string } => {
  // NEXT_PUBLIC_SITE_URL is the most reliable signal — it reflects the actual
  // deployment target and cannot drift like DEPLOYMENT_ENV.
  const fromSiteUrl = resolveEnvironmentFromSiteUrl();
  if (fromSiteUrl) return fromSiteUrl;

  const deploymentEnvironment = process.env.DEPLOYMENT_ENV?.trim();
  if (deploymentEnvironment && deploymentEnvironment.length > 0) {
    return {
      environment: normalizeEnvironmentName(deploymentEnvironment),
      source: "DEPLOYMENT_ENV",
    };
  }

  const nodeEnvironment = process.env.NODE_ENV?.trim();
  if (nodeEnvironment && nodeEnvironment.length > 0) {
    return {
      environment: normalizeEnvironmentName(nodeEnvironment),
      source: "NODE_ENV",
    };
  }

  return {
    environment: "unknown",
    source: "environment-default",
  };
};

export const resolveDatabaseAccessMode = (): {
  allowWrites: boolean;
  environment: string;
  source: string;
} => {
  const resolvedEnvironment = resolveWriteEnvironment();
  return {
    allowWrites: resolvedEnvironment.environment === PRODUCTION_ENVIRONMENT,
    ...resolvedEnvironment,
  };
};

export function assertDatabaseWriteAllowed(operation: string): void {
  const { allowWrites, environment, source } = resolveDatabaseAccessMode();
  if (allowWrites) {
    return;
  }

  throw new Error(
    `[db/write-guard] Blocked PostgreSQL write "${operation}" because ${source} resolved to "${environment}". ` +
      `NEXT_PUBLIC_SITE_URL="${process.env.NEXT_PUBLIC_SITE_URL ?? "(unset)"}"; ` +
      `DEPLOYMENT_ENV="${process.env.DEPLOYMENT_ENV ?? "(unset)"}"; ` +
      `NODE_ENV="${process.env.NODE_ENV ?? "(unset)"}". ` +
      "This project uses one shared database; only production runtime may write to PostgreSQL.",
  );
}

const resolveOptionalPositiveInt = (envName: string, defaultValue: number): number => {
  const rawValue = process.env[envName];
  if (!rawValue || rawValue.trim().length === 0) {
    return defaultValue;
  }

  const parsedValue = Number.parseInt(rawValue, 10);
  if (!Number.isInteger(parsedValue) || parsedValue <= 0) {
    throw new Error(`${envName} must be a positive integer. Received: "${rawValue}"`);
  }

  return parsedValue;
};

const createNodeClient = (connectionString: string): Sql => {
  const { allowWrites, environment } = resolveDatabaseAccessMode();

  return postgres(connectionString, {
    max: resolveOptionalPositiveInt("DATABASE_POOL_MAX", DEFAULT_DATABASE_POOL_MAX),
    // No idle_timeout: the database sits across the tailnet, so each fresh connect risks
    // a path renegotiation. postgres.js keeps idle sockets open with a 60s TCP keepalive
    // and recycles them via max_lifetime (30-60 min).
    connect_timeout: resolveOptionalPositiveInt("DATABASE_CONNECT_TIMEOUT_SECONDS", 10),
    ssl: "require",
    connection: {
      application_name: `williamcallahan.com:${environment || "unknown"}`,
      // The generated bookmarks.search_vector column makes PostgreSQL raise NOTICE
      // "word is too long to be indexed" (ts_parse.c) whenever scraped page text holds a
      // token over 2047 bytes (base64 blobs, minified data). The token is skipped by design,
      // and postgres.js prints each notice as a multi-line console record. Dropping the column
      // to filter such tokens is a structural migration, so notices are muted per connection;
      // WARNING and ERROR still reach the log.
      client_min_messages: "warning",
      default_transaction_read_only: !allowWrites,
    },
  });
};

const createHyperdriveClient = (connectionString: string): Sql => {
  const { allowWrites, environment } = resolveDatabaseAccessMode();

  // Cloudflare Hyperdrive terminates TLS to origin and pools connections at the edge.
  // fetch_types: false skips the extra type-catalog round-trip; prepare: true is required
  // for Hyperdrive transaction pooling and query caching.
  return postgres(connectionString, {
    max: resolveOptionalPositiveInt("DATABASE_POOL_MAX", DEFAULT_DATABASE_POOL_MAX),
    fetch_types: false,
    prepare: true,
    connection: {
      application_name: `williamcallahan.com:${environment || "unknown"}`,
      client_min_messages: "warning",
      default_transaction_read_only: !allowWrites,
    },
  });
};

const globalForDb = globalThis as typeof globalThis & {
  drizzleClientSingleton?: Sql;
};

const hyperdriveRequestDbCache = new WeakMap<object, PostgresJsDatabase>();

let nodeClient: Sql | undefined;
let nodeDb: PostgresJsDatabase | undefined;

const isDeferredConnectionContext = (): boolean =>
  isCloudflareWorkerRuntime() ||
  process.env.OPEN_NEXT_BUILD === "1" ||
  process.env[PHASE_ENV_KEY] === BUILD_PHASE_VALUE;

function getOrCreateNodeDb(): PostgresJsDatabase {
  if (nodeDb) return nodeDb;

  // Container entrypoints (scripts/entrypoint-db-gate.sh) route DATABASE_URL off the public
  // proxy listener before Node starts; this module reads the resolved value as given.
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required for PostgreSQL access.");
  }

  const client = globalForDb.drizzleClientSingleton ?? createNodeClient(databaseUrl);
  if (process.env.NODE_ENV !== PRODUCTION_ENVIRONMENT) {
    globalForDb.drizzleClientSingleton = client;
  }

  nodeClient = client;
  nodeDb = drizzle(client);
  return nodeDb;
}

function resolveActiveDb(): PostgresJsDatabase {
  const cfLookup = readCloudflareContext();
  if (cfLookup.available) {
    const hyperdriveUrl = cfLookup.context.env.HYPERDRIVE?.connectionString?.trim();
    if (hyperdriveUrl) {
      const requestKey = cfLookup.context.ctx;
      if (requestKey && typeof requestKey === "object") {
        const cached = hyperdriveRequestDbCache.get(requestKey);
        if (cached) return cached;
        const requestDb = drizzle(createHyperdriveClient(hyperdriveUrl));
        hyperdriveRequestDbCache.set(requestKey, requestDb);
        return requestDb;
      }
      return drizzle(createHyperdriveClient(hyperdriveUrl));
    }
  }

  return getOrCreateNodeDb();
}

// Eagerly initialize on Node.js runtimes (scheduler, scripts, local dev, unit tests) when
// DATABASE_URL is present or required, while deferring on Cloudflare Workers / OpenNext builds
// where Hyperdrive bindings are only available per request.
if (!isDeferredConnectionContext()) {
  getOrCreateNodeDb();
}

const proxyTarget = {} as PostgresJsDatabase;

export const db: PostgresJsDatabase = new Proxy(proxyTarget, {
  get(_target, property) {
    const activeDb = resolveActiveDb();
    const member: unknown = Reflect.get(activeDb, property, activeDb);
    return typeof member === "function" ? member.bind(activeDb) : member;
  },
});

export async function closeDatabaseConnection(): Promise<void> {
  if (nodeClient) {
    await nodeClient.end({ timeout: 5 });
    nodeClient = undefined;
    nodeDb = undefined;
  }
}

registerShutdownCleanup("db:connection", closeDatabaseConnection);
