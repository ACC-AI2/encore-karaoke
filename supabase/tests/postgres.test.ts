// @vitest-environment node
/**
 * Real Postgres (embedded-postgres: the PostgreSQL 17 server binaries, no
 * Docker, no sudo), for what PGlite cannot show:
 *
 * - supabase/apply.sh end to end, as a non-superuser owner, each file in its
 *   own psql session: dry run, apply, re-run, resume after a failure.
 * - Postgres 17 behaviour and a database created with en_US.UTF-8, the real
 *   project's collation/ctype (Thai trigram matching).
 * - Real concurrency, with two or more connections: double advance_queue,
 *   skip racing advance, parallel join_room misses from one device, colliding
 *   room codes, consume_user_quota at the limit.
 *
 * The cluster listens on localhost on a free port and lives in a temp dir that
 * is removed afterwards.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  insertVideos,
  migrationFiles,
  MIGRATIONS_DIR,
  OWNER,
  PROFILE,
  supabaseDatabaseSql,
  supabaseRolesSql,
} from "./harness";

const APPLY = path.resolve(MIGRATIONS_DIR, "../apply.sh");
const SUPER_PASSWORD = "super-" + crypto.randomUUID();
const OWNER_PASSWORD = "owner-" + crypto.randomUUID();

/** The parts of a node-postgres Client we use. */
interface PgClient {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}
type ClientCtor = new (config: Record<string, unknown>) => PgClient;

let cluster: EmbeddedPostgres;
let port: number;
let tmp: string;
let Client: ClientCtor;
const open: PgClient[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
}

async function connect(database: string, user = "postgres", password = SUPER_PASSWORD) {
  const c = new Client({ host: "127.0.0.1", port, user, password, database });
  await c.connect();
  open.push(c);
  return c;
}

/** A database with the Supabase stub (database part) and nothing else. */
async function makeDatabase(name: string) {
  const su = await connect("postgres");
  await su.query(`create database ${name} owner postgres template template0 locale 'en_US.UTF-8'`);
  const db = await connect(name);
  await db.query(supabaseDatabaseSql());
  return db;
}

function apply(database: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync("bash", [APPLY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      SUPABASE_DB_URL: `postgresql://${OWNER}:${encodeURIComponent(OWNER_PASSWORD)}@127.0.0.1:${port}/${database}`,
      ...env,
    } as unknown as NodeJS.ProcessEnv, // a minimal environment on purpose (Next's types require NODE_ENV)
    timeout: 120_000,
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** One request as `user`, PostgREST-style: begin, role, claims. Returns the open client. */
async function begin(c: PgClient, user: string | null, role = "authenticated") {
  await c.query("begin");
  await c.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify(user ? { sub: user, role } : { role }),
  ]);
  await c.query(`set local role ${role}`);
}

async function request<R = Record<string, unknown>>(
  c: PgClient,
  user: string | null,
  sql: string,
  params: unknown[] = [],
  role = "authenticated",
): Promise<R[]> {
  await begin(c, user, role);
  try {
    const { rows } = await c.query<R>(sql, params);
    await c.query("commit");
    return rows;
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
}

/** Resolves true if `p` is still pending after `ms`. */
async function stillPending(p: Promise<unknown>, ms = 300) {
  const marker = Symbol("pending");
  const r = await Promise.race([
    p.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((res) => setTimeout(() => res(marker), ms)),
  ]);
  return r === marker;
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "encore-pg-"));
  port = await freePort();
  cluster = new EmbeddedPostgres({
    databaseDir: path.join(tmp, "data"),
    user: "postgres",
    password: SUPER_PASSWORD,
    port,
    persistent: false,
    onLog: () => undefined,
    onError: () => undefined,
  });
  await cluster.initialise();
  await cluster.start();
  Client = cluster.getPgClient().constructor as unknown as ClientCtor;
  const su = await connect("postgres");
  await su.query(supabaseRolesSql());
  await su.query(`alter role ${OWNER} login password '${OWNER_PASSWORD}'`);
}, 120_000);

afterAll(async () => {
  for (const c of open) await c.end().catch(() => undefined);
  await cluster?.stop().catch(() => undefined);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}, 60_000);

