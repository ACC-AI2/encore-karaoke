/**
 * The song-list admin actions with a faked Supabase client: the session guard on
 * every export, input validation before any database call, the exact RPC calls, the
 * row mapping, and the error mapping (including the migration not being applied).
 * actions/guard.test.ts covers these exports too; this is the lists-specific detail.
 * It lives here, not in actions/, because guard.test.ts imports every ./*.ts there
 * eagerly, which would run a test file placed there inside guard.test.ts as well.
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
vi.mock("next/cache", () => ({ refresh: () => {} }));

type RpcAnswer = {
  data: unknown;
  error: null | { message: string; code?: string; details?: string };
};
const calls: { fn: string; args: unknown }[] = [];
let answers: Record<string, RpcAnswer | ((args: unknown) => RpcAnswer)> = {};
const fakeDb = {
  rpc: async (fn: string, args?: unknown) => {
    calls.push({ fn, args });
    const a = answers[fn];
    if (!a) throw new Error(`unexpected rpc ${fn}`);
    return typeof a === "function" ? a(args) : a;
  },
};
const getAdminClient = vi.fn((): unknown => fakeDb);
vi.mock("../supabase/admin", () => ({ getAdminClient: () => getAdminClient() }));

const SECRET = "s".repeat(64);

const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const lists = await import("./actions/lists");

const LIST_ID = "6f1c1e9e-2f0b-4c56-9a3e-2b1f0f7c0a11";
const OTHER_ID = "0b6b0c64-9a41-4d0f-8e0e-7d7f5f3b9c22";
const V1 = "abcdefghijk";
const V2 = "bcdefghijkl";

const LIST_ROW = {
  id: LIST_ID,
  title: "Christmas",
  description: "For the 25th",
  theme_id: "christmas",
  published: true,
  position: 1,
  song_count: 2,
  playable_count: 1,
  updated_at: "2026-11-28T10:00:00Z",
};
const DETAIL = {
  list: LIST_ROW,
  items: [
    {
      video_id: V2,
      position: 2,
      song: "Last Christmas",
      artist: "Wham!",
      raw_title: "Wham! - Last Christmas (Karaoke)",
      channel_title: "Sing King",
      duration_seconds: 262,
      thumbnail_url: "https://i.ytimg.com/vi/x/hqdefault.jpg",
      playable: false,
    },
    {
      video_id: V1,
      position: 1,
      song: "Jingle Bell Rock",
      artist: null,
      raw_title: "Jingle Bell Rock",
      channel_title: null,
      duration_seconds: null,
      thumbnail_url: null,
      playable: true,
    },
  ],
};
const MISSING_FN = {
  data: null,
  error: {
    code: "PGRST202",
    message: "Could not find the function public.admin_list_song_lists without parameters",
  },
};

/** Every action with an input that passes validation. */
const VALID: [string, (i: unknown) => Promise<unknown>, unknown][] = [
  ["getSongLists", lists.getSongLists as never, undefined],
  ["getSongList", lists.getSongList, { id: LIST_ID }],
  ["searchSongsForList", lists.searchSongsForList, { query: "wham" }],
  [
    "saveSongList",
    lists.saveSongList,
    { id: null, title: "Christmas", description: "", themeId: null, published: false },
  ],
  ["deleteSongList", lists.deleteSongList, { id: LIST_ID }],
  ["reorderSongLists", lists.reorderSongLists, { ids: [LIST_ID, OTHER_ID] }],
  ["addSongsToList", lists.addSongsToList, { id: LIST_ID, videoIds: [V1] }],
  ["removeSongsFromList", lists.removeSongsFromList, { id: LIST_ID, videoIds: [V1] }],
  ["reorderListSongs", lists.reorderListSongs, { id: LIST_ID, videoIds: [V2, V1] }],
];

const signIn = () => jar.set(SESSION_COOKIE, admin.token());

beforeEach(() => {
  jar.clear();
  calls.length = 0;
  answers = {};
  getAdminClient.mockClear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});

