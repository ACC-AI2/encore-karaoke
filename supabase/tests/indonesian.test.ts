// @vitest-environment node
/**
 * Migration 0017: Indonesian ('id') as a song language. The constraints and the
 * three functions that name the language list take 'id'; each function is its
 * previous definition with only that list (and the detail naming it) changed;
 * and the down file refuses while 'id' rows exist, rewrites them when told to,
 * and restores the previous definitions exactly.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyFile,
  buildDb,
  expectError,
  insertChannel,
  insertVideos,
  joinAs,
  makeRoom,
  MIGRATIONS_DIR,
  ROLLBACKS_DIR,
  TestDb,
} from "./harness";

const UP = "20261130100000_indonesian.sql";
const DOWN = "20261130100000_indonesian.down.sql";
const FUNCTIONS = [
  "public.search_catalogue(text,text,integer)",
  "public.admin_search_catalogue(text,text,text,text,integer,integer)",
  "private.curator_update(text[],jsonb)",
];
const CHANNEL = "UCindonesianKaraoke001";

/** Everything about a function that 0017 must keep (and the body it must change only in the list). */
async function definitions(db: TestDb) {
  return db.sql<{ sig: string; def: string; acl: string; secdef: boolean; config: string[] }>(
    `select p.oid::regprocedure::text as sig, pg_get_functiondef(p.oid) as def,
            p.proacl::text as acl, p.prosecdef as secdef, p.proconfig as config
       from pg_proc p
      where p.oid = any ($1::text[]::regprocedure[])
      order by 1`,
    [FUNCTIONS],
  );
}

async function constraints(db: TestDb) {
  return db.sql<{ tbl: string; name: string; def: string }>(
    `select conrelid::regclass::text as tbl, conname as name, pg_get_constraintdef(oid) as def
       from pg_constraint
      where contype = 'c' and conname like '%language%'
      order by 1, 2`,
  );
}

/** What 0017 changes in a body, undone: the 'id' entries and the details naming them. */
const withoutId = (def: string) => def.replaceAll("'th', 'id', 'other'", "'th', 'other'");
const detailsWithoutId = (def: string) => def.replaceAll("th, id, other", "th, other");

let before: TestDb;
let db: TestDb;
beforeAll(async () => {
  before = new TestDb(await buildDb({ before: UP }));
  db = new TestDb(await buildDb());
}, 60_000);
afterAll(async () => {
  await before?.close();
  await db?.close();
});

describe("0017 changes only the language list", () => {
  it("the three functions exist before it", async () => {
    const applied = await before.sql<{ n: number }>(
      "select count(*)::int as n from pg_proc p where p.oid = any ($1::text[]::regprocedure[])",
      [FUNCTIONS],
    );
    expect(applied[0].n).toBe(3);
  });

  it("each function is its previous definition with 'id' added, same grants, security and search_path", async () => {
    const old = await definitions(before);
    const now = await definitions(db);
    expect(now.map((f) => f.sig)).toEqual(old.map((f) => f.sig));
    for (let i = 0; i < old.length; i++) {
      expect(now[i].def).not.toEqual(old[i].def);
      expect(detailsWithoutId(withoutId(now[i].def))).toEqual(old[i].def);
      expect(now[i].acl).toEqual(old[i].acl);
      expect(now[i].secdef).toEqual(old[i].secdef);
      expect(now[i].config).toEqual(old[i].config);
    }
    // search_catalogue stays security definer, the admin ones invoker.
    expect(Object.fromEntries(now.map((f) => [f.sig, f.secdef]))).toEqual({
      "admin_search_catalogue(text,text,text,text,integer,integer)": false,
      "private.curator_update(text[],jsonb)": false,
      "search_catalogue(text,text,integer)": true,
    });
  });

  it("widens the three check constraints and nothing else", async () => {
    const old = await constraints(before);
    const now = await constraints(db);
    expect(now.map((c) => [c.tbl, c.name])).toEqual([
      ["catalogue_videos", "catalogue_videos_language_check"],
      ["channels", "channels_language_check"],
      ["search_fallbacks", "search_fallbacks_language_check"],
    ]);
    expect(now.map((c) => c.def.replace("'id'::text, ", ""))).toEqual(old.map((c) => c.def));
    expect(now.every((c) => c.def.includes("'id'::text"))).toBe(true);
  });
});

