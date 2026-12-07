import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { resolve as resolvePath } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createShutdownController } from "../../scripts/lib/web-shutdown.mjs";
import { registerShutdownCleanup } from "@/lib/server/shutdown-cleanup";

const LISTEN_HOST = "127.0.0.1";

const listenHttpServer = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LISTEN_HOST, () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
};

const fetchHttp = async (
  port: number,
  path: string,
  agent?: http.Agent,
  onFirstChunk?: () => void,
): Promise<{ statusCode: number; body: string; complete: boolean }> =>
  new Promise((resolve, reject) => {
    let notifiedFirstChunk = false;
    const req = http.get({ host: LISTEN_HOST, port, path, agent }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => {
        body += chunk.toString();
        if (!notifiedFirstChunk) {
          notifiedFirstChunk = true;
          onFirstChunk?.();
        }
      });
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          body,
          complete: res.complete,
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });

describe("web graceful shutdown controller", () => {
  it("drains in-flight keep-alive responses intact, refuses new connections, and exits 0 without logging request contents", async () => {
    const logs: string[] = [];
    const warnings: string[] = [];
    const exitCodes: number[] = [];
    const events: string[] = [];

    const registry = new Map<string, () => Promise<void>>([
      [
        "db:connection",
        async () => {
          events.push("db:closed");
        },
      ],
    ]);

    const controller = createShutdownController({
      drainTimeoutMs: 2_000,
      cleanupTimeoutMs: 500,
      cleanupRegistry: registry,
      exit: (code) => {
        exitCodes.push(code);
      },
      log: (...args) => {
        logs.push(args.join(" "));
      },
      warn: (...args) => {
        warnings.push(args.join(" "));
      },
      error: (...args) => {
        warnings.push(args.join(" "));
      },
    });

    controller.trackNextServer({
      close: async () => {
        events.push("next:after-flushed");
      },
    });

    let resolveSlowEntered: (() => void) | undefined;
    const slowEntered = new Promise<void>((resolve) => {
      resolveSlowEntered = resolve;
    });
    let releaseSlowResponse: (() => void) | undefined;
    const slowReleased = new Promise<void>((resolve) => {
      releaseSlowResponse = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/slow")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part1-");
        resolveSlowEntered?.();
        void (async () => {
          await slowReleased;
          if (!res.destroyed && !res.writableEnded) {
            res.end("part2");
          }
        })();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("healthy");
    });
    server.keepAliveTimeout = 60_000;
    controller.trackServer(server);

    const port = await listenHttpServer(server);
    const keepAliveAgent = new http.Agent({ keepAlive: true });
    const slowAgent = new http.Agent({ keepAlive: true });

    try {
      // Establish and complete one keep-alive request before SIGTERM; socket stays idle/open.
      const warmup = await fetchHttp(port, "/health?secret=warmup-leak", keepAliveAgent);
      expect(warmup.statusCode).toBe(200);
      await vi.waitFor(() => {
        expect(controller.getStats().activeRequests).toBe(0);
        expect(controller.getStats().openConnections).toBe(1);
      });

      // Start an active request on a second keep-alive connection, then trigger SIGTERM mid-flight.
      const inFlight = fetchHttp(port, "/slow?token=super-secret-value", slowAgent);
      await slowEntered;
      expect(controller.getStats().activeRequests).toBe(1);

      const shutdownPromise = controller.shutdown("SIGTERM");
      // Duplicate signal must be idempotent and return the same shutdown promise.
      const duplicatePromise = controller.shutdown("SIGTERM");
      expect(duplicatePromise).toBe(shutdownPromise);

      await expect(
        fetchHttp(port, "/health", new http.Agent({ keepAlive: false })),
      ).rejects.toThrow();

      releaseSlowResponse?.();
      const slowResult = await inFlight;
      await shutdownPromise;

      expect(slowResult).toEqual({
        statusCode: 200,
        body: "part1-part2",
        complete: true,
      });
      expect(exitCodes).toEqual([0]);
      expect(warnings).toEqual([]);
      expect(events).toEqual(["next:after-flushed", "db:closed"]);
      expect(logs[0]).toContain("[Shutdown] SIGTERM received; stopping HTTP server");
      expect(logs[0]).toContain("activeRequests=1");
      expect(logs[1]).toContain("forcedClose=false");
      expect(logs[1]).toContain("remainingRequests=0");
      expect(logs[1]).toContain("exiting 0");
      const combinedOutput = logs.join("\n");
      expect(combinedOutput).not.toContain("super-secret-value");
      expect(combinedOutput).not.toContain("warmup-leak");
      expect(combinedOutput).not.toContain("/slow");
    } finally {
      releaseSlowResponse?.();
      slowAgent.destroy();
      keepAliveAgent.destroy();
      if (server.listening) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it("forces stuck streaming connections closed at drainTimeoutMs and exits 0", async () => {
    const logs: string[] = [];
    const warnings: string[] = [];
    const exitCodes: number[] = [];

    const controller = createShutdownController({
      drainTimeoutMs: 120,
      cleanupTimeoutMs: 100,
      cleanupRegistry: new Map(),
      exit: (code) => {
        exitCodes.push(code);
      },
      log: (...args) => {
        logs.push(args.join(" "));
      },
      warn: (...args) => {
        warnings.push(args.join(" "));
      },
      error: (...args) => {
        warnings.push(args.join(" "));
      },
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: open\n\n");
    });
    controller.trackServer(server);
    const port = await listenHttpServer(server);

    const streamClient = http.get({ host: LISTEN_HOST, port, path: "/sse" });
    streamClient.on("error", () => {});

    try {
      await once(streamClient, "response");
      await controller.shutdown("SIGTERM");

      expect(exitCodes).toEqual([0]);
      expect(warnings.some((line) => line.includes("HTTP drain timeout (120ms) reached"))).toBe(
        true,
      );
      expect(logs.at(-1)).toContain("forcedClose=true");
      expect(logs.at(-1)).toContain("drainTimedOut=true");
      expect(logs.at(-1)).toContain("exiting 0");
    } finally {
      streamClient.destroy();
      if (server.listening) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it("handles SIGTERM received before an HTTP server starts and bounds stuck cleanup hooks", async () => {
    const logs: string[] = [];
    const warnings: string[] = [];
    const exitCodes: number[] = [];

    const registry = new Map<string, () => Promise<void>>([
      ["stalled:hook", async () => new Promise<void>(() => {})],
    ]);

    const controller = createShutdownController({
      drainTimeoutMs: 100,
      cleanupTimeoutMs: 60,
      cleanupRegistry: registry,
      exit: (code) => {
        exitCodes.push(code);
      },
      log: (...args) => {
        logs.push(args.join(" "));
      },
      warn: (...args) => {
        warnings.push(args.join(" "));
      },
    });

    await controller.shutdown("SIGTERM");
    expect(exitCodes).toEqual([0]);
    expect(logs[0]).toContain("activeRequests=0");
    expect(logs[1]).toContain("hadServers=false");
    expect(logs[1]).toContain("cleanupTimedOut=true");
    expect(warnings.some((line) => line.includes("Post-HTTP cleanup hooks timed out"))).toBe(true);
  });

  it("registers cleanup callbacks idempotently on the global Symbol.for registry", () => {
    const registrySymbol = Symbol.for("williamcallahan.webShutdownCleanups");
    const globalStore = globalThis as typeof globalThis & {
      [registrySymbol]?: Map<string, () => Promise<void>>;
    };
    const cleanupKey = "__test_web_shutdown_hook__";
    const first = async () => {};
    const second = async () => {};

    try {
      registerShutdownCleanup(cleanupKey, first);
      registerShutdownCleanup(cleanupKey, second);
      expect(globalStore[registrySymbol]?.get(cleanupKey)).toBe(second);
    } finally {
      globalStore[registrySymbol]?.delete(cleanupKey);
    }
  });

  it("preloads via node --import scripts/web-shutdown.mjs, sets NEXT_MANUAL_SIG_HANDLE=1, and exits 0 on SIGTERM", async () => {
    const preloadPath = resolvePath("scripts/web-shutdown.mjs");
    const inlineServer = `
      import http from "node:http";
      let releaseResponse = () => {};
      const released = new Promise((resolve) => {
        releaseResponse = resolve;
      });
      process.stdin.resume();
      process.stdin.once("end", releaseResponse);
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("drained-");
        void released.then(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.end("ok");
          }
        });
      });
      server.keepAliveTimeout = 60_000;
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        console.log(JSON.stringify({ port: addr.port, manualSigHandle: process.env.NEXT_MANUAL_SIG_HANDLE }));
      });
    `;

    const agent = new http.Agent({ keepAlive: true });
    const child = spawn(
      process.execPath,
      ["--import", preloadPath, "--input-type=module", "-e", inlineServer],
      {
        env: { ...process.env, NEXT_MANUAL_SIG_HANDLE: "" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const waitForStdout = (pattern: RegExp, description: string): Promise<RegExpMatchArray> => {
      const existing = stdout.match(pattern);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        function cleanup() {
          child.stdout.off("data", onData);
          child.off("exit", onExit);
          child.off("error", onError);
        }
        function onData() {
          const match = stdout.match(pattern);
          if (match) {
            cleanup();
            resolve(match);
          }
        }
        function onExit(code: number | null, signal: NodeJS.Signals | null) {
          cleanup();
          reject(
            new Error(
              `Subprocess exited (${code ?? signal}) before ${description}: ${stdout}\n${stderr}`,
            ),
          );
        }
        function onError(err: Error) {
          cleanup();
          reject(err);
        }
        child.stdout.on("data", onData);
        child.once("exit", onExit);
        child.once("error", onError);
      });
    };

    try {
      const readyMatch = await waitForStdout(
        /\{"port":\d+,"manualSigHandle":"[^"]*"\}/,
        "listening announcement",
      );
      const ready = JSON.parse(readyMatch[0]) as { port: number; manualSigHandle: string };
      expect(ready.manualSigHandle).toBe("1");

      let resolveFirstChunk: (() => void) | undefined;
      let rejectFirstChunk: ((err: unknown) => void) | undefined;
      const firstChunk = new Promise<void>((resolve, reject) => {
        resolveFirstChunk = resolve;
        rejectFirstChunk = reject;
      });
      const inFlight = fetchHttp(ready.port, "/work?secret=redact-me", agent, () => {
        resolveFirstChunk?.();
      });
      inFlight.catch((err: unknown) => {
        rejectFirstChunk?.(err);
      });
      await firstChunk;

      child.kill("SIGTERM");
      await waitForStdout(
        /\[Shutdown\] SIGTERM received; stopping HTTP server/,
        "SIGTERM shutdown log",
      );
      child.stdin.end();

      const [response, exitResult] = await Promise.all([inFlight, once(child, "exit")]);

      expect(response).toEqual({
        statusCode: 200,
        body: "drained-ok",
        complete: true,
      });
      expect(exitResult[0]).toBe(0);
      expect(stdout).toContain("[Shutdown] SIGTERM received; stopping HTTP server");
      expect(stdout).toContain("exiting 0");
      expect(stdout + stderr).not.toContain("redact-me");
    } finally {
      agent.destroy();
      child.stdin.destroy();
      child.kill("SIGKILL");
    }
  });
});
