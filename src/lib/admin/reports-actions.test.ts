/**
 * The song-report admin actions with a faked Supabase client: the session guard on
 * every export, input validation before any database call, the exact RPC calls, the
 * row mapping, and the error mapping (including the migration not being applied).
 * actions/guard.test.ts covers these exports too; this is the reports-specific detail.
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

type RpcAnswer = {
  data: unknown;
  error: null | { message: string; code?: string; details?: string };
};
const calls: { fn: string; args: unknown }[] = [];
let answers: Record<string, RpcAnswer> = {};
const fakeDb = {
  rpc: async (fn: string, args?: unknown) => {
    calls.push({ fn, args });
    const a = answers[fn];
    if (!a) throw new Error(`unexpected rpc ${fn}`);
    return a;
  },
};
const getAdminClient = vi.fn((): unknown => fakeDb);
vi.mock("../supabase/admin", () => ({ getAdminClient: () => getAdminClient() }));

const SECRET = "s".repeat(64);

const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const reports = await import("./actions/reports");

const V1 = "abcdefghijk";
const V2 = "bcdefghijkl";

const ROW = {
  video_id: V1,
  song: "Last Christmas",
  artist: "Wham!",
  raw_title: "Wham! - Last Christmas (Karaoke Version)",
  channel_id: "UCabcdefghijklmnopqrstuv",
  channel_title: "Sing King",
  thumbnail_url: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
  duration_seconds: 262,
  hidden: false,
  embeddable: true,
  report_count: 4,
  reasons: { advert: 3, wrong_song: "1" },
  notes: [
    { reason: "advert", note: "  Two minutes of car advert first  ", at: "2026-11-28T20:00:00Z" },
    { reason: "made_up_reason", note: "odd", at: "2026-11-28T19:00:00Z" },
    { reason: "wrong_song", note: "   ", at: "2026-11-28T18:00:00Z" },
  ],
  first_reported_at: "2026-11-27T10:00:00Z",
  last_reported_at: "2026-11-28T20:00:00Z",
  total_count: 140,
};
const MISSING_FN = {
  data: null,
  error: {
    code: "PGRST202",
    message:
      "Could not find the function public.admin_list_song_reports(p_limit, p_offset, p_state)",
  },
};

/** Every action with an input that passes validation. */
const VALID: [string, (i: unknown) => Promise<unknown>, unknown][] = [
  ["getSongReports", reports.getSongReports, { state: "open", page: 1 }],
  ["getSongReportCounts", reports.getSongReportCounts as never, undefined],
  ["resolveSongReports", reports.resolveSongReports, { videoIds: [V1], action: "hide" }],
];

const signIn = () => jar.set(SESSION_COOKIE, admin.token());

beforeEach(() => {
  jar.clear();
  calls.length = 0;
  answers = {};
  refresh.mockClear();
  getAdminClient.mockClear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});

