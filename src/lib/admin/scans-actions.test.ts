/**
 * The library scan admin actions with a faked Supabase client: the session guard, the
 * exact table calls, "scan now" twice being one request, and "not migrated" before
 * migration 14. actions/guard.test.ts covers the session guard on these exports too.
 * It lives here, not in actions/, because guard.test.ts imports every ./*.ts there.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testAdminSession } from "../../test/admin-session";

vi.mock("server-only", () => ({}));

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: () => {},
  }),
  headers: async () => new Headers({ "x-forwarded-for": "192.168.1.20" }),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
}));
const refresh = vi.fn();
vi.mock("next/cache", () => ({ refresh: () => refresh() }));

type Answer = { data?: unknown; error?: { message: string; code?: string } | null; count?: number };
type Call = { table: string; ops: [string, ...unknown[]][] };
const calls: Call[] = [];
let answer: (c: Call) => Answer = () => ({ data: [] });
const fakeDb = {
  from(table: string) {
    const call: Call = { table, ops: [] };
    calls.push(call);
    const b: Record<string, unknown> = {};
    for (const op of ["select", "insert", "update", "eq", "neq", "order", "limit", "abortSignal"])
      b[op] = (...args: unknown[]) =>
        op === "abortSignal" ? b : (call.ops.push([op, ...args]), b);
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: null, error: null, ...answer(call) }).then(res, rej);
    return b;
  },
};
const getAdminClient = vi.fn((): unknown => fakeDb);
vi.mock("../supabase/admin", () => ({ getAdminClient: () => getAdminClient() }));

const SECRET = "s".repeat(64);

const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const scans = await import("./actions/scans");

const ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  requested_by: "admin",
  requested_at: "2026-11-29T12:00:00Z",
  started_at: "2026-11-29T12:00:30Z",
  finished_at: "2026-11-29T12:01:00Z",
  status: "done",
  summary: { complete: true, added: 3, problems: [], problemCount: 0 },
  cursor: null,
  heartbeat_at: "2026-11-29T12:01:00Z",
};
const MISSING = {
  error: {
    code: "PGRST205",
    message: "Could not find the table 'public.library_scans' in the schema cache",
  },
};

const signIn = () => jar.set(SESSION_COOKIE, admin.token());

beforeEach(() => {
  jar.clear();
  calls.length = 0;
  answer = () => ({ data: [] });
  refresh.mockClear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});

describe("library scan actions", () => {
  it("refuse without a session, before any database call", async () => {
    for (const fn of [
      scans.requestLibraryScan,
      scans.getLibraryScans,
      scans.getLibraryFileCounts,
    ]) {
      expect(await fn()).toMatchObject({ ok: false, code: "signed_out" });
    }
    expect(calls).toEqual([]);
  });

  it("requestLibraryScan inserts a requested row; a second one reuses the waiting scan", async () => {
    signIn();
    answer = () => ({
      data: [{ ...ROW, status: "requested", started_at: null, finished_at: null, summary: {} }],
    });
    const first = await scans.requestLibraryScan();
    expect(first).toMatchObject({
      ok: true,
      data: { requested: true, scan: { id: ROW.id, status: "requested" } },
    });
    expect(calls[0]).toMatchObject({ table: "library_scans" });
    expect(calls[0].ops[0]).toEqual(["insert", { requested_by: "admin" }]);
    expect(refresh).toHaveBeenCalled();

    calls.length = 0;
    answer = (c) =>
      c.ops[0][0] === "insert"
        ? { error: { message: "duplicate key value violates unique constraint", code: "23505" } }
        : { data: [{ ...ROW, status: "requested", finished_at: null }] };
    expect(await scans.requestLibraryScan()).toMatchObject({
      ok: true,
      data: { requested: false, scan: { status: "requested" } },
    });
  });

  it("getLibraryScans: newest first, limit checked", async () => {
    signIn();
    answer = () => ({ data: [ROW] });
    const r = await scans.getLibraryScans({ limit: 5 });
    expect(r).toMatchObject({
      ok: true,
      data: {
        state: "ok",
        data: [{ id: ROW.id, status: "done", summary: { complete: true, added: 3 } }],
      },
    });
    expect(calls[0].ops).toEqual(
      expect.arrayContaining([
        ["order", "requested_at", { ascending: false }],
        ["limit", 5],
      ]),
    );
    expect(await scans.getLibraryScans()).toMatchObject({ ok: true });
    expect(calls.at(-1)!.ops).toContainEqual(["limit", 20]);
    expect(await scans.getLibraryScans({ limit: 0 })).toMatchObject({ ok: false, code: "invalid" });
    expect(await scans.getLibraryScans({ limit: 500 })).toMatchObject({
      ok: false,
      code: "invalid",
    });
  });

  it("getLibraryFileCounts: by status, and in all", async () => {
    signIn();
    const counts: Record<string, number> = { ok: 41, missing: 2, error: 1 };
    answer = (c) => ({
      count: counts[(c.ops.find((o) => o[0] === "eq") as [string, string, string])[2]],
    });
    expect(await scans.getLibraryFileCounts()).toEqual({
      ok: true,
      data: { state: "ok", data: { ok: 41, missing: 2, error: 1, total: 44 } },
    });
    expect(calls.map((c) => c.table)).toEqual(["library_files", "library_files", "library_files"]);
  });

  it("before migration 14: reads say not_migrated, the request says so plainly", async () => {
    signIn();
    answer = () => MISSING;
    expect(await scans.getLibraryScans()).toEqual({ ok: true, data: { state: "not_migrated" } });
    expect(await scans.getLibraryFileCounts()).toEqual({
      ok: true,
      data: { state: "not_migrated" },
    });
    expect(await scans.requestLibraryScan()).toMatchObject({
      ok: false,
      code: "failed",
      error: expect.stringMatching(/migration 14/),
    });
  });

  it("other database errors stay in the server log", async () => {
    signIn();
    answer = () => ({ error: { message: "connection reset" } });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await scans.getLibraryScans();
    expect(r).toMatchObject({ ok: false, code: "failed" });
    expect(JSON.stringify(r)).not.toMatch(/connection reset/);
    spy.mockRestore();
  });
});
