/**
 * Process-wide graceful shutdown cleanup registry shared between bundled Next.js server
 * modules and the Node `--import ./scripts/web-shutdown.mjs` preload hook via `Symbol.for`.
 */

const SHUTDOWN_CLEANUPS_SYMBOL = Symbol.for("williamcallahan.webShutdownCleanups");

const getRegistry = (): Map<string, () => Promise<void>> => {
  const globalStore = globalThis as Record<symbol, Map<string, () => Promise<void>> | undefined>;
  let registry = globalStore[SHUTDOWN_CLEANUPS_SYMBOL];
  if (!(registry instanceof Map)) {
    registry = new Map<string, () => Promise<void>>();
    globalStore[SHUTDOWN_CLEANUPS_SYMBOL] = registry;
  }
  return registry;
};

/** Register an idempotent async cleanup step to run after HTTP requests finish draining. */
export const registerShutdownCleanup = (id: string, cleanup: () => Promise<void>): void => {
  getRegistry().set(id, cleanup);
};