describe("the session guard", () => {
  it("covers every export of lists.ts", () => {
    const exported = Object.entries(lists)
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
    ["getSongList: not a uuid", lists.getSongList, { id: "1; drop table" }],
    ["getSongList: nothing", lists.getSongList, undefined],
    [
      "save: empty title",
      lists.saveSongList,
      { id: null, title: "   ", themeId: null, published: false },
    ],
    [
      "save: title over 80",
      lists.saveSongList,
      { id: null, title: "x".repeat(81), themeId: null, published: false },
    ],
    [
      "save: description over 300",
      lists.saveSongList,
      { id: null, title: "T", description: "d".repeat(301), themeId: null, published: false },
    ],
    [
      "save: unknown theme",
      lists.saveSongList,
      { id: null, title: "T", themeId: "halloween", published: false },
    ],
    [
      "save: published not boolean",
      lists.saveSongList,
      { id: null, title: "T", themeId: null, published: "yes" },
    ],
    ["save: bad id", lists.saveSongList, { id: "abc", title: "T", themeId: null, published: true }],
    ["delete: bad id", lists.deleteSongList, { id: 7 }],
    ["reorder lists: empty", lists.reorderSongLists, { ids: [] }],
    ["reorder lists: repeated", lists.reorderSongLists, { ids: [LIST_ID, LIST_ID] }],
    ["add: not video ids", lists.addSongsToList, { id: LIST_ID, videoIds: ["short"] }],
    ["add: none", lists.addSongsToList, { id: LIST_ID, videoIds: [] }],
    [
      "add: over 500",
      lists.addSongsToList,
      {
        id: LIST_ID,
        videoIds: Array.from({ length: 501 }, (_, i) => `v${String(i).padStart(10, "0")}`),
      },
    ],
    ["add: repeated", lists.addSongsToList, { id: LIST_ID, videoIds: [V1, V1] }],
    ["add: malformed file id", lists.addSongsToList, { id: LIST_ID, videoIds: ["file:NOPE"] }],
    ["remove: bad list", lists.removeSongsFromList, { id: "x", videoIds: [V1] }],
    ["reorder songs: repeated", lists.reorderListSongs, { id: LIST_ID, videoIds: [V1, V1] }],
    ["search: query too long", lists.searchSongsForList, { query: "q".repeat(201) }],
    ["search: page 0", lists.searchSongsForList, { query: "", page: 0 }],
  ];

  it.each(BAD)("%s", async (_n, fn, input) => {
    signIn();
    const r = await fn(input);
    expect(r).toEqual({ ok: false, code: "invalid", error: expect.any(String) });
    expect(calls).toEqual([]);
  });
});

describe("calls and mapping", () => {
  beforeEach(signIn);

  it("getSongLists maps rows to camelCase, in position order", async () => {
    answers.admin_list_song_lists = {
      data: [
        { ...LIST_ROW, id: OTHER_ID, title: "New Year", position: 2, song_count: "3" },
        LIST_ROW,
      ],
      error: null,
    };
    const r = await lists.getSongLists();
    expect(calls).toEqual([{ fn: "admin_list_song_lists", args: undefined }]);
    expect(r).toEqual({
      ok: true,
      data: {
        state: "ok",
        data: [
          {
            id: LIST_ID,
            title: "Christmas",
            description: "For the 25th",
            themeId: "christmas",
            published: true,
            position: 1,
            songCount: 2,
            playableCount: 1,
            updatedAt: "2026-11-28T10:00:00Z",
          },
          expect.objectContaining({ id: OTHER_ID, title: "New Year", songCount: 3 }),
        ],
      },
    });
  });

  it("getSongList answers the list and its items in order", async () => {
    answers.admin_get_song_list = { data: DETAIL, error: null };
    const r = await lists.getSongList({ id: LIST_ID });
    expect(calls).toEqual([{ fn: "admin_get_song_list", args: { p_id: LIST_ID } }]);
    if (!r.ok || r.data.state !== "ok") throw new Error("expected a list");
    expect(r.data.data.list.title).toBe("Christmas");
    expect(r.data.data.items.map((i) => i.videoId)).toEqual([V1, V2]);
    expect(r.data.data.items[1]).toEqual({
      videoId: V2,
      position: 2,
      song: "Last Christmas",
      artist: "Wham!",
      rawTitle: "Wham! - Last Christmas (Karaoke)",
      channelTitle: "Sing King",
      durationSeconds: 262,
      thumbnailUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
      playable: false,
    });
  });

  it("getSongList says missing for an unknown list", async () => {
    answers.admin_get_song_list = { data: null, error: { message: "list_not_found" } };
    expect(await lists.getSongList({ id: LIST_ID })).toEqual({
      ok: true,
      data: { state: "missing" },
    });
  });

  it("saveSongList creates with p_id null and tidied text", async () => {
    answers.admin_upsert_song_list = { data: LIST_ID, error: null };
    const r = await lists.saveSongList({
      id: null,
      title: "  Dad's   favourites ",
      description: "  ",
      themeId: "",
      published: false,
    });
    expect(r).toEqual({ ok: true, data: { id: LIST_ID } });
    expect(calls[0]).toEqual({
      fn: "admin_upsert_song_list",
      args: {
        p_id: null,
        p_title: "Dad's favourites",
        p_description: null,
        p_theme_id: null,
        p_published: false,
      },
    });
  });

  it("saveSongList updates an existing list with a real theme id", async () => {
    answers.admin_upsert_song_list = { data: LIST_ID, error: null };
    await lists.saveSongList({
      id: LIST_ID,
      title: "New Year",
      description: "Line one\r\nline two",
      themeId: "new-year",
      published: true,
    });
    expect(calls[0].args).toEqual({
      p_id: LIST_ID,
      p_title: "New Year",
      p_description: "Line one\nline two",
      p_theme_id: "new-year",
      p_published: true,
    });
  });

  it("the write RPCs get exactly the ids, in order", async () => {
    answers.admin_delete_song_list = { data: null, error: null };
    answers.admin_reorder_song_lists = { data: null, error: null };
    answers.admin_remove_from_song_list = { data: 1, error: null };
    answers.admin_reorder_song_list = { data: null, error: null };
    await lists.deleteSongList({ id: LIST_ID });
    await lists.reorderSongLists({ ids: [OTHER_ID, LIST_ID] });
    expect(await lists.removeSongsFromList({ id: LIST_ID, videoIds: [V1] })).toEqual({
      ok: true,
      data: { removed: 1, videoIds: [V1] },
    });
    await lists.reorderListSongs({ id: LIST_ID, videoIds: [V2, V1] });
    expect(calls).toEqual([
      { fn: "admin_delete_song_list", args: { p_id: LIST_ID } },
      { fn: "admin_reorder_song_lists", args: { p_ids: [OTHER_ID, LIST_ID] } },
      { fn: "admin_remove_from_song_list", args: { p_id: LIST_ID, p_video_ids: [V1] } },
      { fn: "admin_reorder_song_list", args: { p_id: LIST_ID, p_video_ids: [V2, V1] } },
    ]);
  });

  it("addSongsToList adds, then answers the count and the list after", async () => {
    answers.admin_add_to_song_list = { data: 2, error: null };
    answers.admin_get_song_list = { data: DETAIL, error: null };
    const r = await lists.addSongsToList({ id: LIST_ID, videoIds: [V1, V2] });
    expect(calls.map((c) => c.fn)).toEqual(["admin_add_to_song_list", "admin_get_song_list"]);
    expect(calls[0].args).toEqual({ p_id: LIST_ID, p_video_ids: [V1, V2] });
    if (!r.ok) throw new Error(r.error);
    expect(r.data.added).toBe(2);
    expect(r.data.detail.items).toHaveLength(2);
  });

  it("addSongsToList takes the household's files (file: ids) next to YouTube videos", async () => {
    answers.admin_add_to_song_list = { data: 2, error: null };
    answers.admin_get_song_list = { data: DETAIL, error: null };
    const FILE = "file:abcdefghijklmnop";
    const r = await lists.addSongsToList({ id: LIST_ID, videoIds: [FILE, V1] });
    expect(r.ok).toBe(true);
    expect(calls[0].args).toEqual({ p_id: LIST_ID, p_video_ids: [FILE, V1] });
  });

  it("searchSongsForList searches the library through admin_search_catalogue", async () => {
    answers.admin_search_catalogue = {
      data: [{ video_id: V1, song: "Last Christmas", embeddable: true, total_count: 140 }],
      error: null,
    };
    const r = await lists.searchSongsForList({ query: "  wham  last ", page: 2 });
    expect(calls[0]).toEqual({
      fn: "admin_search_catalogue",
      args: {
        p_query: "wham last",
        p_channel_id: null,
        p_language: "any",
        p_state: "playable",
        p_limit: 100,
        p_offset: 100,
      },
    });
    expect(r).toMatchObject({ ok: true, data: { total: 140, page: 2, rows: [{ videoId: V1 }] } });
    await lists.searchSongsForList({ query: "", playableOnly: false });
    expect((calls[1].args as { p_state: string }).p_state).toBe("all");
  });
});

describe("errors", () => {
  beforeEach(signIn);

  it("a missing function is an error like any other (migration 11 is applied everywhere)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      answers.admin_list_song_lists = MISSING_FN;
      expect(await lists.getSongLists()).toMatchObject({
        ok: false,
        code: "failed",
        error: expect.stringMatching(/server log \(ref [0-9a-f]{8}\)/),
      });
      answers = new Proxy({}, { get: () => MISSING_FN }) as typeof answers;
      for (const [, fn, input] of VALID.filter(([n]) => n !== "searchSongsForList")) {
        const r = await fn(input);
        expect(r).toMatchObject({ ok: false, code: "failed" });
        expect((r as { error: string }).error).not.toMatch(/isn't updated/);
      }
    } finally {
      log.mockRestore();
    }
  });

  it("list_not_found and invalid_edit become messages the admin can read", async () => {
    answers.admin_delete_song_list = { data: null, error: { message: "list_not_found" } };
    answers.admin_add_to_song_list = {
      data: null,
      error: { message: "invalid_edit", details: "at most 500 songs per list" },
    };
    answers.admin_upsert_song_list = {
      data: null,
      error: { message: "invalid_edit", details: "title must be 1 to 80 characters" },
    };
    expect(await lists.deleteSongList({ id: LIST_ID })).toEqual({
      ok: false,
      code: "failed",
      error: expect.stringMatching(/doesn't exist/),
    });
    expect(await lists.addSongsToList({ id: LIST_ID, videoIds: [V1] })).toEqual({
      ok: false,
      code: "failed",
      error: expect.stringMatching(/at most 500 songs.*nothing was added/),
    });
    expect(
      await lists.saveSongList({ id: LIST_ID, title: "T", themeId: null, published: true }),
    ).toEqual({
      ok: false,
      code: "failed",
      error: "That was refused: title must be 1 to 80 characters.",
    });
  });

  it("any other database error reaches the browser only as a reference", async () => {
    answers.admin_reorder_song_list = {
      data: null,
      error: { message: 'relation "song_list_items" does not exist', code: "42P01" },
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await lists.reorderListSongs({ id: LIST_ID, videoIds: [V1] });
      expect(r).toMatchObject({ ok: false, code: "failed" });
      const msg = (r as { error: string }).error;
      expect(msg).not.toMatch(/song_list_items|relation/);
      expect(msg).toMatch(/\(ref [0-9a-f]{8}\)/);
      expect(log.mock.calls.flat().join(" ")).toMatch(/song_list_items/);
    } finally {
      log.mockRestore();
    }
  });
});
