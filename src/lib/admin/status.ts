/**
 * Status page data: quota today, the worker, catalogue totals, live rooms. Server-only.
 *
 * The worker runs as its own PM2 process (ENCORE_WORKER_NAME, default `encore-worker`),
 * maybe not at all, or not under PM2. Its state is read from PM2's pid file and its log
 * file under ~/.pm2 (or PM2_HOME; same user, this computer), so nothing here talks to
 * the PM2 daemon or reads another process's environment. No PM2 directory at all means
 * the worker's state is unknown here, not that it is stopped.
 */
import "server-only";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LIMITS } from "../youtube/handlers";
import { nextPacificMidnight, pacificDay } from "../youtube/sync";
import { ROOM_IDLE_MS } from "../youtube/supabase-store";
import { AdminActionError } from "./action";
import { ADMIN_UNITS_BUDGET } from "./youtube";
import type { CatalogueTotals, LiveRoom, StatusReport, UsageStatus, WorkerStatus } from "./types";

type Row = Record<string, unknown>;

export const DEFAULT_WORKER_NAME = "encore-worker";

/** ENCORE_WORKER_NAME, the worker's PM2 process name; anything odd falls back to the default. */
export function workerName(env: Record<string, string | undefined> = process.env): string {
  const v = env.ENCORE_WORKER_NAME?.trim();
  // It becomes part of file names under PM2_HOME: no separators, no dot-dot.
  return v && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v) && !v.includes("..")
    ? v
    : DEFAULT_WORKER_NAME;
}

export async function usageStatus(db: SupabaseClient, now = new Date()): Promise<UsageStatus> {
  const day = pacificDay(now);
  const { data, error } = await db.from("api_usage").select("kind, count").eq("day", day);
  if (error) throw new Error(`api_usage: ${error.message}`);
  const get = (k: string) =>
    Number(((data ?? []) as Row[]).find((r) => r.kind === k)?.count ?? 0) || 0;
  return {
    day,
    units: get("units"),
    unitsBudget: ADMIN_UNITS_BUDGET,
    unitsGoogleLimit: 10_000,
    searches: get("search"),
    searchStop: LIMITS.searchBucketStop,
    searchGoogleLimit: 100,
    resetsAt: nextPacificMidnight(now).toISOString(),
  };
}

async function tail(path: string, bytes = 4096): Promise<string[]> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n").filter(Boolean);
    if (start > 0) lines.shift(); // probably cut mid-line
    return lines.slice(-6).map((l) => l.slice(0, 300));
  } finally {
    await fh.close();
  }
}

export async function workerStatus(
  db: SupabaseClient,
  pm2Home = process.env.PM2_HOME ?? join(homedir(), ".pm2"),
  name = workerName(),
): Promise<WorkerStatus> {
  let pid: number | null = null;
  let pm2: WorkerStatus["pm2"] = "no_pm2";
  try {
    const files = (await readdir(join(pm2Home, "pids"))).filter(
      (f) => f.startsWith(`${name}-`) && f.endsWith(".pid"),
    );
    pm2 = files.length ? "stopped" : "not_registered";
    for (const f of files) {
      const n = Number((await readFile(join(pm2Home, "pids", f), "utf8")).trim());
      if (!Number.isInteger(n) || n <= 0) continue;
      try {
        process.kill(n, 0);
        pid = n;
        pm2 = "running";
        break;
      } catch {
        /* not alive */
      }
    }
  } catch {
    /* no pids directory: PM2 never ran a process here, so "no_pm2" */
  }
  let logUpdatedAt: string | null = null;
  let lastLines: string[] = [];
  const log = join(pm2Home, "logs", `${name}-out.log`);
  try {
    logUpdatedAt = (await stat(log)).mtime.toISOString();
    lastLines = await tail(log);
  } catch {
    /* no log yet */
  }
  const { data } = await db
    .from("sync_state")
    .select("updated_at")
    .order("updated_at", { ascending: false })
    .limit(1);
  const lastCatalogueWrite = ((data ?? []) as Row[])[0]?.updated_at;
  return {
    name,
    pm2,
    pid,
    logUpdatedAt,
    lastLines,
    lastCatalogueWrite: typeof lastCatalogueWrite === "string" ? lastCatalogueWrite : null,
  };
}

