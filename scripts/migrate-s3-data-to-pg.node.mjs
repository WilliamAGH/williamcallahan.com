#!/usr/bin/env node
/**
 * Migrate S3 JSON data to PostgreSQL.
 *
 * IMPORTANT: This script MUST run under Node.js (not bun). Bun's TLS
 * implementation fails SSL negotiation with PostgreSQL. See CLAUDE.md [RT1].
 */
import { createHash } from "node:crypto";
import postgres from "postgres";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod/v4";

/** @typedef {z.infer<ReturnType<typeof z.json>>} ArtifactJson */
/** @typedef {{json: ArtifactJson, contentType: string, eTag: string | null, contentLength: number | null, updatedAt: number, checksum: string | null}} StoredArtifact */
/** @import { Sql } from "postgres" */
/** @typedef {Sql & ((query: TemplateStringsArray, ...params: (ArtifactJson | bigint | ReturnType<Sql["json"]>)[]) => PromiseLike<unknown>)} MigrationSql */

// Both callers pass a native JSON decode. Keep its keys, nesting and overflowed numbers intact.
/** @type {z.ZodType<ArtifactJson>} */
const artifactJsonSchema = z.custom(
  (payload) =>
    payload === null || ["string", "number", "boolean", "object"].includes(typeof payload),
);

/** @param {ArtifactJson | undefined} artifact */
function artifactFields(artifact) {
  if (artifact && typeof artifact === "object" && !Array.isArray(artifact)) return artifact;
  return undefined;
}

const P = "[s3→pg]",
  PROD = "production";
