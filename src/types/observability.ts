/**
 * Types for W3C trace context propagation and the opt-in OTLP/HTTP JSON exporter.
 *
 * @module types/observability
 */

export type OtlpAttributeValue = string | number | boolean;

export type SpanKindValue = "internal" | "server";

export type SpanStatusValue = "unset" | "ok" | "error";

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
}

export interface CompletedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKindValue;
  startTimeMs: number;
  endTimeMs: number;
  status: SpanStatusValue;
  attributes: { [key: string]: OtlpAttributeValue };
}

export type SpanSink = (span: CompletedSpan) => void;

export interface SpanSinkStore {
  [key: symbol]: SpanSink | undefined;
}

export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAnyValue;
}

export interface OtlpExporterHandle {
  enabled: boolean;
  flush: () => Promise<void>;
  shutdown: () => Promise<void>;
}

export interface ExporterStore {
  [key: symbol]: OtlpExporterHandle | undefined;
}