async function count(db: SupabaseClient, table: string, eq?: [string, unknown]): Promise<number> {
  const base = db.from(table).select("*", { count: "exact", head: true });
  const { count: n, error } = await (eq ? base.eq(eq[0], eq[1]) : base);
  if (error) throw new Error(`${table} count: ${error.message}`);
  return n ?? 0;
}

export async function catalogueTotals(db: SupabaseClient): Promise<CatalogueTotals> {
  const [videos, playable, hidden, locked, manual, channels, syncedChannels] = await Promise.all([
    count(db, "catalogue_videos"),
    count(db, "catalogue_videos", ["embeddable", true]),
    count(db, "catalogue_videos", ["hidden", true]),
    count(db, "catalogue_videos", ["locked", true]),
    count(db, "catalogue_videos", ["source", "manual"]),
    count(db, "channels"),
    count(db, "sync_state"),
  ]);
  return { videos, playable, hidden, locked, manual, channels, syncedChannels };
}

export async function liveRooms(db: SupabaseClient, now = new Date()): Promise<LiveRoom[]> {
  const since = new Date(now.getTime() - ROOM_IDLE_MS).toISOString();
  const { data, error } = await db
    .from("rooms")
    .select("id, code, theme_id, status, created_at, last_activity_at, current_item_id")
    .in("status", ["lobby", "open"])
    .gt("last_activity_at", since)
    .order("last_activity_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(`rooms: ${error.message}`);
  const rooms = (data ?? []) as Row[];
  if (!rooms.length) return [];
  const ids = rooms.map((r) => String(r.id));
  const [people, queue] = await Promise.all([
    // People in the room: not the TV's own row, not guests the host removed.
    db
      .from("participants")
      .select("room_id")
      .in("room_id", ids)
      .neq("role", "tv")
      .is("removed_at", null),
    db.from("queue_items").select("room_id").in("room_id", ids).eq("status", "queued"),
  ]);
  if (people.error) throw new Error(`participants: ${people.error.message}`);
  if (queue.error) throw new Error(`queue_items: ${queue.error.message}`);
  const tally = (rows: Row[] | null) => {
    const m = new Map<string, number>();
    for (const r of rows ?? []) m.set(String(r.room_id), (m.get(String(r.room_id)) ?? 0) + 1);
    return m;
  };
  const p = tally(people.data as Row[]);
  const q = tally(queue.data as Row[]);
  return rooms.map((r) => ({
    id: String(r.id),
    code: String(r.code),
    themeId: String(r.theme_id),
    status: String(r.status),
    createdAt: String(r.created_at),
    lastActivityAt: String(r.last_activity_at),
    participants: p.get(String(r.id)) ?? 0,
    waiting: q.get(String(r.id)) ?? 0,
    playing: r.current_item_id !== null,
  }));
}

/** End a room as its host would (admin_end_room: atomic; ending an ended room is a no-op). */
export async function endRoom(db: SupabaseClient, roomId: string): Promise<void> {
  const { error } = await db.rpc("admin_end_room", { p_room_id: roomId });
  if (error?.message === "room_not_found")
    throw new AdminActionError("That room no longer exists.");
  if (error) throw new Error(`admin_end_room: ${error.message}`);
}

export async function statusReport(db: SupabaseClient): Promise<StatusReport> {
  const [usage, worker, totals, rooms] = await Promise.all([
    usageStatus(db),
    workerStatus(db),
    catalogueTotals(db),
    liveRooms(db),
  ]);
  return { usage, worker, totals, rooms };
}
