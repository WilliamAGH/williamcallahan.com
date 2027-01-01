import type { Sql } from "postgres";

export interface AdvisoryLockResult<T> {
  ran: boolean;
  locked: boolean;
  value?: T;
}

export interface AdvisoryLockOptions {
  databaseUrl?: string;
  createClient?: (databaseUrl: string) => AdvisoryLockClient;
}

interface AdvisoryLockRow {
  acquired?: boolean;
  pg_advisory_unlock?: boolean;
}

export interface AdvisoryLockClient extends Pick<Sql, "end"> {
  (
    query: TemplateStringsArray,
    classId: number,
    jobId: number,
  ): PromiseLike<readonly AdvisoryLockRow[]>;
}

export interface TestResult {
  name: string;
  endpoint: string;
  passed: boolean;
  responseTime: number;
  statusCode?: number;
  error?: string;
}

interface SmokeTestEndpointBaseOptions {
  expectedStatus?: number;
  requiresAuth?: boolean;
  headers?: HeadersInit;
  method?: string;
  body?: unknown;
}

export type SmokeTestEndpointOptions = SmokeTestEndpointBaseOptions &
  (
    | { validateJson: (data: unknown) => boolean; validateResponse?: never }
    | { validateJson?: never; validateResponse: (response: Response) => Promise<boolean> }
    | { validateJson?: never; validateResponse?: never }
  );
