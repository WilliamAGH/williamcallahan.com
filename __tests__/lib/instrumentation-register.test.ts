/**
 * @fileoverview Tests for instrumentation register hook
 * @vitest-environment node
 */
import type * as Sentry from "@sentry/nextjs";
import type { register as registerNode } from "@/instrumentation-node";
import type { register as registerEdge } from "@/instrumentation-edge";
import type { loadImageManifests } from "@/lib/image-handling/image-manifest-loader";
import type { installOtlpExporter as installOtlpExporterFn } from "@/lib/observability/otlp-exporter.server";

describe("instrumentation register", () => {
  const ORIGINAL_ENV = { ...process.env };

  const mockRuntimeModules = (): void => {
    vi.doMock("../../src/instrumentation-node", () => ({
      register: vi.fn<typeof registerNode>(),
    }));

    vi.doMock("../../src/instrumentation-edge", () => ({
      register: vi.fn<typeof registerEdge>(),
    }));
  };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
  });

  it("invokes node instrumentation register in node runtime", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_RUNTIME = "nodejs";
    mockRuntimeModules();

    const { register } = await import("@/instrumentation");
    await register();

    const nodeModule = await import("../../src/instrumentation-node");
    expect(nodeModule.register).toHaveBeenCalledTimes(1);
  });

  it("invokes edge instrumentation register in edge runtime", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.NEXT_RUNTIME = "edge";
    mockRuntimeModules();

    const { register } = await import("@/instrumentation");
    await register();

    const edgeModule = await import("../../src/instrumentation-edge");
    expect(edgeModule.register).toHaveBeenCalledTimes(1);
  });

  it("skips instrumentation in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    process.env.NEXT_RUNTIME = "nodejs";
    mockRuntimeModules();

    const { register } = await import("@/instrumentation");
    await register();

    const nodeModule = await import("../../src/instrumentation-node");
    expect(nodeModule.register).not.toHaveBeenCalled();
  });

  it("forwards redacted request error context to Sentry synchronously", async () => {
    const captureRequestError = vi.fn<typeof Sentry.captureRequestError>();
    vi.doMock("@sentry/nextjs", () => ({ captureRequestError }));
    mockRuntimeModules();

    const { onRequestError } = await import("@/instrumentation");
    const error = new Error("render failed");
    const request = {
      path: "/books/node",
      method: "GET",
      headers: {
        host: "williamcallahan.com",
        Authorization: "Bearer secret",
        cookie: "session=secret",
        "X-API-Key": "secret-key",
        "x-refresh-secret": "refresh-secret",
      },
    } as const;
    const context = {
      routerKind: "App Router",
      routePath: "/books/[book-slug]",
      routeType: "render",
      revalidateReason: undefined,
    } as const;

    void onRequestError(error, request, context);

    expect(captureRequestError).toHaveBeenCalledWith(
      error,
      {
        ...request,
        headers: {
          host: "williamcallahan.com",
          Authorization: "[REDACTED]",
          cookie: "[REDACTED]",
          "X-API-Key": "[REDACTED]",
          "x-refresh-secret": "[REDACTED]",
        },
      },
      context,
    );
  });

  it("skips Sentry only for ResponseAborted while keeping upstream AbortError and ECONNRESET", async () => {
    const captureRequestError = vi.fn<typeof Sentry.captureRequestError>();
    vi.doMock("@sentry/nextjs", () => ({ captureRequestError }));
    mockRuntimeModules();

    const { onRequestError } = await import("@/instrumentation");
    const request = {
      path: "/api/assets/abc",
      method: "GET",
      headers: { host: "williamcallahan.com" },
    } as const;
    const context = {
      routerKind: "App Router",
      routePath: "/api/assets/[assetId]",
      routeType: "route",
      revalidateReason: undefined,
    } as const;

    const responseAborted = new DOMException("Response aborted", "ResponseAborted");
    const wrappedResponseAborted = new Error("downstream failed", { cause: responseAborted });
    const upstreamReset = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
    const upstreamAbort = new DOMException("Aborted", "AbortError");

    void onRequestError(responseAborted, request, context);
    void onRequestError(wrappedResponseAborted, request, context);
    expect(captureRequestError).not.toHaveBeenCalled();

    void onRequestError(upstreamReset, request, context);
    void onRequestError(upstreamAbort, request, context);

    expect(captureRequestError).toHaveBeenCalledTimes(2);
    expect(captureRequestError).toHaveBeenNthCalledWith(1, upstreamReset, request, context);
    expect(captureRequestError).toHaveBeenNthCalledWith(2, upstreamAbort, request, context);
  });
});

