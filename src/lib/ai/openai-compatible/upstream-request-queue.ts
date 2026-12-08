import "server-only";

import crypto from "node:crypto";
import type {
  AiUpstreamQueuePosition,
  AiUpstreamQueueSnapshot,
  UpstreamQueueDeferred,
  UpstreamQueuePendingTask,
  UpstreamQueuePositionListenerEntry,
} from "@/types/ai-openai-compatible";

function createDeferred<T>(): UpstreamQueueDeferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

function coerceMaxParallel(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(20, Math.trunc(value)));
}

function buildPositionKey(position: number, running: number, pending: number): string {
  return `${position}|${running}|${pending}`;
}

export class UpstreamRequestQueue {
  private readonly maxParallel: number;
  private running = 0;
  private pendingTotal = 0;
  // Map insertion order gives O(1) FIFO enqueue, shift, and abort removal per priority.
  private readonly pendingByPriority = new Map<number, Map<string, UpstreamQueuePendingTask>>();
  private readonly pendingTaskPriority = new Map<string, number>();
  private readonly positionByTaskId = new Map<string, number>();
  private positionsDirty = false;
  private readonly positionListeners = new Map<string, UpstreamQueuePositionListenerEntry>();
  private notifyScheduled = false;
  private readonly runningTasks = new Map<string, UpstreamQueueDeferred<string>>();
  private readonly prioritiesDesc: number[] = [];
  private draining = false;

  public constructor(options: { key: string; maxParallel: number }) {
    this.maxParallel = coerceMaxParallel(options.maxParallel);
  }

  public get snapshot(): AiUpstreamQueueSnapshot {
    return {
      running: this.running,
      pending: this.pendingTotal,
      maxParallel: this.maxParallel,
    };
  }

  private rebuildPositionsIfDirty(): void {
    if (!this.positionsDirty) return;
    this.positionByTaskId.clear();
    let position = 1;
    for (const priority of this.prioritiesDesc) {
      const bucket = this.pendingByPriority.get(priority);
      if (!bucket) continue;
      for (const taskId of bucket.keys()) {
        this.positionByTaskId.set(taskId, position);
        position += 1;
      }
    }
    this.positionsDirty = false;
  }

  public getPosition(taskId: string): AiUpstreamQueuePosition {
    this.rebuildPositionsIfDirty();
    const position = this.positionByTaskId.get(taskId);
    if (position !== undefined) {
      return {
        ...this.snapshot,
        inQueue: true,
        position,
      };
    }

    return {
      ...this.snapshot,
      inQueue: false,
      position: null,
    };
  }

  public subscribePosition(
    taskId: string,
    listener: (position: AiUpstreamQueuePosition) => void,
  ): () => void {
    this.rebuildPositionsIfDirty();
    const initialPos = this.positionByTaskId.get(taskId);
    if (initialPos === undefined) {
      return () => undefined;
    }

    this.positionListeners.set(taskId, {
      listener,
      lastKey: buildPositionKey(initialPos, this.running, this.pendingTotal),
    });

    return () => {
      this.positionListeners.delete(taskId);
    };
  }

