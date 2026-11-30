/**
 * Library curation actions and which ids they take: every catalogue row (YouTube
 * videos and the household's `file:` songs) for edit, re-parse, hide, language
 * and keep-one-version; YouTube videos only for promoting pasted links. The
 * catalogue functions are faked; this checks validation, not SQL.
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
vi.mock("../supabase/admin", () => ({ getAdminClient: () => ({}) }));

const catalogue = {
  editVideo: vi.fn(async () => ({})),
  promotePasted: vi.fn(async (_db: unknown, ids: string[]) => ids),
  reparseVideo: vi.fn(async () => ({})),
  setHidden: vi.fn(async (_db: unknown, ids: string[]) => ids.length),
  setLanguage: vi.fn(async (_db: unknown, ids: string[]) => ids.length),
  updateVideo: vi.fn(async () => ({})),
};
vi.mock("./catalogue", () => catalogue);

const SECRET = "s".repeat(64);

const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const library = await import("./actions/library");

const YT = "abcdefghijk";
const FILE = "file:abcdefghijklmnop";

beforeEach(() => {
  jar.clear();
  for (const f of Object.values(catalogue)) f.mockClear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
  jar.set(SESSION_COOKIE, admin.token());
});

describe("library actions take file: ids where a file can be curated", () => {
  it("hide, language, re-parse, edit and keep-one-version accept a file", async () => {
    expect(await library.setVideosHidden({ videoIds: [FILE, YT], hidden: true })).toMatchObject({
      ok: true,
    });
    expect(catalogue.setHidden).toHaveBeenCalledWith(expect.anything(), [FILE, YT], true);
    expect(await library.setVideosLanguage({ videoIds: [FILE], language: "th" })).toMatchObject({
      ok: true,
    });
    expect(await library.reparseFromTitle({ videoId: FILE })).toMatchObject({ ok: true });
    expect(
      await library.saveVideoEdit({
        videoId: FILE,
        artist: "Adele",
        song: "Hello",
        versionTags: [],
        language: "en",
        note: "",
      }),
    ).toMatchObject({ ok: true });
    // A file kept, the YouTube copy hidden (and the other way round).
    expect(await library.keepOneVersion({ keep: FILE, hide: [YT] })).toMatchObject({ ok: true });
    expect(await library.keepOneVersion({ keep: YT, hide: [FILE] })).toMatchObject({ ok: true });
  });

  it("language: Indonesian and none are accepted, anything else is refused", async () => {
    expect(await library.setVideosLanguage({ videoIds: [YT], language: "id" })).toMatchObject({
      ok: true,
    });
    expect(catalogue.setLanguage).toHaveBeenCalledWith(expect.anything(), [YT], "id");
    expect(await library.setVideosLanguage({ videoIds: [YT], language: null })).toMatchObject({
      ok: true,
    });
    expect(await library.setVideosLanguage({ videoIds: [YT], language: "ms" })).toMatchObject({
      ok: false,
      code: "invalid",
    });
  });

  it.each([
    ["a malformed file id", "file:ABC"],
    ["file: with the wrong alphabet", "file:abcdefghijklmno1"],
    ["a short id", "short"],
  ])("refuses %s", async (_n, id) => {
    const r = await library.setVideosHidden({ videoIds: [id], hidden: true });
    expect(r).toEqual({ ok: false, code: "invalid", error: expect.any(String) });
    expect(catalogue.setHidden).not.toHaveBeenCalled();
  });

  it("promoting pasted links stays YouTube-only", async () => {
    expect(await library.addPastedToLibrary({ videoIds: [YT] })).toMatchObject({ ok: true });
    const r = await library.addPastedToLibrary({ videoIds: [FILE] });
    expect(r).toEqual({ ok: false, code: "invalid", error: expect.any(String) });
    expect(catalogue.promotePasted).toHaveBeenCalledTimes(1);
  });
});
