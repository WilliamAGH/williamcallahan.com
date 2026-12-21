/**
 * Structured logging types for environment-aware and level-filtered logging.
 *
 * @module types/logging
 */

export type StructuredLogLevel = "debug" | "verbose" | "info" | "warn" | "error" | "silent";

export type EmittedLogLevel = Exclude<StructuredLogLevel, "silent">;

export interface SerializedLogError {
  name: string;
  message: string;
  stack?: string;
  code?: string | number;
  cause?: unknown;
}

export interface StructuredLogEntry {
  timestamp: string;
  level: EmittedLogLevel;
  message: string;
  category?: string;
  requestId?: string;
  operation?: string;
  userId?: string;
  metadata?: { [key: string]: unknown };
  data?: unknown;
  err?: SerializedLogError;
}

export interface LoggerBindings {
  category?: string;
  [key: string]: unknown;
}

export interface StructuredLogger {
  debug: (message: string, ...optionalParams: unknown[]) => void;
  info: (message: string, ...optionalParams: unknown[]) => void;
  verbose: (message: string, ...optionalParams: unknown[]) => void;
  warn: (message: string, ...optionalParams: unknown[]) => void;
  error: (message: string, ...optionalParams: unknown[]) => void;
  child: (bindings: LoggerBindings) => StructuredLogger;
  setSilent: (silent: boolean) => void;
}

export interface LogOptions {
  /** Force verbose output regardless of environment */
  forceVerbose?: boolean;
  /** Additional context data to include in production logs */
  context?: Record<string, unknown>;
  /** Category/prefix for the log message */
  category?: string;
}
