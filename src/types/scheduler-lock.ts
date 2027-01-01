import type { Sql } from "postgres";

export interface AdvisoryLockResult<T> {
  ran: boolean;
  locked: boolean;
  value?: T;
}

export interface AdvisoryLockOptions {
  databaseUrl?: string;
  createClient?: (databaseUrl: string) => Sql;
}

export interface AdvisoryLockRow {
  acquired?: boolean;
}
