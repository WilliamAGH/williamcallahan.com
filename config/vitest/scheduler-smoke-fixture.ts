import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod/v4";
import { IMAGE_S3_PATHS } from "../../src/lib/constants";
import { s3EndpointSchema } from "../../src/types/schemas/s3-config";
import { smokeBookmarks } from "./scheduler-smoke-samples";

const postgresImage = "docker.io/pgvector/pgvector:0.8.2-pg17-bookworm";
const garageImage = "docker.io/dxflrs/garage:v2.6.0";
const database = "scheduler_smoke";
const dockerSocket = "unix:///var/run/docker.sock";
const containerIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
const loopbackPortSchema = z.string().regex(/^127\.0\.0\.1:\d+$/);
const fixtureBookmarkRows = z.array(
  z.object({ id: z.string(), url: z.string(), og_title: z.string().nullable() }),
);
const fixtureTagLinks = z.array(z.object({ bookmark_id: z.string(), tag_slug: z.string() }));
const fixtureTagIndex = z.array(z.object({ tag_slug: z.string(), count: z.number() }));
const listedObjects = z.array(z.object({ Key: z.string() }));
// Only a whole-seconds label written by this fixture can mark a container as expired.
const expirySchema = z.string().regex(/^\d+$/).transform(Number);

const garageConfig = `replication_factor = 1
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
[s3_api]
api_bind_addr = "0.0.0.0:3900"
s3_region = "garage"
`;

/** Vitest timeout for one NORMAL case; the fixture's whole run, cleanup included, stays below it. */
export const schedulerSmokeTimeoutMs = 210_000;
// Setup and the updater share this budget, leaving time for the two bounded cleanup calls.
const setupBudgetMs = 180_000;
export const schedulerSmokeBudgetExceeded = `Disposable scheduler smoke exceeded its ${setupBudgetMs / 1000}-second budget.`;
const cleanupCallMs = 10_000;
// A run that was interrupted cannot clean up after itself; the next fixture removes its
// containers once this label's time has passed, which no live run can still be using.
const expiryLabel = "williamcallahan.scheduler-smoke.expires-at";
const runLabelKey = "williamcallahan.scheduler-smoke.run";

async function awaitReady(
  component: string,
  isReady: () => boolean | Promise<boolean>,
  remainingMs: () => number,
): Promise<void> {
  const deadline = Date.now() + Math.min(25_000, remainingMs());
  while (Date.now() < deadline) {
    if (await isReady()) return;
    await delay(250);
  }
  throw new Error(`Disposable scheduler smoke ${component} was not ready within 25 seconds.`);
}