const ANALYSIS_DOMAINS = new Set(["bookmarks", "books", "projects"]);
/** @param {string} name */
const optEnv = (name) => process.env[name]?.trim() || undefined;
/** @param {string} name */
function readEnv(name) {
  const setting = optEnv(name);
  if (!setting) throw new Error(`${name} is required.`);
  return setting;
}
/** @param {string} flag */
const hasFlag = (flag) => process.argv.slice(2).includes(flag);
/** @param {string} flag */
function flagVal(flag) {
  const args = process.argv.slice(2);
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
const nowMs = () => BigInt(Date.now());
/** @param {string} x */
const md5 = (x) => createHash("md5").update(x).digest("hex");
/** @param {string} op */
function assertProdWrite(op) {
  const raw = (process.env.DEPLOYMENT_ENV || process.env.NODE_ENV || "").trim().toLowerCase();
  const env = raw === "prod" ? PROD : raw;
  if (env !== PROD) throw new Error(`[write-guard] Blocked "${op}": env="${env}".`);
}
/** @param {unknown} err */
function isNotFound(err) {
  if (err === null || (typeof err !== "object" && typeof err !== "function")) return false;
  const metadata = "$metadata" in err ? err.$metadata : undefined;
  const status =
    metadata && typeof metadata === "object" && "httpStatusCode" in metadata
      ? metadata.httpStatusCode
      : undefined;
  const code =
    ("name" in err ? err.name : undefined) ??
    ("code" in err ? err.code : undefined) ??
    ("Code" in err ? err.Code : undefined);
  return status === 404 || code === "NotFound" || code === "NoSuchKey" || code === "NoSuchBucket";
}
/** @param {{transformToString: () => Promise<string>} | AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string> | Uint8Array | string | undefined} body */
async function bodyToString(body) {
  if (!body) return "";
  if (
    typeof body !== "string" &&
    "transformToString" in body &&
    typeof body.transformToString === "function"
  ) {
    return body.transformToString();
  }
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf-8");
  const chunks = [];
  if (!(Symbol.asyncIterator in body) && !(Symbol.iterator in body)) {
    throw new TypeError("Expected an iterable S3 response body.");
  }
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}
/** @param {number} ms @param {string} message @returns {Promise<never>} */
function rejectAfter(ms, message) {
  return new Promise((_resolve, reject) => setTimeout(() => reject(new Error(message)), ms));
}

/** @param {string} cdn @param {string} key @returns {Promise<StoredArtifact | null>} */
async function fetchJson(cdn, key) {
  const res = await fetch(`${cdn}/${key}`, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${key}`);
  return {
    json: artifactJsonSchema.parse(await res.json()),
    contentType: "application/json",
    eTag: null,
    contentLength: null,
    updatedAt: Date.now(),
    checksum: null,
  };
}
/** @param {S3Client} s3 @param {string} bucket @param {string} key @returns {Promise<StoredArtifact | null>} */
async function getS3JsonOptional(s3, bucket, key) {
  try {
    const res = await Promise.race([
      s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
      rejectAfter(20_000, "S3GetTimeout"),
    ]);
    const text = await Promise.race([bodyToString(res.Body), rejectAfter(20_000, "S3BodyTimeout")]);
    return {
      json: artifactJsonSchema.parse(JSON.parse(text)),
      contentType: res.ContentType ?? "application/json",
      eTag: typeof res.ETag === "string" ? res.ETag.replaceAll('"', "") : null,
      contentLength: Buffer.byteLength(text, "utf-8"),
      updatedAt: res.LastModified ? res.LastModified.getTime() : Date.now(),
      checksum: md5(text),
    };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}
/** @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {string} key */
const readJsonOptional = (cdn, s3, bucket, key) =>
  s3 && bucket ? getS3JsonOptional(s3, bucket, key) : fetchJson(cdn, key);
/** @param {S3Client} s3 @param {string} bucket @param {string} prefix */
async function listS3Objects(s3, bucket, prefix) {
  const out = [];
  /** @type {string | undefined} */
  let token;
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const o of res.Contents ?? []) {
      if (!o.Key) continue;
      out.push({
        key: o.Key,
        size: o.Size ?? 0,
        eTag: typeof o.ETag === "string" ? o.ETag.replaceAll('"', "") : null,
        updatedAt: o.LastModified ? o.LastModified.getTime() : Date.now(),
      });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}
/** @param {MigrationSql} sql @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateContentGraph(sql, cdn, s3, bucket, dry) {
  /** @type {[string, string][]} */
  const items = [
    ["related-content", "json/content-graph/related-content.json"],
    ["books-related", "json/content-graph/books-related.json"],
    ["tag-graph", "json/content-graph/tag-graph.json"],
    ["metadata", "json/content-graph/metadata.json"],
  ];
  let n = 0;
  for (const [t, k] of items) {
    const loaded = await readJsonOptional(cdn, s3, bucket, k);
    if (!loaded) continue;
    const fields = artifactFields(loaded.json);
    const generatedAt = fields?.generatedAt ?? fields?.generated ?? new Date().toISOString();
    if (!dry) {
      await sql`INSERT INTO content_graph_artifacts (artifact_type, payload, generated_at, updated_at)
        VALUES (${t}, ${sql.json(loaded.json)}, ${generatedAt}, ${nowMs()})
        ON CONFLICT (artifact_type) DO UPDATE SET payload=EXCLUDED.payload, generated_at=EXCLUDED.generated_at, updated_at=EXCLUDED.updated_at`;
    }
    n++;
  }
  console.log(`${P} content-graph: ${n}`);
}
/** @param {MigrationSql} sql @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateImageManifests(sql, cdn, s3, bucket, dry) {
  /** @type {[string, string][]} */
  const items = [
    ["logos", "json/image-data/logos/manifest.json"],
    ["opengraph", "json/image-data/opengraph/manifest.json"],
    ["blog", "json/image-data/blog/manifest.json"],
    ["education", "json/image-data/education/manifest.json"],
    ["experience", "json/image-data/experience/manifest.json"],
    ["investments", "json/image-data/investments/manifest.json"],
    ["projects", "json/image-data/projects/manifest.json"],
  ];
  let n = 0;
  for (const [t, k] of items) {
    const loaded = await readJsonOptional(cdn, s3, bucket, k);
    if (!loaded) continue;
    if (!dry) {
      await sql`INSERT INTO image_manifests (manifest_type, payload, checksum, updated_at)
        VALUES (${t}, ${sql.json(loaded.json)}, ${loaded.checksum ?? md5(JSON.stringify(loaded.json))}, ${nowMs()})
        ON CONFLICT (manifest_type) DO UPDATE SET payload=EXCLUDED.payload, checksum=EXCLUDED.checksum, updated_at=EXCLUDED.updated_at`;
    }
    n++;
  }
  console.log(`${P} image-manifests: ${n}`);
}
/** @param {MigrationSql} sql @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateGitHub(sql, cdn, s3, bucket, dry) {
  /** @type {[string, string, string][]} */
  const singles = [
    ["activity", "global", "json/github-activity/activity_data.json"],
    ["summary", "global", "json/github-activity/github_stats_summary.json"],
    ["summary", "all-time", "json/github-activity/github_stats_summary_all_time.json"],
    ["aggregated-weekly", "global", "json/github-activity/aggregated_weekly_activity.json"],
  ];
  let n = 0;
  const ts = nowMs();
  for (const [dt, q, k] of singles) {
    const loaded = await readJsonOptional(cdn, s3, bucket, k);
    if (!loaded) continue;
    if (!dry) {
      await sql`INSERT INTO github_activity_store (data_type, qualifier, payload, updated_at)
        VALUES (${dt}, ${q}, ${sql.json(loaded.json)}, ${ts})
        ON CONFLICT (data_type, qualifier) DO UPDATE SET payload=EXCLUDED.payload, updated_at=EXCLUDED.updated_at`;
    }
    n++;
  }
  if (s3 && bucket) {
    const prefix = "json/github-activity/repo_raw_weekly_stats/";
    for (const o of await listS3Objects(s3, bucket, prefix)) {
      if (o.key.endsWith(".json")) {
        const q = o.key.replace(prefix, "").replace(/\.json$/, "");
        if (!q.includes("/")) continue;
        const loaded = await getS3JsonOptional(s3, bucket, o.key);
        if (!loaded) continue;
        if (!dry) {
          await sql`INSERT INTO github_activity_store (data_type, qualifier, payload, updated_at)
            VALUES ('repo-weekly-stats', ${q}, ${sql.json(loaded.json)}, ${ts})
            ON CONFLICT (data_type, qualifier) DO UPDATE SET payload=EXCLUDED.payload, updated_at=EXCLUDED.updated_at`;
        }
        n++;
        continue;
      }
      if (!o.key.endsWith(".csv")) continue;
      const q = o.key.replace(prefix, "").replace(/\.csv$/, "");
      if (!q.includes("/")) continue;
      const csv = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.key }));
      const checksum = md5(await bodyToString(csv.Body));
      if (!dry) {
        await sql`INSERT INTO github_activity_store (data_type, qualifier, payload, checksum, updated_at)
          VALUES ('csv-checksum', ${q}, ${sql.json({ checksum })}, ${checksum}, ${ts})
          ON CONFLICT (data_type, qualifier) DO UPDATE SET payload=EXCLUDED.payload, checksum=EXCLUDED.checksum, updated_at=EXCLUDED.updated_at`;
      }
      n++;
    }
  }
  console.log(`${P} github: ${n}`);
}
/** @param {MigrationSql} sql @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateBooks(sql, cdn, s3, bucket, dry) {
  const latest = await readJsonOptional(cdn, s3, bucket, "json/books/latest.json");
  if (!latest) {
    console.log(`${P} books: latest.json not found`);
    return;
  }
  const pointer = artifactFields(latest.json);
  const checksum = pointer?.checksum ?? pointer?.snapshotChecksum ?? pointer?.snapshot_checksum;
  if (!checksum) {
    console.log(`${P} books: no checksum`);
    return;
  }
  const snapshotKey =
    pointer?.key ?? pointer?.snapshotKey ?? pointer?.snapshot_key ?? `json/books/${checksum}.json`;
  if (typeof snapshotKey !== "string")
    throw new TypeError("Expected the books snapshot key to be a string.");
  const key = snapshotKey.replace(/^\/+/, "");
  const snapshot = await readJsonOptional(cdn, s3, bucket, key);
  if (!snapshot) {
    console.log(`${P} books: snapshot not found at ${key}`);
    return;
  }
  const fields = artifactFields(snapshot.json);
  const bookCount = Array.isArray(fields?.books) ? fields.books.length : (fields?.bookCount ?? 0);
  const generatedAt =
    fields?.generatedAt ??
    fields?.generated ??
    artifactFields(fields?.metadata)?.generatedAt ??
    new Date().toISOString();
  if (!dry) {
    const ts = nowMs();
    await sql`INSERT INTO books_snapshots (checksum, payload, book_count, generated_at, created_at)
      VALUES (${checksum}, ${sql.json(snapshot.json)}, ${bookCount}, ${generatedAt}, ${ts})
      ON CONFLICT (checksum) DO NOTHING`;
    await sql`INSERT INTO books_latest (id, snapshot_checksum, snapshot_key, updated_at)
      VALUES ('current', ${checksum}, ${key}, ${ts})
      ON CONFLICT (id) DO UPDATE SET snapshot_checksum=EXCLUDED.snapshot_checksum, snapshot_key=EXCLUDED.snapshot_key, updated_at=EXCLUDED.updated_at`;
  }
  console.log(`${P} books: ${bookCount} books`);
}
/** @param {string} x */
const restoreTimestamp = (x) => x.replace(/T(\d{2})-(\d{2})-(\d{2})(\.\d+)?Z$/, "T$1:$2:$3$4Z");
/** @param {MigrationSql} sql @param {string} cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateOpenGraph(sql, cdn, s3, bucket, dry) {
  if (!s3 || !bucket) {
    console.log(`${P} opengraph: skipped (no S3 credentials)`);
    return;
  }
  const ts = nowMs();
  let metadataCount = 0;
  let overridesCount = 0;
  const metadataObjects = await listS3Objects(s3, bucket, "json/opengraph/metadata/");
  for (const o of metadataObjects.filter((x) => x.key.endsWith(".json"))) {
    const urlHash = o.key.replace("json/opengraph/metadata/", "").replace(/\.json$/, "");
    const loaded = await readJsonOptional(cdn, s3, bucket, o.key);
    if (!loaded || !urlHash) continue;
    const fields = artifactFields(loaded.json);
    const url = fields?.url || fields?.finalUrl || "https://unknown.invalid";
    if (!dry) {
      await sql`INSERT INTO opengraph_metadata (url_hash, url, payload, updated_at)
        VALUES (${urlHash}, ${url}, ${sql.json(loaded.json)}, ${ts})
        ON CONFLICT (url_hash) DO UPDATE SET payload=EXCLUDED.payload, updated_at=EXCLUDED.updated_at`;
    }
    metadataCount++;
  }
  const overrideObjects = await listS3Objects(s3, bucket, "json/opengraph/overrides/");
  for (const o of overrideObjects.filter((x) => x.key.endsWith(".json"))) {
    const urlHash = o.key.replace("json/opengraph/overrides/", "").replace(/\.json$/, "");
    const loaded = await readJsonOptional(cdn, s3, bucket, o.key);
    if (!loaded || !urlHash) continue;
    const fields = artifactFields(loaded.json);
    const url = fields?.url || fields?.finalUrl || "https://unknown.invalid";
    if (!dry) {
      await sql`INSERT INTO opengraph_overrides (url_hash, url, payload, updated_at)
        VALUES (${urlHash}, ${url}, ${sql.json(loaded.json)}, ${ts})
        ON CONFLICT (url_hash) DO UPDATE SET payload=EXCLUDED.payload, updated_at=EXCLUDED.updated_at`;
    }
    overridesCount++;
  }
  console.log(`${P} opengraph: metadata=${metadataCount}, overrides=${overridesCount}`);
}
/** @param {MigrationSql} sql @param {string} _cdn @param {S3Client | null} s3 @param {string | undefined} bucket @param {boolean} dry @returns {Promise<void>} */
async function migrateAiAnalysis(sql, _cdn, s3, bucket, dry) {
  if (!s3 || !bucket) {
    console.log(`${P} ai-analysis: skipped (no S3 credentials)`);
    return;
  }
  const latestRe = /^json\/ai-analysis\/([^/]+)\/([^/]+)\/latest\.json$/;
  const versionRe = /^json\/ai-analysis\/([^/]+)\/([^/]+)\/versions\/([^/]+)\.json$/;
  let latest = 0;
  let versions = 0;
  let skipped = 0;
  const aiObjects = await listS3Objects(s3, bucket, "json/ai-analysis/");
  for (const o of aiObjects.filter((x) => x.key.endsWith(".json"))) {
    const latestMatch = o.key.match(latestRe);
    const versionMatch = o.key.match(versionRe);
    const match = latestMatch ?? versionMatch;
    if (!match) {
      skipped++;
      continue;
    }
    const [, domain, entityId] = match;
    if (!domain || !entityId || !ANALYSIS_DOMAINS.has(domain)) {
      skipped++;
      continue;
    }
    const loaded = await getS3JsonOptional(s3, bucket, o.key);
    if (!loaded || typeof loaded.json !== "object" || loaded.json === null) {
      skipped++;
      continue;
    }
    const metadata = artifactFields(artifactFields(loaded.json)?.metadata);
    const generatedAt =
      typeof metadata?.generatedAt === "string"
        ? metadata.generatedAt
        : versionMatch?.[3]
          ? restoreTimestamp(versionMatch[3])
          : new Date().toISOString();
    const modelVersion = typeof metadata?.modelVersion === "string" ? metadata.modelVersion : "v1";
    const contentHash = typeof metadata?.contentHash === "string" ? metadata.contentHash : null;
    if (latestMatch) {
      if (!dry) {
        await sql`INSERT INTO ai_analysis_latest (domain, entity_id, payload, generated_at, model_version, content_hash, updated_at)
          VALUES (${domain}, ${entityId}, ${sql.json(loaded.json)}, ${generatedAt}, ${modelVersion}, ${contentHash}, ${nowMs()})
          ON CONFLICT (domain, entity_id) DO UPDATE SET payload=EXCLUDED.payload, generated_at=EXCLUDED.generated_at, model_version=EXCLUDED.model_version, content_hash=EXCLUDED.content_hash, updated_at=EXCLUDED.updated_at`;
      }
      latest++;
      continue;
    }
    if (!dry) {
      const createdAt = Number.isFinite(Date.parse(generatedAt))
        ? Date.parse(generatedAt)
        : Date.now();
      await sql`INSERT INTO ai_analysis_versions (domain, entity_id, generated_at, payload, model_version, content_hash, created_at)
        VALUES (${domain}, ${entityId}, ${generatedAt}, ${sql.json(loaded.json)}, ${modelVersion}, ${contentHash}, ${createdAt})
        ON CONFLICT (domain, entity_id, generated_at) DO NOTHING`;
    }
    versions++;
  }
  console.log(`${P} ai-analysis: latest=${latest}, versions=${versions}, skipped=${skipped}`);
}
async function run() {
  const dry = hasFlag("--dry-run");
  const domain = flagVal("--domain");
  if (!dry) assertProdWrite("s3-to-pg-migration");
  const cdn = readEnv("NEXT_PUBLIC_S3_CDN_URL").replace(/\/+$/, "");
  // Bind handles bigint and archived JSON metadata values omitted from the SQL tag declaration.
  const client = postgres(readEnv("DATABASE_URL"), {
    ssl: "require",
    max: 10,
    connect_timeout: 15,
  });
  if (typeof client !== "function") throw new TypeError("Expected a callable PostgreSQL client.");
  const sql = /** @type {MigrationSql} */ (client);
  const bucket = optEnv("S3_BUCKET");
  const ep = optEnv("S3_SERVER_URL");
  const ak = optEnv("S3_ACCESS_KEY_ID");
  const sk = optEnv("S3_SECRET_ACCESS_KEY");
  const s3 =
    ep && ak && sk && bucket
      ? new S3Client({
          endpoint: ep,
          region: optEnv("S3_REGION") || "us-east-1",
          credentials: { accessKeyId: ak, secretAccessKey: sk },
          forcePathStyle: false,
        })
      : null;
  console.log(`${P} Starting (dry=${dry}, domain=${domain ?? "all"}, s3=${!!s3})`);
  /** @param {string} d */
  const ok = (d) => !domain || domain === d;
  try {
    if (ok("content-graph")) await migrateContentGraph(sql, cdn, s3, bucket, dry);
    if (ok("image-manifests")) await migrateImageManifests(sql, cdn, s3, bucket, dry);
    if (ok("github")) await migrateGitHub(sql, cdn, s3, bucket, dry);
    if (ok("books")) await migrateBooks(sql, cdn, s3, bucket, dry);
    if (ok("opengraph")) await migrateOpenGraph(sql, cdn, s3, bucket, dry);
    if (ok("ai-analysis")) await migrateAiAnalysis(sql, cdn, s3, bucket, dry);
    /** @type {{ t: string, c: number }[]} */
    const rows = await sql`
      SELECT 'ai_analysis_latest' as t, count(*)::int as c FROM ai_analysis_latest UNION ALL
      SELECT 'ai_analysis_versions', count(*)::int FROM ai_analysis_versions UNION ALL
      SELECT 'books_latest', count(*)::int FROM books_latest UNION ALL
      SELECT 'books_snapshots', count(*)::int FROM books_snapshots UNION ALL
      SELECT 'content_graph_artifacts', count(*)::int FROM content_graph_artifacts UNION ALL
      SELECT 'github_activity_store', count(*)::int FROM github_activity_store UNION ALL
      SELECT 'image_manifests', count(*)::int FROM image_manifests UNION ALL
      SELECT 'opengraph_metadata', count(*)::int FROM opengraph_metadata UNION ALL
      SELECT 'opengraph_overrides', count(*)::int FROM opengraph_overrides UNION ALL
      SELECT 'search_index_artifacts', count(*)::int FROM search_index_artifacts ORDER BY t`;
    console.log(`\n${P} Final row counts:`);
    for (const r of rows) console.log(`  ${r.t}: ${r.c}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
await run();
