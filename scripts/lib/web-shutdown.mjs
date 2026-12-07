import { createRequire, syncBuiltinESMExports } from "node:module";

const DEFAULT_HTTP_DRAIN_TIMEOUT_MS = 15_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 3_000;
const SHUTDOWN_CLEANUPS_SYMBOL = Symbol.for("williamcallahan.webShutdownCleanups");
const INSTALLED_SYMBOL = Symbol.for("williamcallahan.webShutdownInstalled");
const HOOKED_NEXT_PROTOTYPE_SYMBOL = Symbol.for("williamcallahan.nextOnServerCloseHooked");

const resolveRegistry = () => {
  const globalStore = globalThis;
  let registry = globalStore[SHUTDOWN_CLEANUPS_SYMBOL];
  if (!(registry instanceof Map)) {
    registry = new Map();
    globalStore[SHUTDOWN_CLEANUPS_SYMBOL] = registry;
  }
  return registry;
};

const runWithTimeout = async (promise, timeoutMs) => {
  let timedOut = false;
  let timerId = null;
  const timeoutPromise = new Promise((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      resolve();
    }, timeoutMs);
  });

  try {
    await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
  return timedOut;
};

/**
 * Create a bounded HTTP and runtime shutdown controller for Node web servers.
 * @param {{
 *   drainTimeoutMs?: number;
 *   cleanupTimeoutMs?: number;
 *   exit?: (code: number) => void;
 *   log?: (...args: unknown[]) => void;
 *   warn?: (...args: unknown[]) => void;
 *   error?: (...args: unknown[]) => void;
 *   cleanupRegistry?: Map<string, () => Promise<void>>;
 * }} [options]
 */
export const createShutdownController = (options = {}) => {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_HTTP_DRAIN_TIMEOUT_MS;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const exit = options.exit ?? ((code) => process.exit(code));
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;
  const error = options.error ?? console.error;
  const cleanupRegistry = options.cleanupRegistry ?? resolveRegistry();

  const servers = new Set();
  const nextServers = new Set();
  const openSockets = new Set();
  const activeResponses = new Set();
  let shuttingDown = false;
  let shutdownPromise = null;

  const trackServer = (server) => {
    if (!server || typeof server.close !== "function" || servers.has(server)) {
      return server;
    }
    servers.add(server);

    server.on("connection", (socket) => {
      openSockets.add(socket);
      socket.once("close", () => {
        openSockets.delete(socket);
      });
    });

    server.prependListener("request", (_req, res) => {
      activeResponses.add(res);
      if (shuttingDown && !res.headersSent) {
        res.setHeader("Connection", "close");
      }
      res.once("close", () => {
        activeResponses.delete(res);
        if (shuttingDown && typeof server.closeIdleConnections === "function") {
          queueMicrotask(() => {
            server.closeIdleConnections();
          });
        }
      });
    });

    server.once("close", () => {
      servers.delete(server);
    });

    return server;
  };

  const trackNextServer = (nextServer) => {
    if (nextServer && typeof nextServer.close === "function") {
      nextServers.add(nextServer);
    }
  };

  const closeHttpServers = async () => {
    const targetServers = [...servers];
    if (targetServers.length === 0) {
      return { hadServers: false, forcedClose: false, drainTimedOut: false };
    }

    const closePromises = targetServers.map(
      (server) =>
        new Promise((resolve) => {
          server.close((err) => {
            if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
              error("[Shutdown] Error while closing HTTP server:", err);
            }
            resolve();
          });
          if (typeof server.closeIdleConnections === "function") {
            server.closeIdleConnections();
          }
        }),
    );

    const allClosed = Promise.all(closePromises);
    const drainTimedOut = await runWithTimeout(allClosed, drainTimeoutMs);
    if (!drainTimedOut) {
      return { hadServers: true, forcedClose: false, drainTimedOut: false };
    }

    warn(
      `[Shutdown] HTTP drain timeout (${drainTimeoutMs}ms) reached (activeRequests=${activeResponses.size}, openConnections=${openSockets.size}); forcing remaining connections closed`,
    );
    for (const server of targetServers) {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    }

    const forceCloseStalled = await runWithTimeout(allClosed, 1_000);
    if (forceCloseStalled) {
      error("[Shutdown] HTTP server did not finish closing after closeAllConnections()");
    }
    return { hadServers: true, forcedClose: true, drainTimedOut: true };
  };

  const runPostHttpCleanups = async () => {
    let cleanupTimedOut = false;
    const cleanupStart = Date.now();

    if (nextServers.size > 0) {
      const nextTasks = [...nextServers].map((ns) =>
        Promise.resolve()
          .then(() => ns.close())
          .catch((err) => {
            error("[Shutdown] Error closing Next server cleanup listeners:", err);
          }),
      );
      if (await runWithTimeout(Promise.allSettled(nextTasks), cleanupTimeoutMs)) {
        cleanupTimedOut = true;
        warn(`[Shutdown] Next server after() cleanup timed out after ${cleanupTimeoutMs}ms`);
      }
    }

    if (cleanupRegistry.size > 0) {
      const remainingBudgetMs = Math.max(500, cleanupTimeoutMs - (Date.now() - cleanupStart));
      const hookTasks = [...cleanupRegistry.entries()].map(([id, fn]) =>
        Promise.resolve()
          .then(() => fn())
          .catch((err) => {
            error(`[Shutdown] Cleanup hook "${id}" failed:`, err);
          }),
      );
      if (await runWithTimeout(Promise.allSettled(hookTasks), remainingBudgetMs)) {
        cleanupTimedOut = true;
        warn(`[Shutdown] Post-HTTP cleanup hooks timed out after ${remainingBudgetMs}ms`);
      }
    }

    return { cleanupTimedOut };
  };

  /**
   * Drain HTTP servers and run post-HTTP cleanup hooks before exiting 0.
   * @param {string} signal
   * @returns {Promise<void>}
   */
  const shutdown = (signal) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    for (const res of activeResponses) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        res.setHeader("Connection", "close");
      }
    }

    shutdownPromise = (async () => {
      const startedAt = Date.now();
      log(
        `[Shutdown] ${signal} received; stopping HTTP server (activeRequests=${activeResponses.size}, openConnections=${openSockets.size})`,
      );

      const { hadServers, forcedClose, drainTimedOut } = await closeHttpServers();
      const { cleanupTimedOut } = await runPostHttpCleanups();
      const elapsedMs = Date.now() - startedAt;

      log(
        `[Shutdown] Shutdown finished in ${elapsedMs}ms (hadServers=${hadServers}, forcedClose=${forcedClose}, drainTimedOut=${drainTimedOut}, cleanupTimedOut=${cleanupTimedOut}, remainingRequests=${activeResponses.size}); exiting 0`,
      );
      exit(0);
    })();

    return shutdownPromise;
  };

  return {
    trackServer,
    trackNextServer,
    shutdown,
    getStats: () => ({
      activeRequests: activeResponses.size,
      openConnections: openSockets.size,
      serverCount: servers.size,
      nextServerCount: nextServers.size,
      shuttingDown,
    }),
  };
};