  private schedulePositionNotifications(): void {
    if (this.notifyScheduled || this.positionListeners.size === 0) return;
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      this.flushPositionNotifications();
    });
  }

  private flushPositionNotifications(): void {
    if (this.positionListeners.size === 0) return;
    this.rebuildPositionsIfDirty();
    const snap = this.snapshot;

    for (const [taskId, entry] of this.positionListeners) {
      const position = this.positionByTaskId.get(taskId);
      if (position === undefined) {
        this.positionListeners.delete(taskId);
        continue;
      }
      const key = buildPositionKey(position, snap.running, snap.pending);
      if (key === entry.lastKey) continue;
      entry.lastKey = key;
      entry.listener({
        ...snap,
        inQueue: true,
        position,
      });
    }
  }

  public enqueue(args: { priority?: number; signal: AbortSignal; run: () => Promise<string> }): {
    id: string;
    started: Promise<void>;
    result: Promise<string>;
  } {
    if (args.signal.aborted) {
      return {
        id: crypto.randomUUID(),
        started: Promise.reject(new DOMException("Request aborted", "AbortError")),
        result: Promise.reject(new DOMException("Request aborted", "AbortError")),
      };
    }

    const id = crypto.randomUUID();
    const started = createDeferred<void>();
    const result = createDeferred<string>();

    const priority = Number.isFinite(args.priority) ? Math.trunc(args.priority ?? 0) : 0;

    const task: UpstreamQueuePendingTask = {
      id,
      priority,
      signal: args.signal,
      started,
      result,
      run: args.run,
    };

    const abortHandler = () => {
      const removed = this.removePendingTask(id);
      if (removed) {
        this.positionListeners.delete(id);
        this.schedulePositionNotifications();
        const abortError = new DOMException("Request aborted", "AbortError");
        started.reject(abortError);
        result.reject(abortError);
        return;
      }

      const running = this.runningTasks.get(id);
      if (running) {
        const abortError = new DOMException("Request aborted", "AbortError");
        running.reject(abortError);
      }
    };

    args.signal.addEventListener("abort", abortHandler, { once: true });

    this.pushPendingTask(task);
    this.drain();
    if (this.pendingTaskPriority.has(id)) {
      this.schedulePositionNotifications();
    }

    return { id, started: started.promise, result: result.promise };
  }

  private pushPendingTask(task: UpstreamQueuePendingTask): void {
    this.pendingTaskPriority.set(task.id, task.priority);
    this.pendingTotal += 1;
    this.positionsDirty = true;

    const existing = this.pendingByPriority.get(task.priority);
    if (existing) {
      existing.set(task.id, task);
      return;
    }

    const bucket = new Map<string, UpstreamQueuePendingTask>([[task.id, task]]);
    this.pendingByPriority.set(task.priority, bucket);
    this.prioritiesDesc.push(task.priority);
    this.prioritiesDesc.sort((a, b) => b - a);
  }

  private removePendingTask(taskId: string): boolean {
    const priority = this.pendingTaskPriority.get(taskId);
    if (priority === undefined) return false;

    const bucket = this.pendingByPriority.get(priority);
    if (!bucket || !bucket.delete(taskId)) return false;

    this.pendingTaskPriority.delete(taskId);
    this.pendingTotal -= 1;
    this.positionsDirty = true;

    if (bucket.size === 0) {
      this.pendingByPriority.delete(priority);
      const idx = this.prioritiesDesc.indexOf(priority);
      if (idx !== -1) this.prioritiesDesc.splice(idx, 1);
    }

    return true;
  }

  private shiftNextTask(): UpstreamQueuePendingTask | null {
    for (const priority of this.prioritiesDesc) {
      const bucket = this.pendingByPriority.get(priority);
      if (!bucket || bucket.size === 0) continue;

      const next = bucket.values().next().value;
      if (!next) continue;

      bucket.delete(next.id);
      this.pendingTaskPriority.delete(next.id);
      this.positionListeners.delete(next.id);
      this.pendingTotal -= 1;
      this.positionsDirty = true;

      if (bucket.size === 0) {
        this.pendingByPriority.delete(priority);
        const idx = this.prioritiesDesc.indexOf(priority);
        if (idx !== -1) this.prioritiesDesc.splice(idx, 1);
      }

      return next;
    }

    return null;
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    let stateChanged = false;

    try {
      while (this.running < this.maxParallel) {
        const task = this.shiftNextTask();
        if (!task) return;
        stateChanged = true;

        if (task.signal.aborted) {
          const abortError = new DOMException("Request aborted", "AbortError");
          task.started.reject(abortError);
          task.result.reject(abortError);
          continue;
        }

        this.running += 1;
        this.runningTasks.set(task.id, task.result);
        task.started.resolve();

        void task
          .run()
          .then((value) => {
            task.result.resolve(value);
            return undefined;
          })
          .catch((error) => {
            task.result.reject(error);
          })
          .finally(() => {
            this.runningTasks.delete(task.id);
            this.running -= 1;
            this.drain();
            this.schedulePositionNotifications();
          });
      }
    } finally {
      this.draining = false;
      if (stateChanged) {
        this.schedulePositionNotifications();
      }
    }
  }
}

const queues = new Map<string, UpstreamRequestQueue>();

export function getUpstreamRequestQueue(args: {
  key: string;
  maxParallel: number;
}): UpstreamRequestQueue {
  const existing = queues.get(args.key);
  if (existing) {
    const requestedMaxParallel = coerceMaxParallel(args.maxParallel);
    if (existing.snapshot.maxParallel !== requestedMaxParallel) {
      throw new Error(
        `Conflicting maxParallel values for shared upstream ${args.key}: ${existing.snapshot.maxParallel} and ${requestedMaxParallel}`,
      );
    }
    return existing;
  }

  const created = new UpstreamRequestQueue({ key: args.key, maxParallel: args.maxParallel });
  queues.set(args.key, created);
  return created;
}
