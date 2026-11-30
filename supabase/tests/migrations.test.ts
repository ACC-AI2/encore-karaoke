// @vitest-environment node
/**
 * The migrations as a whole: they apply in order, every table has RLS, every
 * function is locked down, the Realtime step is guarded, the down files undo
 * everything, and record_api_usage counts the quota day.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyFile,
  buildDb,
  expectError,
  migrationFiles,
  MIGRATIONS_DIR,
  rollbackFiles,
  ROLLBACKS_DIR,
  TestDb,
} from "./harness";

let db: TestDb;
beforeAll(async () => {
  db = new TestDb(await buildDb());
}, 30_000);
afterAll(async () => {
  await db?.close();
});

const CLIENT_RPCS = [
  "add_to_queue",
  "advance_queue",
  "claim_host",
  "claim_tv",
  "create_room",
  "demote_host",
  "end_room",
  "get_host_key",
  "get_membership",
  "get_song_list",
  "get_song_lists",
  "get_songs",
  "join_room",
  "move_queue_item",
  "open_room",
  "peek_room",
  "rate_song",
  "remove_participant",
  "remove_queue_item",
  "report_song",
  "restart_song",
  "room_snapshot",
  "rotate_host_key",
  "search_catalogue",
  "send_reaction",
  "set_locked",
  "set_playback",
  "set_theme",
  "skip_song",
];

describe("schema", () => {
  it("files are ordered and each has a down file", () => {
    const ups = migrationFiles();
    expect(ups.length).toBeGreaterThanOrEqual(8);
    const downs = rollbackFiles().map((f) => f.replace(".down.sql", ".sql"));
    expect([...downs].sort()).toEqual(ups);
  });

  it("every public table has RLS enabled", async () => {
    const rows = await db.sql<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' order by 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual([
      "api_usage",
      "api_user_usage",
      "catalogue_videos",
      "channels",
      "households",
      "library_files",
      "library_scans",
      "participants",
      "queue_item_reactions",
      "queue_items",
      "rating_events",
      "reactions",
      "room_code_misses",
      "room_secrets",
      "rooms",
      "search_fallbacks",
      "song_list_items",
      "song_lists",
      "song_ratings",
      "song_reports",
      "sync_state",
      "trusted_tv_devices",
      "video_failure_reports",
    ]);
    expect(rows.filter((r) => !r.relrowsecurity)).toEqual([]);
  });

  it("no table has an insert, update or delete policy", async () => {
    const rows = await db.sql<{ tablename: string; cmd: string }>(
      "select tablename, cmd from pg_policies where schemaname = 'public'",
    );
    expect(rows.every((r) => r.cmd === "SELECT")).toBe(true);
  });

  it("seeds exactly one household", async () => {
    expect(await db.sql("select id, name from public.households")).toEqual([
      { id: "00000000-0000-4000-8000-000000000001", name: "Home" },
    ]);
  });
});

describe("functions", () => {
  it("exactly the client RPCs are executable by authenticated; none by anon", async () => {
    const rows = await db.sql<{ proname: string; auth: boolean; anon: boolean }>(
      `select p.proname,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('anon', p.oid, 'execute') as anon
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' order by 1`,
    );
    expect(rows.filter((r) => r.auth).map((r) => r.proname)).toEqual(CLIENT_RPCS);
    expect(rows.filter((r) => r.anon)).toEqual([]);
  });

  it("private helpers are not executable by clients, except the RLS membership helper", async () => {
    const rows = await db.sql<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'private'
          and (has_function_privilege('authenticated', p.oid, 'execute')
               or has_function_privilege('anon', p.oid, 'execute'))`,
    );
    expect(rows.map((r) => r.proname)).toEqual(["my_room_ids"]);
  });

  it("every function in public and private has search_path set to exactly empty", async () => {
    const rows = await db.sql<{ name: string; definer: boolean; config: string[] | null }>(
      `select n.nspname || '.' || p.proname as name, p.prosecdef as definer, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'private')`,
    );
    expect(rows.filter((r) => r.definer).length).toBeGreaterThan(30);
    const wrong = rows.filter(
      (r) => JSON.stringify(r.config) !== JSON.stringify(['search_path=""']),
    );
    expect(wrong).toEqual([]);
  });

  it("client RPCs are security definer, search_catalogue included; the admin functions are invoker and service_role only", async () => {
    const rows = await db.sql<{ proname: string; auth: boolean }>(
      `select p.proname, has_function_privilege('authenticated', p.oid, 'execute') as auth
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and not p.prosecdef order by 1`,
    );
    // Invoker on purpose: they run with service_role's own grants.
    expect(rows).toEqual([
      { proname: "admin_add_to_song_list", auth: false },
      { proname: "admin_channel_stats", auth: false },
      { proname: "admin_delete_song_list", auth: false },
      { proname: "admin_duplicate_songs", auth: false },
      { proname: "admin_end_room", auth: false },
      { proname: "admin_get_song_list", auth: false },
      { proname: "admin_list_song_lists", auth: false },
      { proname: "admin_list_song_reports", auth: false },
      { proname: "admin_remove_from_song_list", auth: false },
      { proname: "admin_reorder_song_list", auth: false },
      { proname: "admin_reorder_song_lists", auth: false },
      { proname: "admin_resolve_song_reports", auth: false },
      { proname: "admin_search_catalogue", auth: false },
      { proname: "admin_song_report_counts", auth: false },
      { proname: "admin_update_video", auth: false },
      { proname: "admin_update_videos", auth: false },
      { proname: "admin_upsert_song_list", auth: false },
      { proname: "is_live_participant", auth: false },
      { proname: "library_files_by_paths", auth: false },
      { proname: "library_known_artists", auth: false },
      { proname: "library_reconcile_availability", auth: false },
    ]);
  });

  it(
    "functions the owner creates later in private are not executable by clients (0001's default)",
    { timeout: 30_000 },
    async () => {
      const scratch = new TestDb(await db.pg.clone());
      try {
        await scratch.pg.exec(
          "set session authorization app_owner; create function private.zz_new() returns int language sql as 'select 1'; reset session authorization;",
        );
        const [r] = await scratch.sql<{ pub: boolean; auth: boolean }>(
          `select has_function_privilege('public', 'private.zz_new()', 'execute') as pub,
                has_function_privilege('authenticated', 'private.zz_new()', 'execute') as auth`,
        );
        expect(r).toEqual({ pub: false, auth: false });
      } finally {
        await scratch.close();
      }
    },
  );

  it("the old function-level SET of a pg_trgm setting fails for a non-superuser (why search uses set_config)", async () => {
    // A fresh session (clone), the owner role, pg_trgm not yet loaded: exactly
    // the conditions under which the first version of 0006 failed.
    const scratch = new TestDb(await db.pg.clone());
    try {
      await scratch.pg.exec("set session authorization app_owner");
      await expect(
        scratch.pg.exec(
          "create function public.zz_old() returns int language sql set pg_trgm.word_similarity_threshold = '0.4' as 'select 1'",
        ),
      ).rejects.toThrow(/permission denied to set parameter "pg_trgm.word_similarity_threshold"/);
    } finally {
      await scratch.close();
    }
  });

  it("sets statement_timeout = 5s for authenticated", async () => {
    const [r] = await db.sql<{ cfg: string[] }>(
      "select rolconfig as cfg from pg_roles where rolname = 'authenticated'",
    );
    expect(r.cfg).toContain("statement_timeout=5s");
  });
});

describe("record_api_usage", () => {
  const record = (
    kind: string,
    count: number,
    role: "service_role" | "authenticated" = "service_role",
  ) =>
    db.rpcValue<number>(
      role === "authenticated" ? crypto.randomUUID() : null,
      "record_api_usage",
      { p_kind: kind, p_count: count },
      role,
    );

  it("adds to today's total and returns it; 0 reads it", async () => {
    expect(await record("units", 3)).toBe(3);
    expect(await record("units", 50)).toBe(53);
    expect(await record("search", 1)).toBe(1);
    expect(await record("units", 0)).toBe(53);
  });

  it("uses the YouTube quota day (Pacific time)", async () => {
    const [row] = await db.sql<{ same: boolean }>(
      `select day = (now() at time zone 'America/Los_Angeles')::date as same
         from public.api_usage where kind = 'units'`,
    );
    expect(row.same).toBe(true);
  });

  it("refuses bad input", async () => {
    await expectError(record("units", -1), "unknown");
    await expectError(record("bananas", 1), "unknown");
  });

  it("is service_role only", async () => {
    await expectError(
      record("units", 1, "authenticated"),
      /permission denied for function record_api_usage/,
    );
    await expectError(
      db.rpc(null, "record_api_usage", { p_kind: "units", p_count: 1 }, "anon"),
      /permission denied/,
    );
  });
});

describe("consume_user_quota", () => {
  const consume = (
    user: string,
    kind: string,
    limit: number,
    role: "service_role" | "authenticated" = "service_role",
  ) =>
    db.rpcValue<number | null>(
      role === "authenticated" ? user : null,
      "consume_user_quota",
      { p_user: user, p_kind: kind, p_limit: limit },
      role,
    );

  it("counts up to the limit, then returns null without counting", async () => {
    const user = crypto.randomUUID();
    expect(await consume(user, "search", 3)).toBe(1);
    expect(await consume(user, "search", 3)).toBe(2);
    expect(await consume(user, "search", 3)).toBe(3);
    expect(await consume(user, "search", 3)).toBeNull();
    expect(await consume(user, "search", 3)).toBeNull();
    const [r] = await db.sql<{ count: number }>(
      "select count from public.api_user_usage where user_id = $1 and kind = 'search'",
      [user],
    );
    expect(r.count).toBe(3);
    // Kinds and devices are counted separately.
    expect(await consume(user, "resolve", 3)).toBe(1);
    expect(await consume(crypto.randomUUID(), "search", 3)).toBe(1);
  });

  it("uses the Pacific quota day, and a limit below 1 consumes nothing", async () => {
    const user = crypto.randomUUID();
    expect(await consume(user, "search", 0)).toBeNull();
    expect(await db.sql("select 1 from public.api_user_usage where user_id = $1", [user])).toEqual(
      [],
    );
    await consume(user, "search", 5);
    const [r] = await db.sql<{ same: boolean }>(
      `select day = (now() at time zone 'America/Los_Angeles')::date as same
         from public.api_user_usage where user_id = $1`,
      [user],
    );
    expect(r.same).toBe(true);
  });

  it("refuses bad input", async () => {
    await expectError(consume(crypto.randomUUID(), "units", 5), "unknown");
  });

  it("is service_role only: not public, anon or authenticated", async () => {
    const user = crypto.randomUUID();
    await expectError(
      consume(user, "search", 5, "authenticated"),
      /permission denied for function consume_user_quota/,
    );
    await expectError(
      db.rpc(null, "consume_user_quota", { p_user: user, p_kind: "search", p_limit: 5 }, "anon"),
      /permission denied/,
    );
    const [r] = await db.sql<{ pub: boolean }>(
      "select has_function_privilege('public', 'public.consume_user_quota(uuid, text, integer)', 'execute') as pub",
    );
    expect(r.pub).toBe(false);
  });
});

describe("realtime", () => {
  it("adds rooms, participants, queue_items (0007) and reactions (0012) to supabase_realtime", async () => {
    const rows = await db.sql<{ tablename: string }>(
      "select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1",
    );
    expect(rows.map((r) => r.tablename)).toEqual([
      "participants",
      "queue_items",
      "reactions",
      "rooms",
    ]);
  });

  it("is harmless to re-run", async () => {
    await applyFile(db.pg, path.join(MIGRATIONS_DIR, "20261128100700_realtime.sql"));
    const rows = await db.sql(
      "select 1 from pg_publication_tables where pubname = 'supabase_realtime'",
    );
    expect(rows).toHaveLength(4);
  });

  it("skips cleanly where the publication does not exist", async () => {
    const bare = new TestDb(await buildDb({ publication: false }));
    try {
      expect(await bare.sql("select 1 from pg_publication")).toEqual([]);
    } finally {
      await bare.close();
    }
  }, 30_000);
});

describe("down files", () => {
  it("undo every migration in reverse, and the migrations then apply again", async () => {
    const scratch = new TestDb(await buildDb());
    try {
      // Some data, so the downs are tested against non-empty tables.
      await scratch.as(crypto.randomUUID(), (tx) =>
        tx.query("select * from public.create_room('christmas')"),
      );
      for (const f of rollbackFiles()) await applyFile(scratch.pg, path.join(ROLLBACKS_DIR, f));

      const left = await scratch.sql<{ name: string }>(
        `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind in ('r', 'v')
         union all
         select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
         union all
         select nspname from pg_namespace where nspname = 'private'
         union all
         select tablename from pg_publication_tables where pubname = 'supabase_realtime'`,
      );
      expect(left).toEqual([]);

      for (const f of migrationFiles()) await applyFile(scratch.pg, path.join(MIGRATIONS_DIR, f));
      expect(await scratch.sql("select 1 from public.households")).toHaveLength(1);
    } finally {
      await scratch.close();
    }
  }, 60_000);

  it("the seed migration is idempotent", async () => {
    await db.sql(
      "update public.channels set starred = false where channel_id = 'UCwTRjvjVge51X-ILJ4i22ew'",
    );
    await applyFile(db.pg, path.join(MIGRATIONS_DIR, "20261128100800_seed_channels.sql"));
    const [c] = await db.sql<{ starred: boolean }>(
      "select starred from public.channels where channel_id = 'UCwTRjvjVge51X-ILJ4i22ew'",
    );
    expect(c.starred).toBe(false); // a later edit is not overwritten
    expect(await db.sql("select 1 from public.sync_state")).toHaveLength(5);
  });
});
