/**
 * PostgreSQL Advisory Lock for Scheduler Jobs
 *
 * Coordinates concurrent scheduler replicas (for example during rolling updates or
 * multi-placement failover) using session-level `pg_try_advisory_lock(classId, jobId)`
 * on a dedicated single connection (`max: 1`).
 *
 * @module scheduler/advisory-lock
 */

import type { Sql } from "postgres";
import logger from "@/lib/utils/logger";

export const SCHEDULER_ADVISORY_LOCK_CLASS_ID = 0x5743_5343;
const ADVISORY_LOCK_CONNECT_TIMEOUT_SECONDS = 3;
const ADVISORY_LOCK_END_TIMEOUT_SECONDS = 5;

export interface AdvisoryLockResult<T> {
  ran: boolean;
  locked: boolean;
  value?: T;
}

export interface AdvisoryLockOptions {
  databaseUrl?: string;
  createClient?: (databaseUrl: string) => Sql;
}

interface AdvisoryLockRow {
  acquired?: boolean;
}

/**
 * Deterministic signed 32-bit FNV-1a hash used as the second key for `pg_try_advisory_lock`.
 */
export function computeSchedulerJobLockId(jobName: string): number {
  let hash = 0x811c_9dc5;
  for (let i = 0; i < jobName.length; i += 1) {
    hash ^= jobName.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193);
  }
  return hash | 0;
}

async function defaultCreateClient(databaseUrl: string): Promise<Sql> {
  const { default: postgres } = await import("postgres");
  return postgres(databaseUrl, {
    max: 1,
    connect_timeout: ADVISORY_LOCK_CONNECT_TIMEOUT_SECONDS,
    ssl: "require",
  });
}

/**
 * Run `task` only if this process acquires the PostgreSQL advisory lock for `jobName`.
 * When `DATABASE_URL` is unset (for example local/dev runs without Postgres), runs directly.
 */
export async function withSchedulerAdvisoryLock<T>(
  jobName: string,
  task: () => Promise<T>,
  options: AdvisoryLockOptions = {},
): Promise<AdvisoryLockResult<T>> {
  const databaseUrl = (options.databaseUrl ?? process.env.DATABASE_URL)?.trim();
  if (!databaseUrl) {
    console.warn(`[Scheduler] [${jobName}] DATABASE_URL missing; running without advisory lock`);
    const value = await task();
    return { ran: true, locked: false, value };
  }

  const jobId = computeSchedulerJobLockId(jobName);
  let sqlClient: Sql | undefined;
  let acquired = false;

  try {
    sqlClient = options.createClient
      ? options.createClient(databaseUrl)
      : await defaultCreateClient(databaseUrl);

    const rows = await sqlClient<AdvisoryLockRow[]>`
      SELECT pg_try_advisory_lock(${SCHEDULER_ADVISORY_LOCK_CLASS_ID}, ${jobId}) AS acquired
    `;
    acquired = rows[0]?.acquired === true;
    if (!acquired) {
      console.warn(
        `[Scheduler] [${jobName}] Advisory lock (${SCHEDULER_ADVISORY_LOCK_CLASS_ID}, ${jobId}) held by another instance; skipping`,
      );
      await closeAdvisoryLockClient(jobName, sqlClient);
      return { ran: false, locked: false };
    }
  } catch (error: unknown) {
    console.warn(
      `[Scheduler] [${jobName}] Failed to acquire advisory lock; running without lock:`,
      error instanceof Error ? error.message : String(error),
    );
    if (sqlClient) {
      await closeAdvisoryLockClient(jobName, sqlClient);
    }
    const value = await task();
    return { ran: true, locked: false, value };
  }

  try {
    const value = await task();
    return { ran: true, locked: true, value };
  } finally {
    if (acquired) {
      try {
        await sqlClient`SELECT pg_advisory_unlock(${SCHEDULER_ADVISORY_LOCK_CLASS_ID}, ${jobId})`;
      } catch (unlockError: unknown) {
        logger.error(
          `[Scheduler] [${jobName}] Failed to release advisory lock:`,
          unlockError instanceof Error ? unlockError.message : String(unlockError),
        );
      }
    }
    await closeAdvisoryLockClient(jobName, sqlClient);
  }
}

async function closeAdvisoryLockClient(jobName: string, sqlClient: Sql): Promise<void> {
  try {
    await sqlClient.end({ timeout: ADVISORY_LOCK_END_TIMEOUT_SECONDS });
  } catch (closeError: unknown) {
    console.warn(
      `[Scheduler] [${jobName}] Failed to close advisory lock DB connection:`,
      closeError instanceof Error ? closeError.message : String(closeError),
    );
  }
}
