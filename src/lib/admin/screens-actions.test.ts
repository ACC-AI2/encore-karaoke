/**
 * Trusted screen actions with a faked Supabase client: the session guard, the user id
 * coming only from the verified access token (never from the page), label checks,
 * list, revoke, and "not migrated" before migration 14.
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

type Call = { table: string; ops: [string, ...unknown[]][] };
const calls: Call[] = [];
let answer: (c: Call) => {
  data?: unknown;
  error?: { message: string; code?: string } | null;
} = () => ({ data: [] });
const fakeDb = {
  from(table: string) {
    const call: Call = { table, ops: [] };
    calls.push(call);
    const b: Record<string, unknown> = {};
    for (const op of [
      "select",
      "upsert",
      "update",
      "eq",
      "is",
      "order",
      "limit",
      "maybeSingle",
      "abortSignal",
    ])
      b[op] = (...args: unknown[]) =>
        op === "abortSignal" ? b : (call.ops.push([op, ...args]), b);
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: null, error: null, ...answer(call) }).then(res, rej);
    return b;
  },
};
const TOKENS: Record<string, string> = { ["t".repeat(40)]: "11111111-1111-4111-8111-111111111111" };
vi.mock("../supabase/admin", () => ({
  getAdminClient: () => fakeDb,
  verifyAccessToken: async (_db: unknown, token: string) => TOKENS[token] ?? null,
}));

const SECRET = "s".repeat(64);
const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const screens = await import("./actions/screens");

const GOOD = "t".repeat(40);
const USER = TOKENS[GOOD];
const ROW = {
  user_id: USER,
  label: "Living room TV",
  created_at: "2026-11-29T12:00:00Z",
  created_by: "admin",
  revoked_at: null,
  updated_at: "2026-11-29T12:00:00Z",
};
const signIn = () => jar.set(SESSION_COOKIE, admin.token());

beforeEach(() => {
  jar.clear();
  calls.length = 0;
  answer = () => ({ data: [] });
  refresh.mockClear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});

describe("trusted screen actions", () => {
  it("refuse without a session, before any database call", async () => {
    for (const fn of [
      () => screens.trustThisScreen({ accessToken: GOOD, label: "TV" }),
      () => screens.checkThisScreen({ accessToken: GOOD }),
      () => screens.listTrustedScreens(),
      () => screens.revokeTrustedScreen({ userId: USER }),
    ])
      expect(await fn()).toMatchObject({ ok: false, code: "signed_out" });
    expect(calls).toEqual([]);
  });

  it("trustThisScreen: the user comes from the verified token; label cleaned", async () => {
    signIn();
    answer = () => ({ data: [ROW] });
    const r = await screens.trustThisScreen({ accessToken: GOOD, label: "  Living   room TV " });
    expect(r).toEqual({
      ok: true,
      data: {
        userId: USER,
        label: "Living room TV",
        createdAt: ROW.created_at,
        createdBy: "admin",
        revokedAt: null,
        updatedAt: ROW.updated_at,
      },
    });
    expect(calls[0].table).toBe("trusted_tv_devices");
    expect(calls[0].ops[0]).toEqual([
      "upsert",
      { user_id: USER, label: "Living room TV", created_by: "admin", revoked_at: null },
      { onConflict: "user_id" },
    ]);
    expect(refresh).toHaveBeenCalled();
  });

  it("a client-sent user id is ignored; a bad token or label refuses", async () => {
    signIn();
    answer = () => ({ data: [ROW] });
    await screens.trustThisScreen({
      accessToken: GOOD,
      label: "TV",
      userId: "22222222-2222-4222-8222-222222222222",
    });
    expect((calls[0].ops[0][1] as { user_id: string }).user_id).toBe(USER);
    calls.length = 0;
    expect(
      await screens.trustThisScreen({ accessToken: "x".repeat(40), label: "TV" }),
    ).toMatchObject({
      ok: false,
      code: "failed",
      error: expect.stringMatching(/session isn't valid/),
    });
    expect(await screens.trustThisScreen({ accessToken: GOOD, label: "   " })).toMatchObject({
      ok: false,
      code: "failed",
    });
    expect(await screens.trustThisScreen({ accessToken: GOOD, label: "a\u0007b" })).toMatchObject({
      ok: false,
    });
    expect(await screens.trustThisScreen({ accessToken: "short", label: "TV" })).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(calls).toEqual([]);
  });

  it("checkThisScreen, listTrustedScreens, revokeTrustedScreen", async () => {
    signIn();
    answer = () => ({ data: { label: "Living room TV", revoked_at: null } });
    expect(await screens.checkThisScreen({ accessToken: GOOD })).toEqual({
      ok: true,
      data: { userId: USER, trusted: true, label: "Living room TV" },
    });
    answer = () => ({
      data: [
        {
          ...ROW,
          revoked_at: "2026-11-29T13:00:00Z",
          user_id: "33333333-3333-4333-8333-333333333333",
        },
        ROW,
      ],
    });
    const list = await screens.listTrustedScreens();
    expect(list).toMatchObject({ ok: true, data: { state: "ok" } });
    const rows = (list as { data: { data: { revokedAt: string | null }[] } }).data.data;
    expect(rows.map((x) => x.revokedAt === null)).toEqual([true, false]); // allowed first
    calls.length = 0;
    answer = () => ({ data: [{ user_id: USER }] });
    expect(await screens.revokeTrustedScreen({ userId: USER })).toEqual({
      ok: true,
      data: { revoked: true },
    });
    expect(calls[0].ops).toEqual(
      expect.arrayContaining([
        ["eq", "user_id", USER],
        ["is", "revoked_at", null],
      ]),
    );
    expect(await screens.revokeTrustedScreen({ userId: "nope" })).toMatchObject({
      ok: false,
      code: "invalid",
    });
  });

  it("before migration 14", async () => {
    signIn();
    answer = () => ({
      error: {
        code: "PGRST205",
        message: "Could not find the table 'public.trusted_tv_devices' in the schema cache",
      },
    });
    expect(await screens.listTrustedScreens()).toEqual({
      ok: true,
      data: { state: "not_migrated" },
    });
    expect(await screens.trustThisScreen({ accessToken: GOOD, label: "TV" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/migration 14/),
    });
  });
});