describe("Indonesian rows", () => {
  let user: string;
  beforeAll(async () => {
    await insertChannel(db, CHANNEL, "Lagu Karaoke Indonesia", true);
    await db.sql("update public.channels set language = 'id' where channel_id = $1", [CHANNEL]);
    await insertVideos(db, [
      {
        video_id: "idkasih0001",
        channel_id: CHANNEL,
        artist: "Dewa 19",
        song: "Kangen",
        raw_title: "Dewa 19 - Kangen (Karaoke)",
        language: "id",
        duration_seconds: 300,
      },
      {
        video_id: "idenglish01",
        channel_id: CHANNEL,
        artist: "Adele",
        song: "Hello",
        raw_title: "Adele - Hello (Karaoke)",
        language: "en",
        duration_seconds: 300,
      },
    ]);
    const room = await makeRoom(db, { open: true });
    user = (await joinAs(db, room.code)).user;
  });

  it("the constraints take 'id' and still refuse anything else", async () => {
    await db.sql(
      "insert into public.search_fallbacks (query_norm, language, video_ids) values ('kangen', 'id', '{idkasih0001}')",
    );
    await expect(
      db.sql("update public.channels set language = 'fr' where channel_id = $1", [CHANNEL]),
    ).rejects.toThrow(/channels_language_check/);
    await expect(
      db.sql("update public.catalogue_videos set language = 'ms' where video_id = 'idkasih0001'"),
    ).rejects.toThrow(/catalogue_videos_language_check/);
    await expect(
      db.sql("insert into public.search_fallbacks (query_norm, language) values ('x', 'none')"),
    ).rejects.toThrow(/search_fallbacks_language_check/);
  });

  it("search_catalogue filters by 'id'", async () => {
    const rows = await db.rpc<{ video_id: string; language: string }>(user, "search_catalogue", {
      p_query: "",
      p_language: "id",
    });
    expect(rows.map((r) => r.video_id)).toEqual(["idkasih0001"]);
    const found = await db.rpc<{ video_id: string }>(user, "search_catalogue", {
      p_query: "kangen",
      p_language: "id",
    });
    expect(found.map((r) => r.video_id)).toEqual(["idkasih0001"]);
    const err = await db
      .rpc(user, "search_catalogue", { p_query: "x", p_language: "ms" })
      .catch((e: { message: string; detail?: string }) => e);
    expect(err).toMatchObject({
      message: "unknown",
      detail: "language must be en, th, id, other or any",
    });
  });

  it("admin_search_catalogue filters by 'id'; 'none' and bad values as before", async () => {
    const svc = (args: Record<string, unknown>) =>
      db.rpc<{ video_id: string }>(null, "admin_search_catalogue", args, "service_role");
    expect((await svc({ p_language: "id", p_channel_id: CHANNEL })).map((r) => r.video_id)).toEqual(
      ["idkasih0001"],
    );
    expect(await svc({ p_language: "none", p_channel_id: CHANNEL })).toEqual([]);
    await expectError(svc({ p_language: "ms" }), "unknown");
  });

  it("a curator can set and clear 'id' (single and bulk)", async () => {
    const svc = (fn: string, args: Record<string, unknown>) =>
      db.rpc(null, fn, args, "service_role");
    await svc("admin_update_video", {
      p_video_id: "idenglish01",
      p_changes: { language: "id", locked: false },
    });
    await svc("admin_update_videos", {
      p_video_ids: ["idenglish01"],
      p_changes: { language: "en", locked: false },
    });
    const [r] = await db.sql<{ language: string }>(
      "select language from public.catalogue_videos where video_id = 'idenglish01'",
    );
    expect(r.language).toBe("en");
    const err = await svc("admin_update_video", {
      p_video_id: "idenglish01",
      p_changes: { language: "ms" },
    }).catch((e: { message: string; detail?: string }) => e);
    expect(err).toMatchObject({
      message: "invalid_edit",
      detail: "language must be en, th, id, other or null",
    });
  });
});

describe("the down file", () => {
  it("refuses while 'id' rows exist, rewrites them when told to, and restores the old definitions", async () => {
    const scratch = new TestDb(await db.pg.clone());
    try {
      // A locked (hand-edited) Indonesian song: the guard would keep its language.
      await scratch.pg.exec(`begin;
        select set_config('encore.curator_edit', 'on', true);
        update public.catalogue_videos set locked = true where video_id = 'idkasih0001';
        commit;`);
      await expect(applyFile(scratch.pg, path.join(ROLLBACKS_DIR, DOWN))).rejects.toThrow(
        /0017 data would be rewritten: 1 Indonesian videos, 1 Indonesian channels, 1 saved Indonesian searches/,
      );
      // Refused: nothing changed.
      expect(await constraints(scratch)).toEqual(await constraints(db));

      await scratch.sql("set encore.down_discards_data = 'yes'");
      await applyFile(scratch.pg, path.join(ROLLBACKS_DIR, DOWN));
      await scratch.sql("reset encore.down_discards_data");

      const [v] = await scratch.sql<{ language: string; locked: boolean }>(
        "select language, locked from public.catalogue_videos where video_id = 'idkasih0001'",
      );
      expect(v).toEqual({ language: "other", locked: true });
      const [c] = await scratch.sql<{ language: string }>(
        "select language from public.channels where channel_id = $1",
        [CHANNEL],
      );
      expect(c.language).toBe("other");
      expect(
        await scratch.sql("select 1 from public.search_fallbacks where language = 'id'"),
      ).toEqual([]);

      expect(await definitions(scratch)).toEqual(await definitions(before));
      expect(await constraints(scratch)).toEqual(await constraints(before));

      // And the migration applies again on top.
      await applyFile(scratch.pg, path.join(MIGRATIONS_DIR, UP));
      expect(await definitions(scratch)).toEqual(await definitions(db));
    } finally {
      await scratch.close();
    }
  }, 60_000);
});
