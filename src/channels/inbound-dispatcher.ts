export interface PerChatInboundDispatcherOptions {
  /** Maximum concurrent in-flight tasks across all chats. Defaults to 4. */
  maxConcurrency?: number;
  /** Maximum total queued + active tasks before enqueue() applies backpressure. Defaults to 64. */
  maxPendingTasks?: number;
  /** Optional error hook for uncaught task exceptions. */
  onError?: (err: unknown) => void;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_PENDING_TASKS = 64;

/**
 * Dispatches inbound adapter work off the receive loop while preserving strict
 * per-chat FIFO ordering, bounding global concurrency across chats, and
 * enforcing bounded backpressure on the receive loop.
 */
export class PerChatInboundDispatcher {
  private readonly maxConcurrency: number;
  private readonly maxPendingTasks: number;
  private readonly onError?: (err: unknown) => void;

  private readonly chatTails = new Map<string, Promise<void>>();
  private readonly trackedTasks = new Set<Promise<void>>();
  private readonly concurrencyWaiters: Array<() => void> = [];
  private readonly backpressureWaiters: Array<() => void> = [];

  private activeCount = 0;
  private pendingCount = 0;
  private stopped = false;
  private generation = 0;

  constructor(options: PerChatInboundDispatcherOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY));
    this.maxPendingTasks = Math.max(
      1,
      Math.floor(options.maxPendingTasks ?? DEFAULT_MAX_PENDING_TASKS),
    );
    this.onError = options.onError;
  }

  /** Number of tasks currently holding a concurrency slot. */
  get active(): number {
    return this.activeCount;
  }

  /** Number of tasks accepted and not yet finished (queued + active). */
  get pending(): number {
    return this.pendingCount;
  }

  /** Re-arm the dispatcher for a fresh adapter start(). */
  reset(): void {
    this.stopped = false;
  }

  /**
   * Enqueue a task for `chatId`. Resolves immediately once accepted, or waits
   * for a single slot release when `pending >= maxPendingTasks`. Never rejects.
   */
  async enqueue(
    chatId: string,
    task: () => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.stopped || signal?.aborted) {
      return;
    }

    while (this.pendingCount >= this.maxPendingTasks && !this.stopped && !signal?.aborted) {
      await this.waitForBackpressureSlot(signal);
    }

    if (this.stopped || signal?.aborted) {
      return;
    }

    const gen = this.generation;
    this.pendingCount += 1;

    const prev = this.chatTails.get(chatId) ?? Promise.resolve();
    let runTask!: Promise<void>;
    runTask = prev
      .then(async () => {
        if (this.stopped || gen !== this.generation || signal?.aborted) {
          return;
        }
        const acquired = await this.acquireSlot(gen, signal);
        if (!acquired) {
          return;
        }
        try {
          if (this.stopped || gen !== this.generation || signal?.aborted) {
            return;
          }
          await task();
        } catch (err) {
          if (!this.stopped && gen === this.generation && !signal?.aborted) {
            try {
              this.onError?.(err);
            } catch {
              // Never allow an error hook to reject the per-chat chain.
            }
          }
        } finally {
          this.releaseSlot();
        }
      })
      .finally(() => {
        this.pendingCount -= 1;
        this.notifyBackpressureWaiter();
        if (this.chatTails.get(chatId) === runTask) {
          this.chatTails.delete(chatId);
        }
        this.trackedTasks.delete(runTask);
      });

    this.chatTails.set(chatId, runTask);
    this.trackedTasks.add(runTask);
  }

  /**
   * Cancel all queued tasks and wake any blocked enqueue/concurrency waiters.
   * Already-running tasks continue until they finish or observe their AbortSignal.
   */
  cancel(): void {
    this.stopped = true;
    this.generation += 1;

    while (this.concurrencyWaiters.length > 0) {
      this.concurrencyWaiters.shift()?.();
    }
    while (this.backpressureWaiters.length > 0) {
      this.backpressureWaiters.shift()?.();
    }
  }

  /**
   * Wait for all tracked tasks to settle, optionally bounded by `timeoutMs`.
   */
  async drain(timeoutMs?: number): Promise<void> {
    if (this.trackedTasks.size === 0) {
      return;
    }
    if (timeoutMs !== undefined && timeoutMs <= 0) {
      return;
    }

    const allSettled = Promise.allSettled([...this.trackedTasks]).then(() => undefined);
    if (timeoutMs === undefined) {
      await allSettled;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        allSettled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private acquireSlot(gen: number, signal?: AbortSignal): Promise<boolean> {
    if (this.stopped || gen !== this.generation || signal?.aborted) {
      return Promise.resolve(false);
    }
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (acquired: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(acquired);
      };

      const onAbort = () => {
        const idx = this.concurrencyWaiters.indexOf(grant);
        if (idx !== -1) {
          this.concurrencyWaiters.splice(idx, 1);
        }
        finish(false);
      };

      const grant = () => {
        if (this.stopped || gen !== this.generation || signal?.aborted) {
          finish(false);
          this.grantNextSlot();
          return;
        }
        this.activeCount += 1;
        finish(true);
      };

      this.concurrencyWaiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.grantNextSlot();
  }

  private grantNextSlot(): void {
    if (this.activeCount >= this.maxConcurrency) {
      return;
    }
    const next = this.concurrencyWaiters.shift();
    if (next) {
      next();
    }
  }

  private waitForBackpressureSlot(signal?: AbortSignal): Promise<void> {
    if (this.stopped || signal?.aborted || this.pendingCount < this.maxPendingTasks) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };

      const onAbort = () => {
        const idx = this.backpressureWaiters.indexOf(wake);
        if (idx !== -1) {
          this.backpressureWaiters.splice(idx, 1);
        }
        finish();
      };

      const wake = () => {
        finish();
      };

      this.backpressureWaiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private notifyBackpressureWaiter(): void {
    if (this.pendingCount >= this.maxPendingTasks) {
      return;
    }
    const waiter = this.backpressureWaiters.shift();
    if (waiter) {
      waiter();
    }
  }
}
