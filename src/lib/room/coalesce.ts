/**
 * Runs an async task on request, coalescing bursts: at most one run in flight
 * plus one queued. Any number of requests made while a run is in flight
 * collapse into a single follow-up run, which starts after the current one
 * settles. Runs never overlap, so results come back in the order the runs
 * started, and a run started later always sees state at least as new as an
 * earlier one: an older snapshot can never be delivered after a newer one.
 *
 * `debounceMs` holds the first run of a burst back briefly, so the two or
 * three Realtime events one RPC produces (the room's activity bump plus the
 * row it changed) cost one fetch rather than two.
 */
export interface CoalescedRunner {
  /** Ask for a run. Resolves when a run that started after this request has settled. */
  request(): Promise<void>;
  /** Stop: pending and queued runs are dropped, later requests are ignored. */
  cancel(): void;
  /** For tests: is a run in flight or waiting? */
  readonly busy: boolean;
}

export interface CoalesceOptions {
  debounceMs?: number;
  /** Injected for tests. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export function createCoalescedRunner(
  task: () => Promise<void>,
  options: CoalesceOptions = {},
): CoalescedRunner {
  const debounceMs = options.debounceMs ?? 0;
  const set = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = options.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let cancelled = false;
  let running = false;
  let timer: unknown = null;
  // Waiters for the next run to start (they asked during a run or a debounce).
  const nextWaiters: (() => void)[] = [];

  const start = () => {
    timer = null;
    if (cancelled) return flush(nextWaiters.splice(0));
    running = true;
    const waiters = nextWaiters.splice(0);
    let done: Promise<void>;
    try {
      done = Promise.resolve(task());
    } catch (e) {
      done = Promise.reject(e);
    }
    done
      .catch(() => {
        /* the task reports its own errors; a failure must not stall the queue */
      })
      .finally(() => {
        running = false;
        flush(waiters);
        if (nextWaiters.length > 0 && !cancelled) start();
        else if (cancelled) flush(nextWaiters.splice(0));
      });
  };

  const flush = (waiters: (() => void)[]) => {
    for (const w of waiters) w();
  };

  return {
    request() {
      if (cancelled) return Promise.resolve();
      return new Promise<void>((resolve) => {
        nextWaiters.push(resolve);
        if (running || timer !== null) return; // queued behind the run, or the debounce
        if (debounceMs > 0) timer = set(start, debounceMs);
        else start();
      });
    },
    cancel() {
      cancelled = true;
      if (timer !== null) {
        clear(timer);
        timer = null;
      }
      // A run in flight flushes everyone when it settles (see `finally` above).
      if (!running) flush(nextWaiters.splice(0));
    },
    get busy() {
      return running || timer !== null;
    },
  };
}
