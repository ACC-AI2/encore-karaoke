// @vitest-environment node
import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { liveRooms, workerName, workerStatus } = await import("./status");

type Row = Record<string, unknown>;

/** A tiny PostgREST stand-in: applies select filters to in-memory tables. */
function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let limit = Infinity;
      const q = {
        select: () => q,
        in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
        is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
        gt: (c: string, v: string) => (filters.push((r) => String(r[c]) > v), q),
        order: () => q,
        limit: (n: number) => ((limit = n), q),
        then: (res: (v: unknown) => unknown) =>
          Promise.resolve({
            data: (tables[table] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, limit),
            error: null,
          }).then(res),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

describe("liveRooms", () => {
  it("counts the people present: not the TV's row, not removed guests", async () => {
    const now = new Date("2026-11-29T12:00:00Z");
    const room = {
      id: "r1",
      code: "ABCD",
      theme_id: "christmas",
      status: "open",
      created_at: "2026-11-29T10:00:00Z",
      last_activity_at: "2026-11-29T11:59:00Z",
      current_item_id: null,
    };
    const p = (id: string, role: string, removed_at: string | null = null) => ({
      id,
      room_id: "r1",
      role,
      removed_at,
    });
    const db = fakeDb({
      rooms: [room],
      participants: [
        p("tv", "tv"),
        p("host", "host"),
        p("nok", "guest"),
        p("ploy", "guest"),
        p("gone", "guest", "2026-11-29T11:00:00Z"),
      ],
      queue_items: [
        { room_id: "r1", status: "queued" },
        { room_id: "r1", status: "done" },
      ],
    });
    const [r] = await liveRooms(db, now);
    expect(r).toMatchObject({ code: "ABCD", participants: 3, waiting: 1, playing: false });
  });
});

describe("workerStatus", () => {
  const db = fakeDb({ sync_state: [] });
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
  async function pm2Home(pids: Record<string, string>): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "encore-pm2-"));
    dirs.push(home);
    await mkdir(join(home, "pids"));
    for (const [file, pid] of Object.entries(pids)) await writeFile(join(home, "pids", file), pid);
    return home;
  }

  it("without PM2 on this computer the state is unknown, not 'not running'", async () => {
    const home = join(tmpdir(), "encore-no-pm2-here");
    expect(await workerStatus(db, home)).toMatchObject({ pm2: "no_pm2", pid: null });
  });

  it("PM2 without the process: not registered; a dead pid: stopped; a live one: running", async () => {
    expect(await workerStatus(db, await pm2Home({}))).toMatchObject({ pm2: "not_registered" });
    const dead = await pm2Home({ "encore-worker-0.pid": "999999999" });
    expect(await workerStatus(db, dead)).toMatchObject({ pm2: "stopped", pid: null });
    const live = await pm2Home({ "encore-worker-0.pid": String(process.pid) });
    expect(await workerStatus(db, live)).toMatchObject({
      name: "encore-worker",
      pm2: "running",
      pid: process.pid,
    });
  });

  it("looks for ENCORE_WORKER_NAME's process", async () => {
    const home = await pm2Home({ "karaoke-worker-3.pid": String(process.pid) });
    expect(await workerStatus(db, home)).toMatchObject({ pm2: "not_registered" });
    expect(await workerStatus(db, home, "karaoke-worker")).toMatchObject({
      name: "karaoke-worker",
      pm2: "running",
    });
  });

  it("ENCORE_WORKER_NAME: default encore-worker; anything path-like falls back", () => {
    expect(workerName({})).toBe("encore-worker");
    expect(workerName({ ENCORE_WORKER_NAME: " karaoke-worker " })).toBe("karaoke-worker");
    for (const bad of ["../etc", "a/b", "..", "", " ", "-x"])
      expect(workerName({ ENCORE_WORKER_NAME: bad }), bad).toBe("encore-worker");
  });
});
