// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCoalescedRunner } from "./coalesce";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createCoalescedRunner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs at once when idle", async () => {
    const task = vi.fn(async () => {});
    const runner = createCoalescedRunner(task);
    await runner.request();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("collapses a burst during a run into exactly one follow-up run", async () => {
    const runs: ReturnType<typeof deferred>[] = [];
    const task = vi.fn(() => {
      const d = deferred();
      runs.push(d);
      return d.promise;
    });
    const runner = createCoalescedRunner(task);
    const first = runner.request();
    const burst = [runner.request(), runner.request(), runner.request(), runner.request()];
    expect(task).toHaveBeenCalledTimes(1);

    runs[0].resolve();
    await first;
    await tick();
    expect(task).toHaveBeenCalledTimes(2); // one queued run, not four

    runs[1].resolve();
    await Promise.all(burst);
    await tick();
    expect(task).toHaveBeenCalledTimes(2);
    expect(runner.busy).toBe(false);
  });

  it("never overlaps runs, so results land in start order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    let n = 0;
    const runner = createCoalescedRunner(async () => {
      const mine = ++n;
      active++;
      maxActive = Math.max(maxActive, active);
      // Later runs answer faster: overlap would reorder them.
      await new Promise((r) => setTimeout(r, mine === 1 ? 20 : 1));
      order.push(mine);
      active--;
    });
    const all: Promise<void>[] = [];
    for (let i = 0; i < 6; i++) {
      all.push(runner.request());
      await new Promise((r) => setTimeout(r, 2));
    }
    await Promise.all(all);
    expect(maxActive).toBe(1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("keeps going after a failed run", async () => {
    let calls = 0;
    const runner = createCoalescedRunner(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
    });
    await runner.request();
    await runner.request();
    expect(calls).toBe(2);
  });

  it("debounces the start of a burst", async () => {
    vi.useFakeTimers();
    const task = vi.fn(async () => {});
    const runner = createCoalescedRunner(task, { debounceMs: 40 });
    void runner.request();
    void runner.request();
    void runner.request();
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(39);
    expect(task).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("cancel drops queued work and resolves waiters", async () => {
    const d = deferred();
    const task = vi.fn(() => d.promise);
    const runner = createCoalescedRunner(task);
    const a = runner.request();
    const b = runner.request(); // queued
    runner.cancel();
    d.resolve();
    await Promise.all([a, b]);
    await tick();
    expect(task).toHaveBeenCalledTimes(1);
    await runner.request(); // ignored after cancel
    expect(task).toHaveBeenCalledTimes(1);
  });
});
