// @vitest-environment node
/** search_catalogue: matching, typos, Thai, ranking, filters, and speed on 20k rows. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ageRoom,
  buildDb,
  expectError,
  freshDb,
  insertChannel,
  insertVideos,
  joinAs,
  makeRoom,
  newUser,
  TestDb,
  type VideoFixture,
} from "./harness";

type SongRow = {
  video_id: string;
  song: string;
  artist: string | null;
  version_tags: string[];
  raw_title: string;
  channel_id: string | null;
  channel_title: string | null;
  duration_seconds: number | null;
  language: string | null;
  thumbnail_url: string | null;
  source: string;
  starred_channel: boolean;
  published_at: Date | null;
};

const STAR = "UCstarredKaraoke000001";
const PLAIN = "UCplainKaraoke00000001";

const FIXTURES: VideoFixture[] = [
  {
    video_id: "bohemian001",
    channel_id: STAR,
    artist: "Queen",
    song: "Bohemian Rhapsody",
    raw_title: "Queen - Bohemian Rhapsody (Karaoke Version)",
  },
  {
    video_id: "dontstop001",
    channel_id: PLAIN,
    artist: "Queen",
    song: "Don't Stop Me Now",
    raw_title: "Don't Stop Me Now - Queen | Karaoke",
  },
  {
    video_id: "hellostar01",
    channel_id: STAR,
    artist: "Adele",
    song: "Hello",
    raw_title: "Adele - Hello (Karaoke Version)",
    published_at: "2020-01-01T00:00:00Z",
  },
  {
    video_id: "helloplain1",
    channel_id: PLAIN,
    artist: "Adele",
    song: "Hello",
    raw_title: "Hello - Adele (Karaoke)",
    published_at: "2026-11-01T00:00:00Z",
  },
  {
    video_id: "someone0001",
    channel_id: PLAIN,
    artist: "Adele",
    song: "Someone Like You",
    raw_title: "Adele - Someone Like You Karaoke",
  },
  {
    video_id: "lastxmas001",
    channel_id: STAR,
    artist: "Wham!",
    song: "Last Christmas",
    raw_title: "Wham! - Last Christmas (Karaoke Version)",
    published_at: "2026-11-20T00:00:00Z",
  },
  {
    video_id: "allwant0001",
    channel_id: STAR,
    artist: "Mariah Carey",
    song: "All I Want for Christmas Is You",
    raw_title: "Mariah Carey - All I Want For Christmas Is You (Karaoke)",
    published_at: "2026-11-25T00:00:00Z",
  },
  {
    video_id: "nounparse01",
    channel_id: null,
    artist: null,
    song: "Mystery Song Karaoke",
    raw_title: "Mystery Song Karaoke 100% _official_",
  },
  {
    video_id: "blocked0001",
    channel_id: STAR,
    artist: "Queen",
    song: "Bohemian Rhapsody",
    raw_title: "Queen - Bohemian Rhapsody [blocked]",
    embeddable: false,
  },
  {
    video_id: "shortclip01",
    channel_id: STAR,
    artist: "Queen",
    song: "Bohemian Rhapsody (short)",
    raw_title: "Bohemian Rhapsody #shorts",
    duration_seconds: 30,
  },
  {
    video_id: "hourmix0001",
    channel_id: STAR,
    artist: null,
    song: "Karaoke Compilation 2026",
    raw_title: "Karaoke Compilation 2026 (1 hour)",
    duration_seconds: 3600,
  },
  {
    video_id: "medley00001",
    channel_id: PLAIN,
    artist: null,
    song: "Christmas Medley",
    raw_title: "Christmas Medley Karaoke",
    duration_seconds: 600,
  },
  // Thai
  {
    video_id: "khitthueng1",
    channel_id: STAR,
    artist: "บอดี้สแลม",
    song: "คิดถึง",
    raw_title: "คิดถึง - บอดี้สแลม [คาราโอเกะ]",
    language: "th",
  },
  {
    video_id: "khojai00001",
    channel_id: PLAIN,
    artist: "หญิงลี ศรีจุมพล",
    song: "ขอใจเธอแลกเบอร์โทร",
    raw_title: "ขอใจเธอแลกเบอร์โทร - หญิงลี ศรีจุมพล คาราโอเกะ",
    language: "th",
  },
  {
    video_id: "thangfun001",
    channel_id: PLAIN,
    artist: "อะตอม ชนกันต์",
    song: "ทางของฝุ่น",
    raw_title: "ทางของฝุ่น - อะตอม ชนกันต์ (คาราโอเกะ)",
    language: "th",
  },
];

let db: TestDb;
const user = newUser();

const search = (q: string | null, language = "any", limit: number | null = 30) =>
  db.rpc<SongRow>(user, "search_catalogue", { p_query: q, p_language: language, p_limit: limit });
const ids = async (q: string, language = "any") =>
  (await search(q, language)).map((r) => r.video_id);

beforeAll(async () => {
  db = await freshDb();
  await insertChannel(db, STAR, "Starred Karaoke", true);
  await insertChannel(db, PLAIN, "Plain Karaoke", false);
  await insertVideos(db, FIXTURES);
  // Search is for participants of a live room.
  await joinAs(db, (await makeRoom(db)).code, "Searcher", user);
}, 30_000);
afterAll(async () => {
  await db?.close();
});

describe("matching", () => {
  it("exact title", async () => {
    expect((await ids("Bohemian Rhapsody"))[0]).toBe("bohemian001");
  });

  it("is case-insensitive and ignores extra spaces", async () => {
    expect((await ids("  bohemian    RHAPSODY "))[0]).toBe("bohemian001");
  });

  it("tolerates typos", async () => {
    expect(await ids("bohemain rapsody")).toContain("bohemian001");
    expect(await ids("chrismas")).toEqual(expect.arrayContaining(["lastxmas001", "allwant0001"]));
    expect(await ids("someone lik yu")).toContain("someone0001");
  });

  it("finds prefixes while typing, from the second letter", async () => {
    expect(await ids("bo")).toContain("bohemian001");
    expect(await ids("bohem")).toContain("bohemian001");
    expect(await ids("all i want")).toContain("allwant0001");
  });

  it("artist only returns that artist's songs", async () => {
    expect((await ids("adele")).sort()).toEqual(
      ["hellostar01", "helloplain1", "someone0001"].sort(),
    );
    expect(await ids("queen")).toEqual(expect.arrayContaining(["bohemian001", "dontstop001"]));
  });

  it("searches the raw title when parsing found no artist", async () => {
    expect(await ids("mystery")).toEqual(["nounparse01"]);
  });

  it("artist and song together, in either order", async () => {
    expect((await ids("queen bohemian"))[0]).toBe("bohemian001");
    expect((await ids("rhapsody queen"))[0]).toBe("bohemian001");
  });

  it("returns nothing for nonsense", async () => {
    expect(await ids("zzqxv")).toEqual([]);
  });

  it("treats LIKE wildcards, quotes and backslashes as text", async () => {
    expect(await ids("100%")).toEqual(["nounparse01"]);
    expect(await ids("_official_")).toEqual(["nounparse01"]);
    // A lone wildcard is not "match everything".
    expect(await ids("%")).not.toContain("bohemian001");
    expect(await ids("don't stop")).toContain("dontstop001");
    for (const q of ["'", "\\", "a:*", "!&|", "''); drop table x; --", "(", "<->"]) {
      await search(q); // must not throw
    }
  });
});

describe("Thai", () => {
  it("exact Thai title", async () => {
    expect((await ids("คิดถึง"))[0]).toBe("khitthueng1");
  });

  it("Thai artist", async () => {
    expect(await ids("บอดี้สแลม")).toContain("khitthueng1");
    expect(await ids("หญิงลี")).toContain("khojai00001");
  });

  it("a fragment inside an unspaced Thai title", async () => {
    // Thai has no spaces between words, so full-text sees one long token;
    // trigram substring matching carries this.
    expect(await ids("ใจเธอ")).toContain("khojai00001");
    expect(await ids("แลกเบอร์")).toContain("khojai00001");
  });

  it("a Thai typo (missing tone mark)", async () => {
    expect(await ids("ทางของฝุน")).toContain("thangfun001");
  });

  it("language filter", async () => {
    const th = await search("คาราโอเกะ", "th");
    expect(th.length).toBe(3);
    expect(th.every((r) => r.language === "th")).toBe(true);
    expect(await ids("คิดถึง", "en")).toEqual([]);
    expect((await search("", "th")).every((r) => r.language === "th")).toBe(true);
  });
});

describe("ranking and filtering", () => {
  it("starred channels rank first, even over a newer exact match", async () => {
    expect(await ids("hello")).toEqual(["hellostar01", "helloplain1"]);
    const [first] = await search("hello");
    expect(first).toMatchObject({ starred_channel: true, channel_title: "Starred Karaoke" });
  });

  it("hides non-embeddable videos", async () => {
    const all = (await search("bohemian", "any", 100)).map((r) => r.video_id);
    expect(all).not.toContain("blocked0001");
    expect((await search("", "any", 100)).map((r) => r.video_id)).not.toContain("blocked0001");
  });

  it("returns every Song column", async () => {
    const [row] = await search("Bohemian Rhapsody");
    expect(Object.keys(row).sort()).toEqual(
      [
        "artist",
        "channel_id",
        "channel_title",
        "duration_seconds",
        "language",
        "published_at",
        "raw_title",
        "song",
        "source",
        "starred_channel",
        "thumbnail_url",
        "version_tags",
        "video_id",
      ].sort(),
    );
    expect(row).toMatchObject({
      video_id: "bohemian001",
      song: "Bohemian Rhapsody",
      artist: "Queen",
      version_tags: [],
      channel_id: STAR,
      channel_title: "Starred Karaoke",
      source: "sync",
      starred_channel: true,
    });
  });

  it("empty query: the default list, starred channels first, newest first", async () => {
    for (const q of ["", "   ", null]) {
      const rows = await search(q);
      const starred = rows.filter((r) => r.starred_channel);
      expect(rows.slice(0, starred.length)).toEqual(starred);
      expect(starred.slice(0, 2).map((r) => r.video_id)).toEqual(["allwant0001", "lastxmas001"]);
    }
  });

  it("clamps the limit to 1..100", async () => {
    expect(await search("", "any", 2)).toHaveLength(2);
    expect(await search("", "any", 0)).toHaveLength(1);
    expect((await search("", "any", 100000)).length).toBeLessThanOrEqual(100);
    expect((await search("", "any", null)).length).toBeGreaterThan(2);
  });

  it("applies its similarity threshold on a session's very first call", async () => {
    // The function sets pg_trgm.word_similarity_threshold. In a new session
    // pg_trgm's library is not loaded yet, so that setting starts out as a
    // placeholder. A typo scoring ~0.46 (default threshold 0.6) proves the
    // function's 0.4 took effect. The fixtures go in first and the search runs
    // on a clone (a new backend), so nothing has loaded pg_trgm before it.
    const seeded = new TestDb(await buildDb());
    await insertChannel(seeded, STAR, "Starred Karaoke", true);
    await insertVideos(seeded, FIXTURES);
    const searcher = (await joinAs(seeded, (await makeRoom(seeded)).code, "S")).user;
    const fresh = new TestDb(await seeded.pg.clone());
    await seeded.close();
    try {
      const rows = await fresh.rpc<SongRow>(searcher, "search_catalogue", {
        p_query: "bohemain rapsody",
      });
      expect(rows.map((r) => r.video_id)).toContain("bohemian001");
      // And outside the function the session still has pg_trgm's default.
      const [{ t }] = await fresh.sql<{ t: string }>(
        "select current_setting('pg_trgm.word_similarity_threshold') as t",
      );
      expect(t).toBe("0.6");
    } finally {
      await fresh.close();
    }
  }, 30_000);

  it("refuses a bad language and anon callers", async () => {
    await expectError(search("x", "fr"), "unknown");
    await expectError(
      db.rpc(null, "search_catalogue", { p_query: "hello" }, "anon"),
      /permission denied for function search_catalogue/,
    );
  });
});

describe("who may search", () => {
  it("a device in no room: not_joined", async () => {
    await expectError(db.rpc(newUser(), "search_catalogue", { p_query: "hello" }), "not_joined");
  });

  it("a member of an ended or idle room only: not_joined; any live room is enough", async () => {
    const a = await makeRoom(db);
    const ann = await joinAs(db, a.code, "Ann");
    expect(await db.rpc(ann.user, "search_catalogue", { p_query: "hello" })).not.toEqual([]);
    await ageRoom(db, a.roomId, 13);
    await expectError(db.rpc(ann.user, "search_catalogue", { p_query: "hello" }), "not_joined");
    await db.rpc(a.tv, "end_room", { p_room_id: a.roomId });
    await expectError(db.rpc(a.tv, "search_catalogue", { p_query: "hello" }), "not_joined");
    // Joining another live room restores it.
    await joinAs(db, (await makeRoom(db)).code, "Ann", ann.user);
    expect(await db.rpc(ann.user, "search_catalogue", { p_query: "hello" })).not.toEqual([]);
  });
});

describe("get_songs", () => {
  const get = (ids: string[] | null, who = user) =>
    db.rpc<SongRow>(who, "get_songs", { p_video_ids: ids });

  it("returns those songs in the order given, leaving out unknown and non-embeddable ids", async () => {
    const rows = await get([
      "someone0001",
      "nope0000000",
      "blocked0001",
      "bohemian001",
      "someone0001",
    ]);
    expect(rows.map((r) => r.video_id)).toEqual(["someone0001", "bohemian001"]);
    expect(rows[1]).toMatchObject({
      channel_title: "Starred Karaoke",
      starred_channel: true,
      artist: "Queen",
    });
  });

  it("includes any length (link-added Shorts are queueable)", async () => {
    expect((await get(["shortclip01"])).map((r) => r.video_id)).toEqual(["shortclip01"]);
  });

  it("empty or null: nothing; more than 100 ids: unknown", async () => {
    expect(await get([])).toEqual([]);
    expect(await get(null)).toEqual([]);
    await expectError(
      get(Array.from({ length: 101 }, (_, i) => `x${String(i).padStart(10, "0")}`)),
      "unknown",
    );
  });

  it("is for participants of a live room only; anon cannot execute it", async () => {
    await expectError(get(["bohemian001"], newUser()), "not_joined");
    await expectError(
      db.rpc(null, "get_songs", { p_video_ids: ["bohemian001"] }, "anon"),
      /permission denied for function get_songs/,
    );
  });
});

describe("query limits", () => {
  it("keeps at most 6 terms (the 7th and later are ignored)", async () => {
    // A long nonsense word with many distinct trigrams: counted, it sinks both
    // the full-text AND and the trigram similarity, so nothing matches.
    let seed = 11;
    const junk = Array.from({ length: 150 }, () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return "abcdefghijklmnopqrstuvwxyz"[seed % 26];
    }).join("");
    const six = "queen bohemian rhapsody karaoke version queen";
    expect(await ids(`${junk} ${six}`)).not.toContain("bohemian001"); // junk is among the first 6
    expect(await ids(`${six} ${junk}`)).toContain("bohemian001"); // junk is the 7th: ignored
  });

  it("drops 1-character terms when longer ones exist", async () => {
    // "a" alone would prefix-match everything; with "rhapsody" it is dropped.
    expect(await ids("a rhapsody")).toEqual(["bohemian001"]);
  });

  it("copes with huge input: only the first 400 characters are looked at", async () => {
    const long = "bohemian " + "x".repeat(100_000);
    const t0 = performance.now();
    expect(await ids(long)).toContain("bohemian001");
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("lengths", () => {
  it("leaves Shorts and compilations out of search; normal and unknown lengths stay", async () => {
    expect(await ids("bohemian")).not.toContain("shortclip01");
    expect(await ids("compilation")).not.toContain("hourmix0001");
    expect(await ids("medley")).toContain("medley00001");
    expect(await ids("")).not.toContain("shortclip01");
    // They stay in the catalogue (queueable by link).
    const rows = await db.sql(
      "select 1 from public.catalogue_videos where video_id in ('shortclip01', 'hourmix0001')",
    );
    expect(rows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// 20k rows: a sanity check on speed and on the plan, not a benchmark. PGlite
// is single-threaded WASM; the real project will be faster.
// ---------------------------------------------------------------------------
/**
 * Wall-clock limits are for a quiet machine: ENCORE_PERF_TESTS=1 turns them on. Without
 * it these tests check the query plans (which index each search uses), which don't
 * depend on how busy the box is.
 */