// ---------------------------------------------------------------------------
describe("apply.sh", () => {
  let db: PgClient;
  beforeAll(async () => {
    db = await makeDatabase("encore");
  }, 60_000);

  it("--dry-run lists every file and creates nothing", async () => {
    const r = apply("encore", ["--dry-run"]);
    expect(r.code).toBe(0);
    for (const f of migrationFiles()) expect(r.out).toContain(f);
    const [t] = (
      await db.query<{ t: string | null }>(
        "select to_regclass('supabase_migrations.schema_migrations')::text as t",
      )
    ).rows;
    expect(t.t).toBeNull();
  });

  it("applies every migration as the non-superuser owner and records each one", async () => {
    const r = apply("encore");
    expect(r.out).toContain(`Applied ${migrationFiles().length} migration(s).`);
    expect(r.code).toBe(0);
    const rows = (
      await db.query<{ version: string; name: string; n: number }>(
        "select version, name, cardinality(statements) as n from supabase_migrations.schema_migrations order by version",
      )
    ).rows;
    expect(rows.map((x) => `${x.version}_${x.name}.sql`)).toEqual(migrationFiles());
    expect(rows.every((x) => x.n === 1)).toBe(true);
    const [owner] = (
      await db.query<{ o: string }>(
        "select tableowner as o from pg_tables where tablename = 'rooms'",
      )
    ).rows;
    expect(owner.o).toBe(OWNER);
    const [su] = (
      await db.query<{ s: boolean }>(
        `select rolsuper as s from pg_roles where rolname = '${OWNER}'`,
      )
    ).rows;
    expect(su.s).toBe(false);
  }, 60_000);

  it("the stored statements are the file's text", async () => {
    const f = migrationFiles()[0];
    const [r] = (
      await db.query<{ s: string }>(
        "select statements[1] as s from supabase_migrations.schema_migrations where version = $1",
        [f.slice(0, 14)],
      )
    ).rows;
    expect(r.s).toBe(readFileSync(path.join(MIGRATIONS_DIR, f), "utf8").replace(/\n$/, ""));
  });

  it("a second run applies nothing", () => {
    const dry = apply("encore", ["--dry-run"]);
    expect(dry.out).toContain("Nothing to apply");
    const r = apply("encore");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Nothing to apply");
  });

  it("never prints the password", () => {
    for (const r of [apply("encore"), apply("encore", ["--dry-run"]), apply("nosuchdb")]) {
      expect(r.out).not.toContain(OWNER_PASSWORD);
    }
  });

  it("resumes after a failure: the failed file leaves nothing behind", async () => {
    const rdb = await makeDatabase("encore_resume");
    const dir = path.join(tmp, "resume-migrations");
    mkdirSync(dir);
    const files = migrationFiles();
    // First three real files, then a broken fourth that creates something first.
    for (const f of files.slice(0, 3))
      copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    writeFileSync(
      path.join(dir, files[3]),
      "create table public.half_done (id int);\nselect this_function_does_not_exist();\n",
    );
    const first = apply("encore_resume", [], { ENCORE_MIGRATIONS_DIR: dir });
    expect(first.code).toBe(1);
    expect(first.out).toContain(`${files[3]} failed`);
    const recorded = (
      await rdb.query<{ version: string }>(
        "select version from supabase_migrations.schema_migrations order by 1",
      )
    ).rows;
    expect(recorded.map((r) => r.version)).toEqual(files.slice(0, 3).map((f) => f.slice(0, 14)));
    expect((await rdb.query("select to_regclass('public.half_done') as t")).rows[0]).toEqual({
      t: null,
    });

    // Fix the file, add the rest: the next run starts at the fourth.
    for (const f of files.slice(3)) copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    const dry = apply("encore_resume", ["--dry-run"], { ENCORE_MIGRATIONS_DIR: dir });
    expect(dry.out).toContain(`Pending (${files.length - 3})`);
    expect(dry.out).not.toContain(files[0]);
    const second = apply("encore_resume", [], { ENCORE_MIGRATIONS_DIR: dir });
    expect(second.code).toBe(0);
    expect(second.out).toContain(`Applied ${files.length - 3} migration(s).`);
  }, 60_000);

  it("refuses to run without SUPABASE_DB_URL", () => {
    const r = spawnSync("bash", [APPLY], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("SUPABASE_DB_URL is not set");
  });
});

// ---------------------------------------------------------------------------
describe("library curation (0009) on a database already at 0008, with data", () => {
  let db: PgClient;
  const files = migrationFiles();
  const curation = files.findIndex((f) => f.startsWith("20261128110000_"));

  beforeAll(async () => {
    db = await makeDatabase("encore_incremental");
    // The real project's state before 0009: 1-8 applied, catalogue synced.
    const dir = path.join(tmp, "upto-0008");
    mkdirSync(dir);
    for (const f of files.slice(0, curation))
      copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    const first = apply("encore_incremental", [], { ENCORE_MIGRATIONS_DIR: dir });
    expect(first.code).toBe(0);
    await db.query(
      `insert into public.catalogue_videos (video_id, channel_id, raw_title, artist, song, duration_seconds)
       values ('incrhello01', 'UCwTRjvjVge51X-ILJ4i22ew', 'Adele - Hello (Karaoke)', 'Adele', 'Hello', 300),
              ('incrbohem01', null, 'Queen - Bohemian Rhapsody', 'Queen', 'Bohemian Rhapsody', 360)`,
    );
  }, 60_000);

  it("apply.sh applies only the new migration; existing rows get the defaults", async () => {
    expect(curation).toBeGreaterThan(0);
    const dry = apply("encore_incremental", ["--dry-run"]);
    expect(dry.out).toContain(`Pending (${files.length - curation})`);
    expect(dry.out).toContain(files[curation]);
    const r = apply("encore_incremental");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Applied ${files.length - curation} migration(s).`);
    const rows = (
      await db.query<{
        video_id: string;
        hidden: boolean;
        locked: boolean;
        note: string | null;
        channel_starred: boolean;
      }>(
        "select video_id, hidden, locked, note, channel_starred from public.catalogue_videos order by 1",
      )
    ).rows;
    expect(rows).toEqual([
      { video_id: "incrbohem01", hidden: false, locked: false, note: null, channel_starred: false },
      { video_id: "incrhello01", hidden: false, locked: false, note: null, channel_starred: true },
    ]);
  }, 60_000);

  it("the curator flag works for service_role (a non-superuser) and the guard holds against an upsert", async () => {
    const c = await connect("encore_incremental");
    const edited = await request<{ song: string; locked: boolean }>(
      c,
      null,
      'select song, locked from public.admin_update_video(\'incrhello01\', \'{"song": "Hello (curated)", "note": "keep"}\')',
      [],
      "service_role",
    );
    expect(edited[0]).toEqual({ song: "Hello (curated)", locked: true });
    await request(
      c,
      null,
      `insert into public.catalogue_videos (video_id, raw_title, song, artist, duration_seconds)
       values ('incrhello01', 'Adele - Hello (new)', 'Hello', 'Adele', 301)
       on conflict (video_id) do update
         set raw_title = excluded.raw_title, song = excluded.song, artist = excluded.artist,
             duration_seconds = excluded.duration_seconds`,
      [],
      "service_role",
    );
    const [r] = (
      await db.query(
        "select song, raw_title, duration_seconds, locked, note from public.catalogue_videos where video_id = 'incrhello01'",
      )
    ).rows;
    expect(r).toEqual({
      song: "Hello (curated)",
      raw_title: "Adele - Hello (new)",
      duration_seconds: 301,
      locked: true,
      note: "keep",
    });
  });

  it("admin functions refuse authenticated on real Postgres too", async () => {
    const c = await connect("encore_incremental");
    await expect(
      request(c, crypto.randomUUID(), "select * from public.admin_channel_stats()"),
    ).rejects.toThrow(/permission denied for function admin_channel_stats/);
  });
});

// ---------------------------------------------------------------------------
describe("0010 on a database already at 0009, with a pasted link", () => {
  let db: PgClient;
  const files = migrationFiles();
  const at = files.findIndex((f) => f.startsWith("20261128120000_"));

  beforeAll(async () => {
    db = await makeDatabase("encore_at_0009");
    const dir = path.join(tmp, "upto-0009");
    mkdirSync(dir);
    for (const f of files.slice(0, at))
      copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    expect(apply("encore_at_0009", [], { ENCORE_MIGRATIONS_DIR: dir }).code).toBe(0);
    await db.query(
      `insert into public.catalogue_videos (video_id, raw_title, artist, song, source, duration_seconds)
       values ('linkpaste01', 'Someone - Pasted Song', 'Someone', 'Pasted Song', 'link', 200)`,
    );
  }, 60_000);

  it("applies alone; the pasted link leaves search but can still be queued; a curator can promote it", async () => {
    expect(at).toBeGreaterThan(0);
    const r = apply("encore_at_0009");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Applied ${files.length - at} migration(s).`);

    const c = await connect("encore_at_0009");
    const tv = crypto.randomUUID();
    const [room] = await request<{ room_id: string }>(
      c,
      tv,
      "select * from public.create_room('christmas')",
    );
    const search = async () =>
      (
        await request<{ video_id: string }>(
          c,
          tv,
          "select video_id from public.search_catalogue('pasted song')",
        )
      ).map((x) => x.video_id);
    expect(await search()).toEqual([]);
    await request(c, tv, "select public.add_to_queue($1, 'linkpaste01')", [room.room_id]);
    const [n] = await request<{ n: number }>(
      c,
      null,
      `select public.admin_update_videos(array['linkpaste01'], '{"source": "manual"}') as n`,
      [],
      "service_role",
    );
    expect(n.n).toBe(1);
    expect(await search()).toEqual(["linkpaste01"]);
  });
});

