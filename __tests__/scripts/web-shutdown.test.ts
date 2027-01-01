import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";
import { createShutdownController, installWebShutdown } from "../../scripts/lib/web-shutdown.mjs";
import { registerShutdownCleanup } from "@/lib/server/shutdown-cleanup";

const LISTEN_HOST = "127.0.0.1";

const defer = () => Promise.withResolvers<void>();

const closeServer = (server: http.Server) => {
  if (server.listening) {
    server.closeAllConnections();
    server.close();
  }
};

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
      res.on("end", () =>
        resolve({ statusCode: res.statusCode ?? 0, body, complete: res.complete }),
      );
      res.on("error", reject);
    });
    req.on("error", reject);
  });

const collectChildOutput = (child: ReturnType<typeof spawn>) => {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const waitForStdout = (pattern: RegExp, description: string): Promise<RegExpMatchArray> => {
    const existing = stdout.match(pattern);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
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
      function cleanup() {
        child.stdout?.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
      }
      child.stdout?.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  };
  return { getStdout: () => stdout, getStderr: () => stderr, waitForStdout };
};

const makeTestController = (
  overrides: {
    drainTimeoutMs?: number;
    cleanupTimeoutMs?: number;
    cleanupRegistry?: Map<string, () => Promise<void>>;
  } = {},
) => {
  const logs: string[] = [];
  const warnings: string[] = [];
  const exitCodes: number[] = [];
  const controller = createShutdownController({
    drainTimeoutMs: overrides.drainTimeoutMs ?? 2_000,
    cleanupTimeoutMs: overrides.cleanupTimeoutMs ?? 500,
    cleanupRegistry: overrides.cleanupRegistry ?? new Map(),
    exit: (code) => exitCodes.push(code),
    log: (...args) => logs.push(args.join(" ")),
    warn: (...args) => warnings.push(args.join(" ")),
    error: (...args) => warnings.push(args.join(" ")),
  });
  return { controller, logs, warnings, exitCodes };
};