export async function withSchedulerSmokeFixture<Proof>(
  checkout: string,
  exerciseUpdater: (fixture: {
    env: Partial<NodeJS.ProcessEnv>;
    redact: (text: string) => string;
    remainingMs: () => number;
    listLogos: () => Promise<string[]>;
    readLogo: (key: string) => Promise<Buffer>;
    readBookmarks: () => {
      bookmarks: z.infer<typeof fixtureBookmarkRows>;
      tagLinks: z.infer<typeof fixtureTagLinks>;
      tagIndex: z.infer<typeof fixtureTagIndex>;
    };
  }) => Promise<Proof>,
): Promise<Proof> {
  const runId = `scheduler-smoke-${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + setupBudgetMs;
  const remainingMs = () => deadline - Date.now();
  const scratch = mkdtempSync(join(tmpdir(), `${runId}-`));
  const password = randomBytes(24).toString("hex");
  const accessKeyId = `GK${randomBytes(16).toString("hex")}`;
  const secretAccessKey = randomBytes(32).toString("hex");
  const rpcSecret = randomBytes(32).toString("hex");
  const bookmarkToken = randomBytes(24).toString("hex");
  const redact = (text: string) =>
    [password, accessKeyId, secretAccessKey, rpcSecret, bookmarkToken].reduce(
      (scrubbed, secret) => scrubbed.replaceAll(secret, "[redacted]"),
      text,
    );

  // Neither the inherited Docker context/config nor the parent app environment may select a target.
  const localEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: "test" };
  const invoke = (
    executable: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    input?: string,
    timeout = Math.min(10_000, remainingMs()),
  ) => {
    if (timeout <= 0) {
      throw new Error(schedulerSmokeBudgetExceeded);
    }
    return spawnSync(executable, args, {
      cwd: checkout,
      env,
      input,
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
    });
  };
  const docker = (
    args: string[],
    env: Partial<NodeJS.ProcessEnv> = {},
    input?: string,
    timeout?: number,
  ) =>
    invoke(
      "docker",
      ["--host", dockerSocket, "--config", scratch, ...args],
      { ...localEnv, ...env },
      input,
      timeout,
    );
  const checked = (stage: string, result: ReturnType<typeof docker>): string => {
    if (result.error || result.status !== 0 || result.stderr.trim()) {
      throw new Error(
        `Disposable scheduler smoke ${stage} failed.\n${redact(result.stderr || result.error?.message || result.stdout?.slice(0, 1_000) || "No producer output.")}`,
      );
    }
    return result.stdout.trim();
  };
  // Cleanup selects these labels, not the printed ID, so a create whose ID was lost is still removed.
  const expiresAt = Math.ceil((Date.now() + schedulerSmokeTimeoutMs + 60_000) / 1000);
  const create = (args: string[], env: Partial<NodeJS.ProcessEnv>) =>
    containerIdSchema.parse(
      checked(
        "container creation",
        docker(
          [
            "create",
            "--label",
            `${runLabelKey}=${runId}`,
            "--label",
            `${expiryLabel}=${expiresAt}`,
            ...args,
          ],
          env,
        ),
      ),
    );
  // Cleanup is judged by exit status. A CLI notice on stderr is reported, never fatal.
  const cleanupCall = (stage: string, args: string[]) => {
    const result = docker(args, {}, undefined, cleanupCallMs);
    const detail = (result.stderr ?? "").trim() || result.error?.message;
    const notice = detail ? ` (${redact(detail)})` : "";
    if (result.error || result.status !== 0) {
      throw new Error(`Disposable scheduler smoke ${stage} failed${notice}.`);
    }
    return result.stdout ?? "";
  };
  const removeLabeled = (
    stage: string,
    filter: string,
    select: (expiry: number | undefined) => boolean,
  ) => {
    const listed = cleanupCall(`${stage} listing`, [
      "ps",
      "--all",
      "--no-trunc",
      "--filter",
      `label=${filter}`,
      "--format",
      `{{.ID}} {{.Label "${expiryLabel}"}}`,
    ]);
    const containers = listed
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "))
      .filter(([, expiry]) => select(expirySchema.safeParse(expiry).data))
      .map(([id]) => containerIdSchema.parse(id));
    if (containers.length > 0) {
      cleanupCall(`${stage} removal`, ["rm", "--force", "--volumes", ...containers]);
    }
  };
  const removeContainers = (): string | undefined => {
    try {
      removeLabeled(`container cleanup (${runId})`, `${runLabelKey}=${runId}`, () => true);
      return undefined;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : `Disposable scheduler smoke cleanup failed (${runId}).`;
    }
  };
  const publishedPort = (container: string, port: number) =>
    loopbackPortSchema.parse(checked("port mapping", docker(["port", container, `${port}/tcp`])));

  let s3: S3Client | undefined;
  let outcome: { proof: Proof } | { failure: string } | undefined;
  try {
    removeLabeled(
      "expired fixture cleanup",
      expiryLabel,
      (expiry) => expiry !== undefined && expiry * 1000 < Date.now(),
    );
    const pgKey = join(scratch, "smoke.key");
    const pgCertificate = join(scratch, "smoke.crt");
    const certificate = invoke(
      "openssl",
      [
        "req",
        "-batch",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-noenc",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        pgKey,
        "-out",
        pgCertificate,
      ],
      localEnv,
    );
    checked("PostgreSQL TLS fixture", {
      ...certificate,
      stderr:
        certificate.stderr
          ?.split("\n")
          .filter((line) => !/^[.+*-]+$/.test(line))
          .join("\n") ?? "",
    });
    const pg = create(
      [
        "--pull=never",
        "--name",
        `${runId}-db`,
        "--publish",
        "127.0.0.1::5432",
        "--tmpfs",
        "/var/lib/postgresql/data",
        "--env",
        "POSTGRES_DB",
        "--env",
        "POSTGRES_PASSWORD",
        postgresImage,
        "bash",
        "-ec",
        `chmod 600 /tmp/smoke.key
       chown postgres:postgres /tmp/smoke.key /tmp/smoke.crt
       exec docker-entrypoint.sh postgres -c ssl=on -c ssl_key_file=/tmp/smoke.key -c ssl_cert_file=/tmp/smoke.crt`,
      ],
      { POSTGRES_DB: database, POSTGRES_PASSWORD: password },
    );
    checked("PostgreSQL TLS key staging", docker(["cp", pgKey, `${pg}:/tmp/smoke.key`]));
    checked(
      "PostgreSQL TLS certificate staging",
      docker(["cp", pgCertificate, `${pg}:/tmp/smoke.crt`]),
    );
    const bucket = runId;
    const garage = create(
      [
        "--pull=never",
        "--name",
        `${runId}-s3`,
        "--publish",
        "127.0.0.1::3900",
        "--tmpfs",
        "/var/lib/garage",
        "--env",
        "GARAGE_RPC_SECRET",
        "--env",
        "GARAGE_DEFAULT_ACCESS_KEY",
        "--env",
        "GARAGE_DEFAULT_SECRET_KEY",
        "--env",
        "GARAGE_DEFAULT_BUCKET",
        garageImage,
        "/garage",
        "-c",
        "/smoke.toml",
        "server",
        "--single-node",
        "--default-bucket",
      ],
      {
        GARAGE_RPC_SECRET: rpcSecret,
        GARAGE_DEFAULT_ACCESS_KEY: accessKeyId,
        GARAGE_DEFAULT_SECRET_KEY: secretAccessKey,
        GARAGE_DEFAULT_BUCKET: bucket,
      },
    );
    const garageConfigPath = join(scratch, "smoke.toml");
    writeFileSync(garageConfigPath, garageConfig);
    checked("Garage configuration", docker(["cp", garageConfigPath, `${garage}:/smoke.toml`]));
    checked("container start", docker(["start", pg, garage]));

    const pgAddress = publishedPort(pg, 5432);
    const endpoint = s3EndpointSchema.nonoptional().parse(`http://${publishedPort(garage, 3900)}`);
    const databaseUrl = `postgresql://postgres:${password}@${pgAddress}/${database}`;
    const sql = (statement: string) =>
      checked(
        "PostgreSQL fixture SQL",
        docker(
          [
            "exec",
            "-i",
            "--env",
            "PGPASSWORD",
            "--env",
            "PGSSLMODE",
            pg,
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            "127.0.0.1",
            "-U",
            "postgres",
            "-d",
            database,
          ],
          { PGPASSWORD: password, PGSSLMODE: "require" },
          statement,
        ),
      );

    const region = "garage";
    const store = new S3Client({
      endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 1,
    });
    s3 = store;
    const listLogos = async () => {
      const response = await store.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: `${IMAGE_S3_PATHS.LOGOS_DIR}/`,
          MaxKeys: 100,
        }),
        { abortSignal: AbortSignal.timeout(2_000) },
      );
      if (response.IsTruncated) throw new Error("Scheduler smoke wrote more than 100 logos.");
      return listedObjects
        .parse(response.Contents ?? [])
        .map(({ Key }) => Key)
        .toSorted();
    };

    // The PG image's initialization server never listens on TCP; this waits for the final server.
    await awaitReady(
      "PostgreSQL",
      () =>
        docker(["exec", pg, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", database])
          .status === 0,
      remainingMs,
    );
    await awaitReady(
      "Garage bucket",
      async () => {
        try {
          await listLogos();
          return true;
        } catch (error) {
          if (
            error instanceof Error &&
            ["AbortError", "TimeoutError", "NoSuchBucket"].includes(error.name)
          ) {
            return false;
          }
          // Docker's loopback proxy can accept and then reset a connection before Garage listens.
          if (
            error instanceof Error &&
            "code" in error &&
            ["ECONNREFUSED", "ECONNRESET"].includes(String(error.code))
          )
            return false;
          throw error;
        }
      },
      remainingMs,
    );

    // Export the canonical current schema from empty instead of cloning production rows
    // or inferring migration order from filenames.
    const drizzleKit = "node_modules/drizzle-kit";
    const kitDependencies = dirname(realpathSync(join(checkout, drizzleKit)));
    const schema = checked(
      "Drizzle schema export",
      invoke(
        process.execPath,
        [
          // pnpm's shared store keeps Kit's dependencies away from the checkout's ORM.
          "--preserve-symlinks-main",
          "--import",
          "tsx",
          `${drizzleKit}/bin.cjs`,
          "export",
          "--config=config/drizzle.config.ts",
        ],
        {
          ...localEnv,
          NODE_PATH: kitDependencies,
          DATABASE_URL: "postgresql://127.0.0.1:1/scheduler_schema_export",
          DOTENV_CONFIG_PATH: "/dev/null",
        },
      ),
    );
    if (!schema.includes('CREATE TABLE "bookmarks"')) {
      throw new Error("Drizzle did not export the bookmarks schema for the disposable database.");
    }
    sql(`CREATE EXTENSION vector;\nCREATE EXTENSION pg_trgm;\n${schema}`);

    const listId = "scheduler-smoke";
    const source = createServer((request, response) => {
      if (
        request.method !== "GET" ||
        request.url !== `/api/v1/lists/${listId}/bookmarks?includeContent=true`
      ) {
        response.writeHead(404).end();
      } else if (request.headers.authorization !== `Bearer ${bookmarkToken}`) {
        response.writeHead(401).end();
      } else {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(smokeBookmarks));
      }
    });
    try {
      source.listen(0, "127.0.0.1");
      await once(source, "listening");
      const address = source.address();
      if (!address || typeof address === "string") throw new Error("No bookmark fixture TCP port.");
      outcome = {
        proof: await exerciseUpdater({
          env: {
            DATABASE_URL: databaseUrl,
            DEPLOYMENT_ENV: "production",
            S3_SERVER_URL: endpoint,
            S3_BUCKET: bucket,
            S3_REGION: region,
            S3_ACCESS_KEY_ID: accessKeyId,
            S3_SECRET_ACCESS_KEY: secretAccessKey,
            NEXT_PUBLIC_S3_CDN_URL: `${endpoint}/${bucket}`,
            BOOKMARKS_API_URL: `http://127.0.0.1:${address.port}/api/v1`,
            BOOKMARKS_LIST_ID: listId,
            BOOKMARK_BEARER_TOKEN: bookmarkToken,
          },
          redact,
          remainingMs,
          listLogos,
          async readLogo(key) {
            const response = await store.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
              abortSignal: AbortSignal.timeout(2_000),
            });
            if (!response.Body) throw new Error("The scheduler logo has no object body.");
            return Buffer.from(await response.Body.transformToByteArray());
          },
          readBookmarks() {
            const [rows, links, indexes] = sql(`
          SELECT coalesce(json_agg(row_to_json(rows) ORDER BY id), '[]')
          FROM (SELECT id, url, og_title FROM bookmarks) AS rows;
          SELECT coalesce(json_agg(row_to_json(links) ORDER BY bookmark_id, tag_slug), '[]')
          FROM (SELECT bookmark_id, tag_slug FROM bookmark_tag_links) AS links;
          SELECT coalesce(json_agg(row_to_json(indexes) ORDER BY tag_slug), '[]')
          FROM (SELECT tag_slug, count FROM bookmark_tag_index_state) AS indexes;
        `).split("\n");
            if (!rows || !links || !indexes)
              throw new Error("PostgreSQL omitted scheduler bookmark readback.");
            return {
              bookmarks: fixtureBookmarkRows.parse(JSON.parse(rows)),
              tagLinks: fixtureTagLinks.parse(JSON.parse(links)),
              tagIndex: fixtureTagIndex.parse(JSON.parse(indexes)),
            };
          },
        }),
      };
    } finally {
      if (source.listening)
        await new Promise<void>((resolve, reject) =>
          source.close((error) => (error ? reject(error) : resolve())),
        );
    }
  } catch (error) {
    outcome = {
      failure: redact(
        error instanceof Error ? error.message : "Disposable scheduler smoke failed.",
      ),
    };
  }
  s3?.destroy();
  const cleanupFailure = removeContainers();
  rmSync(scratch, { recursive: true, force: true });
  if (outcome && "proof" in outcome && !cleanupFailure) return outcome.proof;
  // Only sanitized messages cross the fixture boundary; cleanup never hides the setup failure.
  const failures = [outcome && "failure" in outcome ? outcome.failure : undefined, cleanupFailure];
  throw new Error(
    redact(failures.filter(Boolean).join("\n")) || "Disposable scheduler smoke failed.",
  );
}