const hookNextNodeServer = (nodeRequire, controller) => {
  try {
    const nextServerModule = nodeRequire("next/dist/server/next-server");
    const NextNodeServer = nextServerModule?.default;
    if (
      typeof NextNodeServer !== "function" ||
      typeof NextNodeServer.prototype?.onServerClose !== "function" ||
      NextNodeServer.prototype[HOOKED_NEXT_PROTOTYPE_SYMBOL]
    ) {
      return;
    }

    const originalOnServerClose = NextNodeServer.prototype.onServerClose;
    NextNodeServer.prototype[HOOKED_NEXT_PROTOTYPE_SYMBOL] = true;
    NextNodeServer.prototype.onServerClose = function hookedOnServerClose(listener) {
      controller.trackNextServer(this);
      return originalOnServerClose.call(this, listener);
    };
  } catch {
    // Next server module is absent outside full Next runtime; HTTP drain still operates cleanly.
  }
};

export const installWebShutdown = (options = {}) => {
  const existing = globalThis[INSTALLED_SYMBOL];
  if (existing && !options.forceReinstall) {
    return { controller: existing, alreadyInstalled: true };
  }

  process.env.NEXT_MANUAL_SIG_HANDLE = "1";

  const controller = createShutdownController(options);
  const nodeRequire = createRequire(import.meta.url);
  const httpModule = options.httpModule ?? nodeRequire("node:http");
  const httpsModule = options.httpsModule ?? nodeRequire("node:https");

  for (const mod of [httpModule, httpsModule]) {
    if (!mod || typeof mod.createServer !== "function") continue;
    const originalCreateServer = mod.createServer;
    mod.createServer = function wrappedCreateServer(...args) {
      const server = originalCreateServer.apply(this, args);
      controller.trackServer(server);
      server.once("listening", () => {
        hookNextNodeServer(nodeRequire, controller);
      });
      return server;
    };
  }

  if (!options.httpModule && !options.httpsModule) {
    syncBuiltinESMExports();
  }

  if (options.registerSignals !== false) {
    process.on("SIGTERM", () => {
      void controller.shutdown("SIGTERM");
    });
    process.on("SIGINT", () => {
      void controller.shutdown("SIGINT");
    });
  }

  if (!options.forceReinstall) {
    globalThis[INSTALLED_SYMBOL] = controller;
  }

  return { controller, alreadyInstalled: false };
};