describe("web graceful shutdown controller", () => {
  it("drains in-flight keep-alive responses intact, refuses new connections, and exits 0 without logging request contents", async () => {
    const events: string[] = [];
    const { controller, logs, warnings, exitCodes } = makeTestController({
      cleanupRegistry: new Map([
        [
          "db:connection",
          async () => {
            events.push("db:closed");
          },
        ],
      ]),
    });

    controller.trackNextServer({
      close: async () => {
        events.push("next:after-flushed");
      },
    });

    const slowEntered = defer();
    const slowReleased = defer();

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith("/slow")) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("part1-");
        slowEntered.resolve();
        void (async () => {
          await slowReleased.promise;
          if (!res.destroyed && !res.writableEnded) res.end("part2");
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
      await slowEntered.promise;
      expect(controller.getStats().activeRequests).toBe(1);

      const shutdownPromise = controller.shutdown("SIGTERM");
      // Duplicate signal must be idempotent and return the same shutdown promise.
      const duplicatePromise = controller.shutdown("SIGTERM");
      expect(duplicatePromise).toBe(shutdownPromise);

      await expect(
        fetchHttp(port, "/health", new http.Agent({ keepAlive: false })),
      ).rejects.toThrow();

      slowReleased.resolve();
      const slowResult = await inFlight;
      await shutdownPromise;

      expect(slowResult).toEqual({ statusCode: 200, body: "part1-part2", complete: true });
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
      slowReleased.resolve();
      slowAgent.destroy();
      keepAliveAgent.destroy();
      closeServer(server);
    }
  });

  it("forces stuck streaming connections closed at drainTimeoutMs and exits 0", async () => {
    const { controller, logs, warnings, exitCodes } = makeTestController({
      drainTimeoutMs: 120,
      cleanupTimeoutMs: 100,
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: open\n\n");
    });
    controller.trackServer(server);
    const port = await listenHttpServer(server);

    const streamClient = http.get({ host: LISTEN_HOST, port, path: "/sse" });
    streamClient.on("error", () => undefined);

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
      closeServer(server);
    }
  });

  it("handles SIGTERM received before an HTTP server starts and bounds stuck cleanup hooks", async () => {
    const { controller, logs, warnings, exitCodes } = makeTestController({
      drainTimeoutMs: 100,
      cleanupTimeoutMs: 60,
      cleanupRegistry: new Map([["stalled:hook", async () => new Promise<void>(() => {})]]),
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
    const globalStore: typeof globalThis & {
      [registrySymbol]?: Map<string, () => Promise<void>>;
    } = globalThis;
    const cleanupKey = "__test_web_shutdown_hook__";
    const second = async () => undefined;

    try {
      registerShutdownCleanup(cleanupKey, async () => undefined);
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
      { env: { ...process.env, NEXT_MANUAL_SIG_HANDLE: "" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const { getStdout, getStderr, waitForStdout } = collectChildOutput(child);

    try {
      const readyMatch = await waitForStdout(
        /\{"port":\d+,"manualSigHandle":"[^"]*"\}/,
        "listening announcement",
      );
      const ready = z
        .object({ port: z.number(), manualSigHandle: z.string() })
        .parse(JSON.parse(readyMatch[0]));
      expect(ready.manualSigHandle).toBe("1");

      const firstChunk = defer();
      const inFlight = fetchHttp(ready.port, "/work?secret=redact-me", agent, firstChunk.resolve);
      void inFlight.catch(() => undefined);
      await firstChunk.promise;

      child.kill("SIGTERM");
      await waitForStdout(/\[Shutdown\] SIGTERM received/, "SIGTERM shutdown log");
      child.stdin.end();
      const [response, exitArgs]: [Awaited<typeof inFlight>, unknown[]] = await Promise.all([
        inFlight,
        once(child, "exit"),
      ]);
      expect(response).toEqual({ statusCode: 200, body: "drained-ok", complete: true });
      expect(exitArgs[0]).toBe(0);
      expect(getStdout()).toContain("exiting 0");
      expect(getStdout() + getStderr()).not.toContain("redact-me");
    } finally {
      agent.destroy();
      child.stdin.destroy();
      child.kill("SIGKILL");
    }
  });

  it("keeps isolated cleanup timeouts alive until finished and logs completion before exiting", async () => {
    const modUrl = pathToFileURL(resolvePath("scripts/lib/web-shutdown.mjs")).href;
    const script = `import { createShutdownController } from ${JSON.stringify(modUrl)};
      createShutdownController({
        drainTimeoutMs: 100, cleanupTimeoutMs: 50,
        cleanupRegistry: new Map([["stalled", () => new Promise(() => {})]]),
      }).shutdown("SIGTERM");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { getStdout, getStderr } = collectChildOutput(child);
    const closed: unknown[] = await once(child, "exit");
    const [code] = closed;
    expect(code).toBe(0);
    expect(getStderr()).toContain("Post-HTTP cleanup hooks timed out after 500ms");
    expect(getStdout()).toContain("cleanupTimedOut=true");
    expect(getStdout()).toContain("exiting 0");
  });

  it("sets Connection: close on in-flight pre-header and shutdown-time responses", async () => {
    const { controller } = makeTestController();
    const entered = defer();
    const release = defer();
    let sd: Promise<void> | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/pre") {
        entered.resolve();
        void (async () => {
          await release.promise;
          res.end("async");
        })();
        return;
      }
      if (req.url === "/trigger") {
        res.flushHeaders();
        sd = controller.shutdown("SIGTERM");
      }
      res.end(req.url === "/trigger" ? "first" : "sync");
    });
    controller.trackServer(server);
    const port = await listenHttpServer(server);
    const preAgent = new http.Agent({ keepAlive: true });
    let sock: net.Socket | undefined;
    let raw = "";
    const chunks: Buffer[] = [];
    try {
      const preGot = defer();
      let preConn: string | undefined;
      const preReq = http.get({ host: LISTEN_HOST, port, path: "/pre", agent: preAgent }, (r) => {
        preConn = r.headers.connection;
        r.resume();
        r.on("end", preGot.resolve);
      });
      preReq.on("error", () => undefined);
      await entered.promise;
      sock = net.connect(port, LISTEN_HOST);
      sock.on("data", (d: Buffer) => chunks.push(d));
      sock.on("error", () => undefined);
      await once(sock, "connect");
      const closed = new Promise<void>((resolve) => sock?.once("close", resolve));
      sock.write(
        "GET /trigger HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n" +
          "GET /sync HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
      );
      await vi.waitFor(() => expect(controller.getStats().shuttingDown).toBe(true));
      release.resolve();
      await Promise.all([preGot.promise, closed, sd]);
      raw = Buffer.concat(chunks).toString();
      expect(preConn).toBe("close");
      expect(raw.split("HTTP/1.1 200 OK")[2]).toContain("Connection: close");
    } finally {
      release.resolve();
      preAgent.destroy();
      sock?.destroy();
      closeServer(server);
    }
  });

  it("hooks NextNodeServer.prototype.onServerClose on listening and drains after() before cleanup", async () => {
    const req = createRequire(import.meta.url);
    const { default: NextNodeServer } = z
      .object({
        default: z.custom<{ prototype: unknown }>(
          (ctor) => typeof ctor === "function" && "prototype" in ctor,
        ),
      })
      .parse(req("next/dist/server/next-server"));
    const { AsyncCallbackSet } = z
      .object({
        AsyncCallbackSet: z.custom<
          typeof import("next/dist/server/lib/async-callback-set").AsyncCallbackSet
        >((ctor) => typeof ctor === "function" && "prototype" in ctor),
      })
      .parse(req("next/dist/server/lib/async-callback-set"));
    const proto = z
      .custom<{ getInternalWaitUntil(): (promise: Promise<void>) => void }>(
        (prototype) =>
          typeof prototype === "object" &&
          prototype !== null &&
          "getInternalWaitUntil" in prototype &&
          typeof prototype.getInternalWaitUntil === "function",
      )
      .parse(NextNodeServer.prototype);
    const origOnServerClose = Object.getOwnPropertyDescriptor(proto, "onServerClose");
    assert.ok(origOnServerClose);
    const hookSym = Symbol.for("williamcallahan.nextOnServerCloseHooked");
    const origFlag = Object.getOwnPropertyDescriptor(proto, hookSym);
    const events: string[] = [];
    const createServer: typeof http.createServer = http.createServer.bind(http);
    const httpMod = { createServer };
    const { controller } = installWebShutdown({
      registerSignals: false,
      forceReinstall: true,
      httpModule: httpMod,
      cleanupRegistry: new Map([
        [
          "db",
          async () => {
            events.push("db:closed");
          },
        ],
      ]),
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      exit: (code: number) => events.push(`exit:${code}`),
    });
    const server = httpMod.createServer((_q, r) => r.end("ok"));
    try {
      await listenHttpServer(server);
      const nextServer = { cleanupListeners: new AsyncCallbackSet(), minimalMode: false };
      Object.setPrototypeOf(nextServer, proto);
      const afterGate = defer();
      const waitUntil = proto.getInternalWaitUntil.call(nextServer);
      assert.ok(typeof waitUntil === "function");
      const waitAfter = async () => {
        await afterGate.promise;
        events.push("after:done");
      };
      waitUntil(waitAfter());
      const sd = controller.shutdown("SIGTERM");
      await vi.waitFor(() => expect(controller.getStats().shuttingDown).toBe(true));
      await Promise.resolve();
      expect(events).toEqual([]);
      afterGate.resolve();
      await sd;
      expect(events).toEqual(["after:done", "db:closed", "exit:0"]);
    } finally {
      Object.defineProperty(proto, "onServerClose", origOnServerClose);
      if (origFlag === undefined) Reflect.deleteProperty(proto, hookSym);
      else Object.defineProperty(proto, hookSym, origFlag);
      closeServer(server);
    }
  });
});