const PERF = /^(1|true|yes|on)$/i.test(process.env.ENCORE_PERF_TESTS ?? "");

describe("on a 20,000-row catalogue", () => {
  let big: TestDb;
  let who: string;

  beforeAll(async () => {
    big = new TestDb(await buildDb());
    who = (await joinAs(big, (await makeRoom(big)).code, "Searcher")).user;
    await insertChannel(big, STAR, "Starred Karaoke", true);
    await insertChannel(big, PLAIN, "Plain Karaoke", false);
    // Pseudo-words from syllables, so trigram statistics look like real text.
    await big.sql(`
      with syl as (
        select array['ka','ro','mi','lo','ve','sun','day','ni','gh','ba','by','sto','ne','rai','an',
                     'tel','mar','ce','li','on','dre','am','we','ho','me','fi','re','gold','sky','ta'] as en,
               array['รัก','เธอ','ใจ','ฝน','ดาว','คืน','ฟ้า','ทะเล','ลม','หนาว','ร้อน','ยิ้ม','น้ำ','ตา','บ้าน'] as th
      ),
      g as (
        select i,
          (i % 5 = 0) as thai,
          ((i::bigint * 7919) % 30) + 1 as a, ((i::bigint * 104729) % 30) + 1 as b, ((i::bigint * 1299709) % 30) + 1 as c,
          ((i::bigint * 15485863) % 30) + 1 as d, ((i::bigint * 32452843) % 15) + 1 as t1, ((i::bigint * 49979687) % 15) + 1 as t2,
          ((i::bigint * 86028121) % 15) + 1 as t3
        from generate_series(1, 20000) i
      ),
      w as (
        select g.i, g.thai,
          case when g.thai then syl.th[g.t1] || syl.th[g.t2] else initcap(syl.en[g.a] || syl.en[g.b]) end as artist,
          case when g.thai then syl.th[g.t3] || syl.th[g.t1] || syl.th[g.t2]
               else initcap(syl.en[g.c] || syl.en[g.d]) || ' ' || initcap(syl.en[g.b] || syl.en[g.a] || syl.en[g.c]) end as song
        from g, syl
      )
      insert into public.catalogue_videos (video_id, channel_id, raw_title, artist, song, language, embeddable, published_at)
      select 'z' || lpad(i::text, 10, '0'),
             case when i % 3 = 0 then '${STAR}' else '${PLAIN}' end,
             artist || ' - ' || song || case when thai then ' คาราโอเกะ' else ' (Karaoke Version)' end,
             artist, song, case when thai then 'th' else 'en' end,
             i % 97 <> 0,
             timestamptz '2026-01-01' + (i || ' minutes')::interval
      from w`);
    await insertVideos(big, FIXTURES);
    // VACUUM, not just ANALYZE: rows inserted after the GIN indexes were built
    // sit in each index's pending list until vacuum merges them, and the
    // planner prices that list so high it picks a sequential scan instead.
    // Autovacuum gives the real project this steady state.
    await big.sql("vacuum analyze public.catalogue_videos");
    await big.sql("vacuum analyze public.channels");
  }, 120_000);
  afterAll(async () => {
    await big?.close();
  });

  /** Runs the search with auto_explain on and returns rows, time and the inner plans. */
  async function explained(q: string, language = "any") {
    const notices: string[] = [];
    await big.pg.exec(`
      load 'auto_explain';
      set auto_explain.log_min_duration = 0;
      set auto_explain.log_nested_statements = on;
      set auto_explain.log_level = notice;
      set client_min_messages = notice;`);
    const t0 = performance.now();
    const rows = await big.as(
      who,
      async (tx) =>
        (
          await tx.query<SongRow>(
            "select * from public.search_catalogue($1, $2, 30)",
            [q, language],
            { onNotice: (n) => notices.push(n.message ?? "") },
          )
        ).rows,
    );
    const ms = performance.now() - t0;
    await big.pg.exec("set auto_explain.log_min_duration = -1; reset client_min_messages;");
    return { rows, ms, plan: notices.join("\n") };
  }

  it("has 20k rows", async () => {
    const [{ n }] = await big.sql<{ n: number }>(
      "select count(*)::int as n from public.catalogue_videos",
    );
    expect(n).toBeGreaterThanOrEqual(20_000);
  });

  it.each([
    ["exact", "bohemian rhapsody", "bohemian001"],
    ["typo", "bohemain rapsody", "bohemian001"],
    ["artist", "adele", "hellostar01"],
    ["thai", "คิดถึง", "khitthueng1"],
    ["thai fragment", "ใจเธอ", "khojai00001"],
  ])("%s query finds its song quickly and uses the GIN indexes", async (_label, q, expected) => {
    // Warm once (first call plans and loads the trigram library).
    await explained(q);
    const { rows, ms, plan } = await explained(q);
    expect(rows.map((r) => r.video_id)).toContain(expected);
    console.log(`search ${JSON.stringify(q)}: ${ms.toFixed(1)} ms, ${rows.length} rows`);
    if (PERF) expect(ms).toBeLessThan(1500);
    expect(plan).toMatch(/Bitmap Index Scan on catalogue_videos_search_trgm_idx/);
    expect(plan).not.toMatch(/Seq Scan on catalogue_videos/);
  });

  it("full-text also goes through its GIN index", async () => {
    const { plan } = await explained("bohemian rhapsody");
    expect(plan).toMatch(/Bitmap Index Scan on catalogue_videos_search_vector_idx/);
  });

  it("the empty query reads the default-list index instead of sorting the catalogue", async () => {
    for (const lang of ["any", "th"]) {
      await explained("", lang);
      const { plan, rows } = await explained("", lang);
      expect(rows).toHaveLength(30);
      expect(plan).toMatch(/Index Scan using catalogue_videos_default_list_idx/);
      expect(plan).not.toMatch(/Seq Scan on catalogue_videos/);
    }
  });

  it("broad and empty queries stay reasonable", async () => {
    // What makes them reasonable: an index, not a scan of the catalogue. "ka" (2 letters)
    // is below the trigram floor and scans by design (README, "Speed"); the UI waits for
    // 3 letters.
    const indexOf: Record<string, RegExp | null> = {
      ka: null,
      love: /catalogue_videos_search_(trgm|vector)_idx/,
      รัก: /catalogue_videos_search_trgm_idx/,
      "": /catalogue_videos_default_list_idx/,
    };
    for (const [q, index] of Object.entries(indexOf)) {
      await explained(q);
      const { rows, ms, plan } = await explained(q);
      console.log(`search ${JSON.stringify(q)}: ${ms.toFixed(1)} ms, ${rows.length} rows`);
      expect(rows.length).toBeGreaterThan(0);
      if (index) {
        expect(plan, q).toMatch(index);
        expect(plan, q).not.toMatch(/Seq Scan on catalogue_videos/);
      }
      if (PERF) expect(ms).toBeLessThan(3000);
    }
  }, 60_000);

  it("non-embeddable rows stay hidden at scale", async () => {
    const hidden = await big.sql<{ n: number }>(
      "select count(*)::int as n from public.catalogue_videos where not embeddable",
    );
    expect(hidden[0].n).toBeGreaterThan(100);
    const { rows } = await explained("");
    const blocked = new Set(
      (
        await big.sql<{ video_id: string }>(
          "select video_id from public.catalogue_videos where not embeddable",
        )
      ).map((r) => r.video_id),
    );
    expect(rows.filter((r) => blocked.has(r.video_id))).toEqual([]);
  });
});