// ---------------------------------------------------------------------------
describe("0012 and 0013 on a database already at 0011, mid-party", () => {
  let db: PgClient;
  const files = migrationFiles();
  const at = files.findIndex((f) => f.startsWith("20261128140000_"));
  const tv = crypto.randomUUID();
  const guest = crypto.randomUUID();
  let roomId = "";
  let hostKey = "";
  let code = "";
  let playing = "";

  beforeAll(async () => {
    db = await makeDatabase("encore_at_0011");
    const dir = path.join(tmp, "upto-0011");
    mkdirSync(dir);
    for (const f of files.slice(0, at))
      copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    expect(apply("encore_at_0011", [], { ENCORE_MIGRATIONS_DIR: dir }).code).toBe(0);
    await db.query(
      `insert into public.catalogue_videos (video_id, raw_title, artist, song, duration_seconds)
       values ('upgsong0001', 'A - One (Karaoke)', 'A', 'One', 200),
              ('upgsong0002', 'B - Two (Karaoke)', 'B', 'Two', 200)`,
    );
    const c = await connect("encore_at_0011");
    const [room] = await request<{ room_id: string; code: string; host_key: string }>(
      c,
      tv,
      "select * from public.create_room('christmas')",
    );
    ({ room_id: roomId, code, host_key: hostKey } = room);
    await request(c, tv, "select public.open_room($1)", [roomId]);
    await request(c, guest, "select public.join_room($1, 'Ann', $2, $3)", [
      code,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    const [it] = await request<{ id: string }>(
      c,
      guest,
      "select (public.add_to_queue($1, 'upgsong0001')).id",
      [roomId],
    );
    playing = it.id;
    await request(c, guest, "select public.add_to_queue($1, 'upgsong0002')", [roomId]);
    await request(c, tv, "select public.advance_queue($1, null, 'done')", [roomId]);
  }, 60_000);

  it("apply.sh applies only 0012 and 0013; the party carries on with reactions, ratings and reports", async () => {
    expect(at).toBeGreaterThan(0);
    const r = apply("encore_at_0011");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Applied ${files.length - at} migration(s).`);

    const c = await connect("encore_at_0011");
    const host = crypto.randomUUID();
    await request(c, host, "select public.claim_host($1, $2, 'Sam', $3, $4)", [
      code,
      hostKey,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    await request(c, guest, "select public.send_reaction($1, '👏')", [roomId]);
    await request(c, host, "select public.rate_song($1, 4)", [playing]);
    await request(c, guest, "select public.report_song($1, 'upgsong0002', 'advert', 'ad first')", [
      roomId,
    ]);
    const [snap] = await request<{
      s: {
        queue: { id: string; crowdScore: number; ratingCount: number; myRating: number | null }[];
      };
    }>(c, host, "select public.room_snapshot($1) as s", [roomId]);
    expect(snap.s.queue[0]).toMatchObject({
      id: playing,
      crowdScore: 4,
      ratingCount: 1,
      myRating: 4,
    });
    const [col] = (
      await db.query<{ t: string }>(
        "select format_type(atttypid, atttypmod) as t from pg_attribute where attrelid = 'public.queue_items'::regclass and attname = 'crowd_score'",
      )
    ).rows;
    expect(col.t).toBe("numeric(2,1)");
    const [counts] = await request<{ c: unknown }>(
      c,
      null,
      "select public.admin_song_report_counts() as c",
      [],
      "service_role",
    );
    expect(counts.c).toEqual({ open: 1, dismissed: 0, actioned: 0 });
  });
});

// ---------------------------------------------------------------------------
describe("on PostgreSQL 17 with en_US.UTF-8", () => {
  let db: PgClient;
  let searcher: string;

  beforeAll(async () => {
    db = await connect("encore");
    searcher = crypto.randomUUID();
    const tv = crypto.randomUUID();
    const [room] = await request<{ code: string }>(
      db,
      tv,
      "select * from public.create_room('christmas')",
    );
    await request(db, searcher, "select public.join_room($1, 'S', $2, $3)", [
      room.code,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    // insertVideos expects the harness TestDb; reuse its SQL through a shim.
    await insertVideos(
      {
        sql: async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows,
      } as never,
      [
        {
          video_id: "khojai00001",
          artist: "หญิงลี ศรีจุมพล",
          song: "ขอใจเธอแลกเบอร์โทร",
          raw_title: "ขอใจเธอแลกเบอร์โทร - หญิงลี ศรีจุมพล คาราโอเกะ",
          language: "th",
        },
        {
          video_id: "thangfun001",
          artist: "อะตอม ชนกันต์",
          song: "ทางของฝุ่น",
          raw_title: "ทางของฝุ่น - อะตอม ชนกันต์ (คาราโอเกะ)",
          language: "th",
        },
        {
          video_id: "bohemian001",
          artist: "Queen",
          song: "Bohemian Rhapsody",
          raw_title: "Queen - Bohemian Rhapsody (Karaoke Version)",
        },
      ],
    );
  });

  it("really is 17 with en_US.UTF-8", async () => {
    const [r] = (
      await db.query<{ v: string; ctype: string }>(
        "select current_setting('server_version_num') as v, datctype as ctype from pg_database where datname = current_database()",
      )
    ).rows;
    expect(r.v.startsWith("17")).toBe(true);
    expect(r.ctype).toMatch(/^en_US\.UTF-?8$/i);
  });

  it("Thai trigrams work under en_US.UTF-8 (the README's post-apply check)", async () => {
    const [r] = (
      await db.query<{ n: number; ws: number }>(
        `select cardinality(extensions.show_trgm('ขอใจเธอแลกเบอร์โทร')) as n,
                extensions.word_similarity('ทางของฝุน', 'ทางของฝุ่น - อะตอม ชนกันต์') as ws`,
      )
    ).rows;
    expect(r.n).toBeGreaterThan(10);
    expect(r.ws).toBeGreaterThan(0.6);
  });

  it.each([
    ["Thai fragment inside an unspaced title", "ใจเธอ", "khojai00001"],
    ["Thai typo (missing tone mark)", "ทางของฝุน", "thangfun001"],
    ["English typo", "bohemain rapsody", "bohemian001"],
  ])("search_catalogue: %s", async (_label, q, expected) => {
    // A new connection each time: pg_trgm not yet loaded in that session.
    const c = await connect("encore");
    const rows = await request<{ video_id: string }>(
      c,
      searcher,
      "select video_id from public.search_catalogue($1)",
      [q],
    );
    expect(rows.map((r) => r.video_id)).toContain(expected);
  });

  it("the old function-level SET fails here too, for the non-superuser owner in a fresh session", async () => {
    const c = await connect("encore", OWNER, OWNER_PASSWORD);
    await expect(
      c.query(
        "create function public.zz_old() returns int language sql set pg_trgm.word_similarity_threshold = '0.4' as 'select 1'",
      ),
    ).rejects.toThrow(/permission denied to set parameter/);
  });

  it("0004's statement_timeout block applied, and skips with a notice where not permitted", async () => {
    const [r] = (
      await db.query<{ cfg: string[] }>(
        "select rolconfig as cfg from pg_roles where rolname = 'authenticated'",
      )
    ).rows;
    expect(r.cfg).toContain("statement_timeout=5s");
    // The exact DO block from the migration, run by a role that may not alter `authenticated`.
    const sql = readFileSync(path.join(MIGRATIONS_DIR, "20261128100400_rls.sql"), "utf8");
    const block = sql.slice(sql.indexOf("do $$\nbegin\n  alter role authenticated"));
    const su = await connect("encore");
    await su.query("create role weak_owner nosuperuser");
    await su.query("begin");
    await su.query("set local session authorization weak_owner");
    await su.query(block); // must not throw
    await su.query("rollback");
  });
});

// ---------------------------------------------------------------------------
describe("concurrency (separate connections)", () => {
  let setup: PgClient;
  const vids = Array.from({ length: 6 }, (_, i) => `cc${String(i).padStart(9, "0")}`);

  beforeAll(async () => {
    setup = await connect("encore");
    await setup.query(
      `insert into public.catalogue_videos (video_id, raw_title, song)
       select v, 'Song ' || v, 'Song ' || v from unnest($1::text[]) v`,
      [vids],
    );
  });

  async function party(n: number) {
    const tv = crypto.randomUUID();
    const host = crypto.randomUUID();
    const guest = crypto.randomUUID();
    const [room] = await request<{ room_id: string; code: string; host_key: string }>(
      setup,
      tv,
      "select * from public.create_room('christmas')",
    );
    await request(setup, tv, "select public.open_room($1)", [room.room_id]);
    await request(setup, host, "select public.claim_host($1, $2, 'Sam', $3, $4)", [
      room.code,
      room.host_key,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    await request(setup, guest, "select public.join_room($1, 'Ann', $2, $3)", [
      room.code,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    const items: string[] = [];
    for (let i = 0; i < n; i++) {
      const [it] = await request<{ id: string }>(
        setup,
        guest,
        "select (public.add_to_queue($1, $2)).id",
        [room.room_id, vids[i]],
      );
      items.push(it.id);
    }
    return { tv, host, guest, roomId: room.room_id, items };
  }

  const status = async (id: string) =>
    (
      await setup.query<{ status: string }>("select status from public.queue_items where id = $1", [
        id,
      ])
    ).rows[0].status;

  it("two advance_queue calls for the same item: the second waits, then is a no-op", async () => {
    const p = await party(3);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    const [c1, c2] = [await connect("encore"), await connect("encore")];

    await begin(c1, p.tv);
    const r1 = await c1.query<{ a: string }>("select public.advance_queue($1, $2, 'done') as a", [
      p.roomId,
      p.items[0],
    ]);
    await begin(c2, p.tv);
    const second = c2.query<{ a: string }>("select public.advance_queue($1, $2, 'done') as a", [
      p.roomId,
      p.items[0],
    ]);
    expect(await stillPending(second)).toBe(true); // blocked on the room row lock
    await c1.query("commit");
    const r2 = await second;
    await c2.query("commit");

    expect(r1.rows[0].a).toBe(p.items[1]);
    expect(r2.rows[0].a).toBe(p.items[1]); // saw the new current item: no-op
    expect([await status(p.items[0]), await status(p.items[1]), await status(p.items[2])]).toEqual([
      "done",
      "playing",
      "queued",
    ]);
  });

  it("skip_song racing advance_queue for the same item: exactly one song moves on", async () => {
    const p = await party(3);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    const [c1, c2] = [await connect("encore"), await connect("encore")];

    await begin(c1, p.host);
    await c1.query("select public.skip_song($1, $2)", [p.roomId, p.items[0]]);
    await begin(c2, p.tv);
    const adv = c2.query("select public.advance_queue($1, $2, 'done')", [p.roomId, p.items[0]]);
    expect(await stillPending(adv)).toBe(true);
    await c1.query("commit");
    await adv;
    await c2.query("commit");

    expect([await status(p.items[0]), await status(p.items[1]), await status(p.items[2])]).toEqual([
      "skipped",
      "playing",
      "queued",
    ]);
  });

  it("12 parallel wrong-code join_room calls from one device: exactly 10 misses recorded", async () => {
    const user = crypto.randomUUID();
    const clients = await Promise.all(Array.from({ length: 12 }, () => connect("encore")));
    const results = await Promise.all(
      clients.map((c) =>
        request<{ r: { error: string } }>(
          c,
          user,
          "select public.join_room('QQQQ', 'A', $1, $2) as r",
          [PROFILE.p_avatar, PROFILE.p_colour],
        ),
      ),
    );
    const errors = results.map((rows) => rows[0].r.error).sort();
    expect(errors.filter((e) => e === "room_not_found")).toHaveLength(10);
    expect(errors.filter((e) => e === "too_many_attempts")).toHaveLength(2);
    const [m] = (
      await setup.query<{ n: number }>(
        "select count(*)::int as n from public.room_code_misses where user_id = $1",
        [user],
      )
    ).rows;
    expect(m.n).toBe(10);
  });

  it("two create_room calls drawing the same code: the second waits, retries and gets another", async () => {
    const [c1, c2] = [await connect("encore"), await connect("encore")];
    await begin(c1, crypto.randomUUID());
    await c1.query("select setseed(0.61)");
    const [a] = (
      await c1.query<{ code: string }>("select code from public.create_room('christmas')")
    ).rows;
    await begin(c2, crypto.randomUUID());
    await c2.query("select setseed(0.61)");
    const second = c2.query<{ code: string }>("select code from public.create_room('christmas')");
    expect(await stillPending(second)).toBe(true); // waiting on the unique index entry
    await c1.query("commit");
    const [b] = (await second).rows;
    await c2.query("commit");
    expect(b.code).not.toBe(a.code);
    const live = (
      await setup.query<{ code: string }>(
        "select code from public.rooms where code = any($1) and status <> 'ended'",
        [[a.code, b.code]],
      )
    ).rows;
    expect(live.map((r) => r.code).sort()).toEqual([a.code, b.code].sort());
  });

  it("admin_end_room waits for an in-flight advance_queue, then ends the room consistently", async () => {
    const p = await party(3);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    const [c1, c2] = [await connect("encore"), await connect("encore")];
    await begin(c1, p.tv);
    await c1.query("select public.advance_queue($1, $2, 'done')", [p.roomId, p.items[0]]);
    await begin(c2, null, "service_role");
    const end = c2.query("select public.admin_end_room($1)", [p.roomId]);
    expect(await stillPending(end)).toBe(true); // waiting on the room row
    await c1.query("commit");
    await end;
    await c2.query("commit");
    const [room] = (
      await setup.query<{ status: string; current_item_id: string | null }>(
        "select status, current_item_id from public.rooms where id = $1",
        [p.roomId],
      )
    ).rows;
    expect(room).toEqual({ status: "ended", current_item_id: null });
    // The song the advance started was recorded as done by the end.
    expect([await status(p.items[0]), await status(p.items[1]), await status(p.items[2])]).toEqual([
      "done",
      "done",
      "queued",
    ]);
  });

  it("two consume_user_quota calls at the limit: one gets the last unit, the other null", async () => {
    const user = crypto.randomUUID();
    for (let i = 0; i < 4; i++) {
      await request(
        setup,
        null,
        "select public.consume_user_quota($1, 'search', 5)",
        [user],
        "service_role",
      );
    }
    const [c1, c2] = [await connect("encore"), await connect("encore")];
    await begin(c1, null, "service_role");
    const r1 = await c1.query<{ n: number | null }>(
      "select public.consume_user_quota($1, 'search', 5) as n",
      [user],
    );
    await begin(c2, null, "service_role");
    const second = c2.query<{ n: number | null }>(
      "select public.consume_user_quota($1, 'search', 5) as n",
      [user],
    );
    expect(await stillPending(second)).toBe(true); // waiting on the counter row
    await c1.query("commit");
    const r2 = await second;
    await c2.query("commit");
    expect(r1.rows[0].n).toBe(5);
    expect(r2.rows[0].n).toBeNull();
    const [row] = (
      await setup.query<{ count: number }>(
        "select count from public.api_user_usage where user_id = $1",
        [user],
      )
    ).rows;
    expect(row.count).toBe(5);
  });

  it("8 parallel send_reaction calls from one device: exactly 4 stored, 4 too_fast", async () => {
    const p = await party(1);
    const clients = await Promise.all(Array.from({ length: 8 }, () => connect("encore")));
    const results = await Promise.allSettled(
      clients.map((c) => request(c, p.guest, "select public.send_reaction($1, '🔥')", [p.roomId])),
    );
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused.map((r) => (r.reason as Error).message)).toEqual(Array(4).fill("too_fast"));
    const [n] = (
      await setup.query<{ n: number }>(
        "select count(*)::int as n from public.reactions where room_id = $1",
        [p.roomId],
      )
    ).rows;
    expect(n.n).toBe(4);
  });

  it("25 people in one room tapping at once: the room ceiling lets exactly 20 through", async () => {
    const p = await party(0);
    const [room] = (
      await setup.query<{ code: string }>("select code from public.rooms where id = $1", [p.roomId])
    ).rows;
    const people = Array.from({ length: 25 }, () => crypto.randomUUID());
    for (const [i, u] of people.entries()) {
      await request(setup, u, "select public.join_room($1, $2, $3, $4)", [
        room.code,
        `Tapper ${i}`,
        PROFILE.p_avatar,
        PROFILE.p_colour,
      ]);
    }
    const clients = await Promise.all(people.map(() => connect("encore")));
    const results = await Promise.allSettled(
      clients.map((c, i) =>
        request(c, people[i], "select public.send_reaction($1, '🎉')", [p.roomId]),
      ),
    );
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(20);
    expect(
      results
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => (r.reason as Error).message),
    ).toEqual(Array(5).fill("too_fast"));
    const [n] = (
      await setup.query<{ n: number }>(
        "select count(*)::int as n from public.reactions where room_id = $1",
        [p.roomId],
      )
    ).rows;
    expect(n.n).toBe(20);
  });

  it("parallel score flips from one device on two songs: exactly 3 changes land", async () => {
    const p = await party(2);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    await request(setup, p.tv, "select public.advance_queue($1, $2, 'done')", [
      p.roomId,
      p.items[0],
    ]);
    // Both songs are open (0 done, 1 playing). Six different scores in parallel.
    const calls = [1, 2, 3, 4, 5, 1].map((score, i) => ({ score, item: p.items[i % 2] }));
    const clients = await Promise.all(calls.map(() => connect("encore")));
    const results = await Promise.allSettled(
      clients.map((c, i) =>
        request(c, p.host, "select public.rate_song($1, $2)", [calls[i].item, calls[i].score]),
      ),
    );
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    const refused = results
      .filter((r): r is PromiseRejectedResult => r.status === "rejected")
      .map((r) => (r.reason as Error).message);
    // Some calls may land as same-score no-ops; none may push past 3 changes.
    expect(refused.every((m) => m === "too_fast")).toBe(true);
    const [ev] = (
      await setup.query<{ n: number }>(
        `select count(*)::int as n from public.rating_events e
           join public.participants p on p.id = e.participant_id
          where p.user_id = $1 and p.room_id = $2`,
        [p.host, p.roomId],
      )
    ).rows;
    expect(ev.n).toBe(3);
    expect(results.length - refused.length).toBeGreaterThanOrEqual(3);
  });

  it("rate_song waits for an in-flight advance_queue, then sees the window it left", async () => {
    const p = await party(3);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]); // 0 plays
    await request(setup, p.tv, "select public.advance_queue($1, $2, 'done')", [
      p.roomId,
      p.items[0],
    ]); // 1 plays
    const [c1, c2] = [await connect("encore"), await connect("encore")];
    await begin(c1, p.tv);
    await c1.query("select public.advance_queue($1, $2, 'done')", [p.roomId, p.items[1]]); // 1 done: 0 closes
    await begin(c2, p.host);
    const rating = c2.query("select public.rate_song($1, 5)", [p.items[0]]);
    rating.catch(() => undefined);
    expect(await stillPending(rating)).toBe(true); // waiting on the room row
    await c1.query("commit");
    await expect(rating).rejects.toThrow("rating_closed");
    await c2.query("rollback");
  });

  it("rate_song: a removed guest or a stranger is refused without waiting on a locked room row", async () => {
    const p = await party(1);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    const removed = crypto.randomUUID();
    const [room] = (
      await setup.query<{ code: string }>("select code from public.rooms where id = $1", [p.roomId])
    ).rows;
    await request(setup, removed, "select public.join_room($1, 'Gone', $2, $3)", [
      room.code,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    const [gone] = (
      await setup.query<{ id: string }>(
        "select id from public.participants where room_id = $1 and user_id = $2",
        [p.roomId, removed],
      )
    ).rows;
    await request(setup, p.host, "select public.remove_participant($1, $2)", [p.roomId, gone.id]);

    const holder = await connect("encore");
    await holder.query("begin");
    await holder.query("select 1 from public.rooms where id = $1 for update", [p.roomId]);
    const [c1, c2, c3] = [
      await connect("encore"),
      await connect("encore"),
      await connect("encore"),
    ];
    const byRemoved = request(c1, removed, "select public.rate_song($1, 5)", [p.items[0]]);
    const byStranger = request(c2, crypto.randomUUID(), "select public.rate_song($1, 5)", [
      p.items[0],
    ]);
    const byHost = request(c3, p.host, "select public.rate_song($1, 5)", [p.items[0]]);
    for (const pr of [byRemoved, byStranger, byHost]) pr.catch(() => undefined);
    await expect(byRemoved).rejects.toThrow("removed");
    await expect(byStranger).rejects.toThrow("not_joined");
    expect(await stillPending(byHost)).toBe(true); // a member does wait for the room row
    await holder.query("rollback");
    await byHost;
    for (const c of [holder, c1, c2, c3]) await c.end().catch(() => undefined);
  });

  it("five identities flooding in parallel: every change within its own limit lands, a sixth is never refused", async () => {
    const p = await party(2);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    await request(setup, p.tv, "select public.advance_queue($1, $2, 'done')", [
      p.roomId,
      p.items[0],
    ]);
    const [room] = (
      await setup.query<{ code: string }>("select code from public.rooms where id = $1", [p.roomId])
    ).rows;
    const people = Array.from({ length: 6 }, () => crypto.randomUUID());
    for (const [i, u] of people.entries()) {
      await request(setup, u, "select public.join_room($1, $2, $3, $4)", [
        room.code,
        `Rater ${i}`,
        PROFILE.p_avatar,
        PROFILE.p_colour,
      ]);
    }
    // Flooders: 3 changes each (their limit), on two open songs. The sixth: one each.
    const calls = people.slice(0, 5).flatMap((u) => [
      { u, item: p.items[0], score: 1 },
      { u, item: p.items[1], score: 1 },
      { u, item: p.items[1], score: 2 },
    ]);
    calls.push(
      { u: people[5], item: p.items[0], score: 5 },
      { u: people[5], item: p.items[1], score: 5 },
    );
    const clients = await Promise.all(calls.map(() => connect("encore")));
    const results = await Promise.allSettled(
      clients.map((c, i) =>
        request(c, calls[i].u, "select public.rate_song($1, $2)", [calls[i].item, calls[i].score]),
      ),
    );
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const [b] = (
      await setup.query<{ n: number }>(
        "select count(*)::int as n from public.rating_events where room_id = $1 and broadcast",
        [p.roomId],
      )
    ).rows;
    expect(b.n).toBeLessThanOrEqual(10);
    const [snap] = await request<{
      s: {
        queue: { id: string; crowdScore: number; ratingCount: number }[];
        history: { id: string; crowdScore: number; ratingCount: number }[];
      };
    }>(setup, people[5], "select public.room_snapshot($1) as s", [p.roomId]);
    const all = [...snap.s.queue, ...snap.s.history];
    // Parallel re-rates of one song by one flooder land in either order, so
    // compare with song_ratings itself: the snapshot is exactly what is stored.
    const truth = (
      await setup.query<{ id: string; mean: string; n: number }>(
        `select item_id as id, round(avg(score), 1)::text as mean, count(*)::int as n
           from public.song_ratings where item_id = any($1) group by item_id`,
        [p.items],
      )
    ).rows;
    expect(truth.map((t) => t.n)).toEqual([6, 6]);
    for (const t of truth) {
      expect(all.find((x) => x.id === t.id)).toMatchObject({
        crowdScore: Number(t.mean),
        ratingCount: 6,
      });
    }
  });

  it("two raters at once on the same song: both counted, the mean is right", async () => {
    const p = await party(1);
    const other = crypto.randomUUID();
    const [room] = (
      await setup.query<{ code: string }>("select code from public.rooms where id = $1", [p.roomId])
    ).rows;
    await request(setup, other, "select public.join_room($1, 'Bea', $2, $3)", [
      room.code,
      PROFILE.p_avatar,
      PROFILE.p_colour,
    ]);
    await request(setup, p.tv, "select public.advance_queue($1, null, 'done')", [p.roomId]);
    const [c1, c2] = [await connect("encore"), await connect("encore")];
    await begin(c1, p.host);
    await c1.query("select public.rate_song($1, 5)", [p.items[0]]);
    await begin(c2, other);
    const second = c2.query("select public.rate_song($1, 2)", [p.items[0]]);
    expect(await stillPending(second)).toBe(true); // waiting on the item row
    await c1.query("commit");
    await second;
    await c2.query("commit");
    const [q] = (
      await setup.query<{ s: string; n: number }>(
        "select crowd_score::text as s, rating_count as n from public.queue_items where id = $1",
        [p.items[0]],
      )
    ).rows;
    expect(q).toEqual({ s: "3.5", n: 2 });
  });

  it("25 parallel report_song calls for new videos from one device: exactly 20 stored", async () => {
    const p = await party(0);
    const ids = Array.from({ length: 25 }, (_, i) => `rp${String(i).padStart(9, "0")}`);
    await setup.query(
      `insert into public.catalogue_videos (video_id, raw_title, song)
       select v, 'Song ' || v, 'Song ' || v from unnest($1::text[]) v`,
      [ids],
    );
    const clients = await Promise.all(ids.map(() => connect("encore")));
    const results = await Promise.allSettled(
      clients.map((c, i) =>
        request(c, p.guest, "select public.report_song($1, $2, 'advert')", [p.roomId, ids[i]]),
      ),
    );
    await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(20);
    expect(
      results
        .filter((r): r is PromiseRejectedResult => r.status === "rejected")
        .map((r) => (r.reason as Error).message),
    ).toEqual(Array(5).fill("too_many_reports"));
  });
});
