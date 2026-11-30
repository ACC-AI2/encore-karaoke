// @vitest-environment node
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { runIdleSweepLoop, sweepIdleRooms } from "./idle-sweep";

function client(answer: { data?: unknown; error?: { message: string } | null }) {
  const calls: { fn: string; args: unknown; signal?: AbortSignal }[] = [];
  const db = {
    rpc(fn: string, args: unknown) {
      const call: (typeof calls)[number] = { fn, args };
      calls.push(call);
      const b = {
        abortSignal(s: AbortSignal) {
          call.signal = s;
          return b;
        },
        then: (res: (v: unknown) => unknown) =>
          Promise.resolve({ data: null, error: null, ...answer }).then(res),
      };
      return b;
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

describe("the idle-room sweep", () => {
  it("calls admin_sweep_idle_rooms with a limit and a timeout; returns the count", async () => {
    const c = client({ data: 3 });
    expect(await sweepIdleRooms(c.db)).toBe(3);
    expect(c.calls[0]).toMatchObject({ fn: "admin_sweep_idle_rooms", args: { p_limit: 1000 } });
    expect(c.calls[0].signal).toBeInstanceOf(AbortSignal);
    await expect(
      sweepIdleRooms(client({ error: { message: "permission denied" } }).db),
    ).rejects.toThrow(/admin_sweep_idle_rooms: permission denied/);
    await expect(sweepIdleRooms(client({ data: "x" }).db)).rejects.toThrow(/not a count/);
  });

  it("the loop sweeps at once, then each interval; a failure is a log line; stops on abort", async () => {
    const stop = new AbortController();
    const lines: string[] = [];
    let n = 0;
    const loop = runIdleSweepLoop({
      db: {} as SupabaseClient,
      signal: stop.signal,
      log: (l) => lines.push(l),
      intervalMs: 10,
      sweep: async () => {
        n++;
        if (n === 2) throw new Error("blip");
        if (n >= 3) stop.abort();
        return n === 1 ? 2 : 0;
      },
    });
    await loop;
    expect(n).toBe(3);
    expect(lines).toEqual([
      "idle sweep: ended 2 room(s) idle past 12 hours",
      "idle sweep failed (next try in an hour): blip",
    ]);
  });
});
