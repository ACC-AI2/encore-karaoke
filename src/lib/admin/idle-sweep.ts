/**
 * The worker's hourly sweep of idle rooms: admin_sweep_idle_rooms (migration
 * 0015, service_role only) ends every room idle past the 12-hour rule, so a party
 * nobody closed doesn't stay open (and joinable) for days. The same rule the
 * room RPCs apply lazily; this makes it happen without anyone touching the room.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export const IDLE_SWEEP_INTERVAL_MS = 60 * 60_000;
const SWEEP_TIMEOUT_MS = 30_000;

/** Ends idle rooms; resolves with how many. Rejects with a plain message. */
export async function sweepIdleRooms(db: SupabaseClient, limit = 1000): Promise<number> {
  const r = await db
    .rpc("admin_sweep_idle_rooms", { p_limit: limit })
    .abortSignal(AbortSignal.timeout(SWEEP_TIMEOUT_MS));
  if (r.error) throw new Error(`admin_sweep_idle_rooms: ${r.error.message}`);
  const n = Number(r.data);
  if (!Number.isInteger(n) || n < 0) throw new Error("admin_sweep_idle_rooms: not a count");
  return n;
}

/** Sweep now and then every hour until `signal` aborts. Failures are logged, never fatal. */
export async function runIdleSweepLoop(opts: {
  db: SupabaseClient;
  signal: AbortSignal;
  log: (line: string) => void;
  intervalMs?: number;
  sweep?: (db: SupabaseClient) => Promise<number>;
}): Promise<void> {
  const sweep = opts.sweep ?? sweepIdleRooms;
  const interval = opts.intervalMs ?? IDLE_SWEEP_INTERVAL_MS;
  while (!opts.signal.aborted) {
    try {
      const n = await sweep(opts.db);
      if (n > 0) opts.log(`idle sweep: ended ${n} room(s) idle past 12 hours`);
    } catch (e) {
      opts.log(
        `idle sweep failed (next try in an hour): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, interval);
      opts.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }
}