describe("node instrumentation register", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: "production",
      NEXT_PHASE: "",
      NEXT_PUBLIC_SENTRY_DSN: "https://public@example.com/1",
    };
    delete process.env.SENTRY_DSN;
    globalThis.INSTRUMENTATION_NODE_INSTALLED = undefined;
    vi.resetModules();
    vi.doUnmock("../../src/instrumentation-node");
    vi.doUnmock("../../src/instrumentation-edge");
    vi.doUnmock("@/instrumentation-node");
    vi.doUnmock("@/instrumentation-edge");
    vi.clearAllMocks();
    vi.doMock("@sentry/nextjs", () => ({
      init: vi.fn<typeof Sentry.init>(),
      zodErrorsIntegration: vi.fn<typeof Sentry.zodErrorsIntegration>(() => ({
        name: "ZodErrors",
      })),
      extraErrorDataIntegration: vi.fn<typeof Sentry.extraErrorDataIntegration>(() => ({
        name: "ExtraErrorData",
      })),
      dedupeIntegration: vi.fn<typeof Sentry.dedupeIntegration>(() => ({ name: "Dedupe" })),
    }));
    vi.doMock("@/lib/sentry/resolve-environment", () => ({
      resolveSentryEnvironment: () => "test",
    }));
    vi.doMock("@/lib/image-handling/image-manifest-loader", () => ({
      loadImageManifests: vi.fn<typeof loadImageManifests>().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/constants", () => ({
      JINA_FETCH_STORE_NAME: "jina",
      JINA_FETCH_RATE_LIMIT_STORE_KEY: "jina-key",
    }));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    globalThis.INSTRUMENTATION_NODE_INSTALLED = undefined;
    vi.doUnmock("@/lib/bookmarks/refresh-logic.server");
    vi.restoreAllMocks();
  });

  describe.runIf(process.platform === "linux")("development memory sampling", () => {
    it.each([
      { host: "dev.williamcallahan.com", docker: "true", phase: "", samples: 1 },
      { host: "williamcallahan.com", docker: "true", phase: "", samples: 0 },
      { host: "dev.williamcallahan.com", docker: "", phase: "", samples: 0 },
      {
        host: "dev.williamcallahan.com",
        docker: "true",
        phase: "phase-production-build",
        samples: 0,
      },
    ])(
      "emits $samples startup samples for '$host' with container '$docker' and phase '$phase'",
      async ({ host, docker, phase, samples }) => {
        process.env.DEPLOYMENT_ENV = "development";
        process.env.NEXT_PUBLIC_SITE_URL = `https://${host}`;
        process.env.RUNNING_IN_DOCKER = docker;
        process.env.NEXT_PHASE = phase;
        vi.doMock("@/lib/bookmarks/refresh-logic.server", () => ({
          initializeBookmarksDataAccess: () => {},
        }));
        const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
        const { register } = await import("@/instrumentation-node");

        vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        try {
          await register();
          await register();

          const memorySamples = stdout.mock.calls.filter(
            ([line]) => typeof line === "string" && line.includes('"type":"server_memory_sample"'),
          );
          const startupSamples = memorySamples.filter(
            ([line]) => typeof line === "string" && line.includes('"majorGcDelayMs":null'),
          );
          expect(samples === 0 ? memorySamples : startupSamples).toHaveLength(samples);
        } finally {
          const dayMs = 24 * 60 * 60_000;
          clock.mockReturnValue(dayMs);
          vi.advanceTimersByTime(dayMs);
          vi.useRealTimers();
        }
      },
    );

    it("does not emit a delayed sample after the observation deadline", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "setTimeout"] });
      try {
        const clock = vi.spyOn(performance, "now").mockReturnValue(0);
        const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
        const { startDevelopmentMemorySampler } =
          await import("@/lib/server/development-memory-sampler");

        startDevelopmentMemorySampler();
        clock.mockReturnValue(24 * 60 * 60_000 + 1);
        vi.advanceTimersByTime(60_000);

        expect(stdout.mock.calls).toHaveLength(1);
        vi.advanceTimersByTime(24 * 60 * 60_000);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("leaves unhandled promise rejection capture to Sentry defaults", async () => {
    const processOn = vi.spyOn(process, "on");
    const { register } = await import("@/instrumentation-node");

    await register();

    const Sentry = await import("@sentry/nextjs");
    expect(Sentry.init).toHaveBeenCalledTimes(1);
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({ skipOpenTelemetrySetup: true }),
    );
    expect(processOn).not.toHaveBeenCalledWith("unhandledRejection", expect.any(Function));
  });

  it("installs opt-in OTLP exporter only outside phase-production-build when endpoints are set", async () => {
    const installOtlpExporter = vi.fn<typeof installOtlpExporterFn>(() => ({
      enabled: true,
      flush: async () => undefined,
      shutdown: async () => undefined,
    }));
    vi.doMock("@/lib/observability/otlp-exporter.server", () => ({ installOtlpExporter }));
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "https://collector.example.test/v1/traces";

    process.env.NEXT_PHASE = "phase-production-build";
    const { register: buildRegister } = await import("@/instrumentation-node");
    await buildRegister();
    expect(installOtlpExporter).not.toHaveBeenCalled();

    process.env.NEXT_PHASE = "";
    globalThis.INSTRUMENTATION_NODE_INSTALLED = undefined;
    await buildRegister();
    expect(installOtlpExporter).toHaveBeenCalledTimes(1);
  });

  it("does not load or install OTLP exporter when endpoints are unset", async () => {
    const installOtlpExporter = vi.fn<typeof installOtlpExporterFn>(() => ({
      enabled: false,
      flush: async () => undefined,
      shutdown: async () => undefined,
    }));
    vi.doMock("@/lib/observability/otlp-exporter.server", () => ({ installOtlpExporter }));
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;

    const { register } = await import("@/instrumentation-node");
    await register();
    expect(installOtlpExporter).not.toHaveBeenCalled();
  });
});