describe("the session guard", () => {
  it("covers every export of reports.ts", () => {
    const exported = Object.entries(reports)
      .filter(([, v]) => typeof v === "function")
      .map(([k]) => k)
      .sort();
    expect(exported).toEqual(VALID.map(([n]) => n).sort());
  });

  it.each(VALID)(
    "%s refuses without a session and never reaches the database",
    async (_n, fn, input) => {
      expect(await fn(input)).toEqual({ ok: false, code: "signed_out", error: expect.any(String) });
      jar.set(SESSION_COOKIE, "not-a-token");
      expect(await fn(input)).toMatchObject({ ok: false, code: "signed_out" });
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  it.each(VALID)("%s says not_configured without Supabase keys", async (_n, fn, input) => {
    signIn();
    getAdminClient.mockReturnValueOnce(null);
    expect(await fn(input)).toMatchObject({ ok: false, code: "not_configured" });
  });
});

describe("input validation happens before any database call", () => {
  const BAD: [string, (i: unknown) => Promise<unknown>, unknown][] = [
    ["list: unknown state", reports.getSongReports, { state: "banned" }],
    ["list: page 0", reports.getSongReports, { state: "open", page: 0 }],
    ["list: page not a number", reports.getSongReports, { state: "open", page: "2" }],
    ["list: page over 1000", reports.getSongReports, { page: 1001 }],
    ["resolve: nothing", reports.resolveSongReports, undefined],
    ["resolve: no ids", reports.resolveSongReports, { videoIds: [], action: "hide" }],
    [
      "resolve: not a video id",
      reports.resolveSongReports,
      { videoIds: ["x'; --"], action: "hide" },
    ],
    ["resolve: repeated", reports.resolveSongReports, { videoIds: [V1, V1], action: "dismiss" }],
    ["resolve: unknown action", reports.resolveSongReports, { videoIds: [V1], action: "delete" }],
    ["resolve: no action", reports.resolveSongReports, { videoIds: [V1] }],
    [
      "resolve: over 200",
      reports.resolveSongReports,
      {
        videoIds: Array.from({ length: 201 }, (_, i) => `v${String(i).padStart(10, "0")}`),
        action: "dismiss",
      },
    ],
  ];

  it.each(BAD)("%s", async (_n, fn, input) => {
    signIn();
    const r = await fn(input);
    expect(r).toEqual({ ok: false, code: "invalid", error: expect.any(String) });
    expect(calls).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a reported file (file: id) can be banned (hidden) like a video", async () => {
    signIn();
    answers.admin_resolve_song_reports = { data: 1, error: null };
    const r = await reports.resolveSongReports({
      videoIds: ["file:abcdefghijklmnop"],
      action: "hide",
    });
    expect(r).toMatchObject({ ok: true });
    const bad = await reports.resolveSongReports({ videoIds: ["file:x"], action: "hide" });
    expect(bad).toMatchObject({ ok: false, code: "invalid" });
  });

  it("200 ids is fine", async () => {
    signIn();
    answers.admin_resolve_song_reports = { data: 200, error: null };
    const ids = Array.from({ length: 200 }, (_, i) => `v${String(i).padStart(10, "0")}`);
    expect(await reports.resolveSongReports({ videoIds: ids, action: "dismiss" })).toMatchObject({
      ok: true,
    });
  });
});

describe("calls and mapping", () => {
  beforeEach(signIn);

  it("getSongReports calls the RPC with the state, 100 a page and the offset", async () => {
    answers.admin_list_song_reports = { data: [ROW], error: null };
    await reports.getSongReports({ state: "dismissed", page: 3 });
    await reports.getSongReports(undefined);
    expect(calls).toEqual([
      {
        fn: "admin_list_song_reports",
        args: { p_state: "dismissed", p_limit: 100, p_offset: 200 },
      },
      { fn: "admin_list_song_reports", args: { p_state: "open", p_limit: 100, p_offset: 0 } },
    ]);
  });

  it("getSongReports maps a row, every reason counted, notes cleaned", async () => {
    answers.admin_list_song_reports = { data: [ROW], error: null };
    const r = await reports.getSongReports({ state: "all", page: 2 });
    expect(r).toEqual({
      ok: true,
      data: {
        state: "ok",
        data: {
          total: 140,
          state: "all",
          page: 2,
          rows: [
            {
              videoId: V1,
              song: "Last Christmas",
              artist: "Wham!",
              rawTitle: "Wham! - Last Christmas (Karaoke Version)",
              channelId: "UCabcdefghijklmnopqrstuv",
              channelTitle: "Sing King",
              thumbnailUrl: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
              durationSeconds: 262,
              hidden: false,
              embeddable: true,
              reportCount: 4,
              reasons: {
                wrong_song: 1,
                advert: 3,
                wont_play: 0,
                bad_quality: 0,
                not_karaoke: 0,
                other: 0,
              },
              notes: [
                {
                  reason: "advert",
                  note: "Two minutes of car advert first",
                  at: "2026-11-28T20:00:00Z",
                },
                { reason: "other", note: "odd", at: "2026-11-28T19:00:00Z" },
              ],
              firstReportedAt: "2026-11-27T10:00:00Z",
              lastReportedAt: "2026-11-28T20:00:00Z",
            },
          ],
        },
      },
    });
  });

  it("getSongReports copes with nulls, junk and an empty page", async () => {
    answers.admin_list_song_reports = {
      data: [
        {
          video_id: V2,
          song: null,
          raw_title: "Something",
          reasons: null,
          notes: "not an array",
          report_count: null,
          total_count: "1",
          embeddable: null,
        },
      ],
      error: null,
    };
    const r = await reports.getSongReports({});
    if (!r.ok || r.data.state !== "ok") throw new Error("expected rows");
    expect(r.data.data.total).toBe(1);
    expect(r.data.data.rows[0]).toMatchObject({
      videoId: V2,
      song: "",
      artist: null,
      reportCount: 0,
      notes: [],
      hidden: false,
      embeddable: true,
      channelId: null,
    });
    answers.admin_list_song_reports = { data: [], error: null };
    expect(await reports.getSongReports({})).toEqual({
      ok: true,
      data: { state: "ok", data: { rows: [], total: 0, state: "open", page: 1 } },
    });
  });

  it("at most 5 notes", async () => {
    const note = (i: number) => ({ reason: "other", note: `n${i}`, at: null });
    answers.admin_list_song_reports = {
      data: [{ ...ROW, notes: Array.from({ length: 8 }, (_, i) => note(i)) }],
      error: null,
    };
    const r = await reports.getSongReports({});
    if (!r.ok || r.data.state !== "ok") throw new Error("expected rows");
    expect(r.data.data.rows[0].notes.map((x) => x.note)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
  });

  it("getSongReportCounts answers the three counts (object or one-row array)", async () => {
    answers.admin_song_report_counts = {
      data: { open: 3, dismissed: "2", actioned: 7 },
      error: null,
    };
    expect(await reports.getSongReportCounts()).toEqual({
      ok: true,
      data: { state: "ok", data: { open: 3, dismissed: 2, actioned: 7 } },
    });
    expect(calls).toEqual([{ fn: "admin_song_report_counts", args: undefined }]);
    answers.admin_song_report_counts = { data: [{ open: 1 }], error: null };
    expect(await reports.getSongReportCounts()).toEqual({
      ok: true,
      data: { state: "ok", data: { open: 1, dismissed: 0, actioned: 0 } },
    });
  });

  it.each(["hide", "dismiss", "reopen"] as const)(
    "resolveSongReports %s: exact ids and action, then refreshes the page",
    async (action) => {
      answers.admin_resolve_song_reports = { data: 5, error: null };
      const r = await reports.resolveSongReports({ videoIds: [V2, V1], action });
      expect(calls).toEqual([
        { fn: "admin_resolve_song_reports", args: { p_video_ids: [V2, V1], p_action: action } },
      ]);
      expect(r).toEqual({ ok: true, data: { changed: 5, videoIds: [V2, V1], action } });
      expect(refresh).toHaveBeenCalledTimes(1);
    },
  );
});

describe("errors", () => {
  beforeEach(signIn);

  it("a missing function is an error like any other (migration 13 is applied everywhere)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      answers.admin_list_song_reports = MISSING_FN;
      answers.admin_resolve_song_reports = MISSING_FN;
      expect(await reports.getSongReports({})).toMatchObject({
        ok: false,
        code: "failed",
        error: expect.stringMatching(/server log \(ref [0-9a-f]{8}\)/),
      });
      expect(await reports.resolveSongReports({ videoIds: [V1], action: "hide" })).toMatchObject({
        ok: false,
        code: "failed",
      });
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("invalid_edit from the database becomes a message the admin can read", async () => {
    answers.admin_resolve_song_reports = {
      data: null,
      error: { message: "invalid_edit", details: "at most 200 video ids" },
    };
    expect(await reports.resolveSongReports({ videoIds: [V1], action: "hide" })).toEqual({
      ok: false,
      code: "failed",
      error: "That was refused: at most 200 video ids.",
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ["getSongReports", "admin_list_song_reports", () => reports.getSongReports({})],
    ["getSongReportCounts", "admin_song_report_counts", () => reports.getSongReportCounts()],
    [
      "resolveSongReports",
      "admin_resolve_song_reports",
      () => reports.resolveSongReports({ videoIds: [V1], action: "dismiss" }),
    ],
  ])(
    "%s: any other database error reaches the browser only as a reference",
    async (_n, fn, call) => {
      answers[fn] = {
        data: null,
        error: { message: 'relation "song_reports" does not exist', code: "42P01" },
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const r = await call();
        expect(r).toMatchObject({ ok: false, code: "failed" });
        const msg = (r as { error: string }).error;
        expect(msg).not.toMatch(/song_reports|relation/);
        expect(msg).toMatch(/\(ref [0-9a-f]{8}\)/);
        expect(log.mock.calls.flat().join(" ")).toMatch(/song_reports/);
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    },
  );
});
