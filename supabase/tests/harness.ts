/**
 * PGlite harness for the Supabase migrations (ARCHITECTURE.md decision 10).
 *
 * Builds what a Supabase project provides before our migrations run, then
 * applies every file in supabase/migrations in order the way they will be
 * applied for real: as a NON-superuser role that owns the objects
 * (`app_owner`, with BYPASSRLS like Supabase's `postgres`), each file in a
 * fresh session (a PGlite clone is a new backend), one transaction per file.
 * The built database is cached under node_modules/.cache (keyed by the stub,
 * the migrations and the PGlite version); each test file gets a clone.
 *
 * `as(user, fn)` runs `fn` the way PostgREST runs a request: one transaction,
 * `set local role authenticated`, and the JWT claims in `request.jwt.claims`.
 *
 * What this cannot reproduce (see supabase/README.md, "Unverified"): the real
 * auth schema, Realtime, PostgREST, and concurrency (one connection). The
 * embedded-postgres suite (postgres.test.ts) covers Postgres 17, en_US.UTF-8,
 * apply.sh and concurrency.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite, type PGliteInterface, type Transaction } from "@electric-sql/pglite";
import { expect } from "vitest";
import { auto_explain } from "@electric-sql/pglite/contrib/auto_explain";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, "../migrations");
export const ROLLBACKS_DIR = path.resolve(here, "../rollbacks");
const CACHE_DIR = path.resolve(here, "../../node_modules/.cache/encore-pglite");

export const HOUSEHOLD_ID = "00000000-0000-4000-8000-000000000001";

/** The role that owns and applies the migrations (Supabase: `postgres`, not a superuser). */
export const OWNER = "app_owner";

/**
 * The parts of a fresh Supabase project our migrations rely on, run as a
 * superuser. auth.uid() mirrors Supabase's definition (claim `sub`, from the
 * newer single `request.jwt.claim.sub` setting or the `request.jwt.claims`
 * JSON). Default privileges mirror Supabase's for objects the owner creates
 * in public: tables, sequences and functions all granted to the API roles.
 * Shared with the embedded-postgres suite.
 */
export function supabaseStubSql({ publication = true } = {}) {
  return supabaseRolesSql() + supabaseDatabaseSql({ publication });
}

/** Cluster-wide part of the stub (roles exist once per cluster). */
export function supabaseRolesSql() {
  return `
  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;
  create role ${OWNER} nosuperuser createrole bypassrls noinherit;
  -- Like Supabase's postgres: may administer the API roles (alter role ... set).
  grant anon, authenticated, service_role to ${OWNER} with admin true, inherit false, set false;
  `;
}

/** Per-database part of the stub. */
export function supabaseDatabaseSql({ publication = true } = {}) {
  return `
  do $do$ begin
    execute format('grant create on database %I to ${OWNER}', current_database());
  end $do$;

  create schema auth;
  grant usage on schema auth to anon, authenticated, service_role, ${OWNER};

  create function auth.uid() returns uuid language sql stable as $$
    select coalesce(
      nullif(current_setting('request.jwt.claim.sub', true), ''),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
    )::uuid
  $$;
  create function auth.role() returns text language sql stable as $$
    select coalesce(
      nullif(current_setting('request.jwt.claim.role', true), ''),
      (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
    )::text
  $$;
  grant execute on function auth.uid(), auth.role() to anon, authenticated, service_role, ${OWNER};

  create schema extensions authorization ${OWNER};
  grant usage on schema extensions to anon, authenticated, service_role;

  grant usage, create on schema public to ${OWNER};
  grant usage on schema public to anon, authenticated, service_role;

  alter default privileges for role ${OWNER} in schema public
    grant all on tables to anon, authenticated, service_role;
  alter default privileges for role ${OWNER} in schema public
    grant all on sequences to anon, authenticated, service_role;
  alter default privileges for role ${OWNER} in schema public
    grant all on functions to anon, authenticated, service_role;

  ${publication ? `create publication supabase_realtime; alter publication supabase_realtime owner to ${OWNER};` : ""}
  `;
}

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{14}_.+\.sql$/.test(f))
    .sort();
}

export function rollbackFiles(): string[] {
  return readdirSync(ROLLBACKS_DIR)
    .filter((f) => /^\d{14}_.+\.down\.sql$/.test(f))
    .sort()
    .reverse();
}

/**
 * Apply one SQL file as the owner, in its own transaction (like psql
 * --single-transaction). Call it on a fresh session to match a real apply.
 */
export async function applyFile(pg: PGliteInterface, file: string): Promise<void> {
  const sql = readFileSync(file, "utf8");
  await pg.exec(`set session authorization ${OWNER}`);
  try {
    await pg.exec(`begin;\n${sql}\ncommit;`);
  } catch (error) {
    await pg.exec("rollback").catch(() => undefined);
    throw new Error(`${path.basename(file)}: ${(error as Error).message}`);
  } finally {
    await pg.exec("reset session authorization; reset search_path;");
  }
}

const EXTENSIONS = { pg_trgm, auto_explain };

export interface BuildOptions {
  /** Create the supabase_realtime publication first, as Supabase does. */
  publication?: boolean;
  /** Apply the migrations (default true). */
  migrate?: boolean;
  /** Apply only the migrations whose file name sorts before this one (the database before it). */
  before?: string;
}

/** Applies each migration in a new session (clone), as the owner. */
async function buildFresh({
  publication = true,
  migrate = true,
  before,
}: BuildOptions): Promise<PGlite> {
  let pg: PGlite = await PGlite.create({ extensions: EXTENSIONS });
  await pg.exec(supabaseStubSql({ publication }));
  if (!migrate) return pg;
  for (const f of migrationFiles().filter((m) => before === undefined || m < before)) {
    const next = (await pg.clone()) as PGlite;
    await pg.close();
    pg = next;
    await applyFile(pg, path.join(MIGRATIONS_DIR, f));
  }
  return pg;
}

function cacheKey(opts: BuildOptions) {
  const h = createHash("sha256");
  h.update(JSON.stringify(opts));
  h.update(supabaseStubSql(opts));
  h.update(
    readFileSync(path.resolve(here, "../../node_modules/@electric-sql/pglite/package.json")),
  );
  for (const f of migrationFiles()) h.update(f).update(readFileSync(path.join(MIGRATIONS_DIR, f)));
  return h.digest("hex").slice(0, 24);
}

/** A database with the stub and (by default) every migration applied. Cached on disk. */
export async function buildDb(opts: BuildOptions = {}): Promise<PGlite> {
  const file = path.join(CACHE_DIR, `${cacheKey(opts)}.tar.gz`);
  try {
    const dump = readFileSync(file);
    return await PGlite.create({ extensions: EXTENSIONS, loadDataDir: new Blob([dump]) });
  } catch {
    // Not cached yet (or unreadable): build it.
  }
  const pg = await buildFresh(opts);
  const dump = Buffer.from(await (await pg.dumpDataDir("gzip")).arrayBuffer());
  mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, dump);
  renameSync(tmp, file);
  await pg.close();
  return PGlite.create({ extensions: EXTENSIONS, loadDataDir: new Blob([dump]) });
}

let base: Promise<PGlite> | undefined;

/** A migrated database: a clone (new session) of one loaded once per test file. */
export async function freshDb(): Promise<TestDb> {
  base ??= buildDb();
  const pg = await (await base).clone();
  return new TestDb(pg);
}

export type Role = "authenticated" | "anon" | "service_role";
export type Args = Record<string, unknown>;

export class TestDb {
  constructor(public readonly pg: PGliteInterface) {}

  /** Run `fn` as `userId` (null: no session) in one transaction, like a PostgREST request. */
  async as<T>(
    userId: string | null,
    fn: (tx: Transaction) => Promise<T>,
    role: Role = "authenticated",
  ): Promise<T> {
    return this.pg.transaction(async (tx) => {
      const claims = userId ? { sub: userId, role, is_anonymous: true } : { role };
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await tx.exec(`set local role ${role}`);
      return fn(tx);
    });
  }

  /** Call `public.<fn>(name => value, ...)` as `userId`; returns the rows. */
  async rpc<R = Record<string, unknown>>(
    userId: string | null,
    fn: string,
    args: Args = {},
    role: Role = "authenticated",
  ): Promise<R[]> {
    if (!/^[a-z_]+$/.test(fn)) throw new Error(`bad function name ${fn}`);
    const names = Object.keys(args);
    names.forEach((n) => {
      if (!/^[a-z_]+$/.test(n)) throw new Error(`bad argument name ${n}`);
    });
    const list = names.map((n, i) => `${n} => $${i + 1}`).join(", ");
    return this.as(
      userId,
      async (tx) =>
        (await tx.query<R>(`select * from public.${fn}(${list})`, Object.values(args))).rows,
      role,
    );
  }

  /** Like rpc, for functions returning one scalar: the value. */
  async rpcValue<T = unknown>(userId: string | null, fn: string, args: Args = {}, role?: Role) {
    const rows = await this.rpc<Record<string, T>>(userId, fn, args, role);
    return rows[0] ? (Object.values(rows[0])[0] as T) : undefined;
  }

  /** Run a select as `userId` under RLS. */
  async select<R = Record<string, unknown>>(
    userId: string | null,
    sql: string,
    params: unknown[] = [],
    role: Role = "authenticated",
  ): Promise<R[]> {
    return this.as(userId, async (tx) => (await tx.query<R>(sql, params)).rows, role);
  }

  /** Superuser query (setup and inspection). */
  async sql<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    return (await this.pg.query<R>(sql, params)).rows;
  }

  async close() {
    await this.pg.close();
  }
}

/** The promise rejects with a Postgres error whose message is exactly `message`. */
export async function expectError(promise: Promise<unknown>, message: string | RegExp) {
  if (typeof message === "string") {
    await expect(promise).rejects.toMatchObject({ message });
  } else {
    await expect(promise).rejects.toThrow(message);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export function newUser(): string {
  return crypto.randomUUID();
}

/** An 11-character YouTube-style id, unique per call. */
let videoCounter = 0;
export function videoId(prefix = "v"): string {
  videoCounter += 1;
  return prefix.slice(0, 1) + String(videoCounter).padStart(10, "0");
}

export interface VideoFixture {
  video_id: string;
  channel_id?: string | null;
  raw_title: string;
  artist?: string | null;
  song: string;
  language?: "en" | "th" | "id" | "other" | null;
  embeddable?: boolean;
  published_at?: string | null;
  source?: "sync" | "search" | "link" | "manual" | "library";
  duration_seconds?: number | null;
}

export async function insertChannel(
  db: TestDb,
  channelId: string,
  title: string,
  starred: boolean,
): Promise<void> {
  await db.sql("insert into public.channels (channel_id, title, starred) values ($1, $2, $3)", [
    channelId,
    title,
    starred,
  ]);
}

export async function insertVideos(db: TestDb, videos: VideoFixture[]): Promise<void> {
  if (videos.length === 0) return;
  await db.sql(
    `insert into public.catalogue_videos
       (video_id, channel_id, raw_title, artist, song, language, embeddable, published_at, source,
        duration_seconds)
     select * from jsonb_to_recordset($1::jsonb) as t(
       video_id text, channel_id text, raw_title text, artist text, song text,
       language text, embeddable boolean, published_at timestamptz, source text,
       duration_seconds integer)`,
    [
      JSON.stringify(
        videos.map((v) => ({
          video_id: v.video_id,
          channel_id: v.channel_id ?? null,
          raw_title: v.raw_title,
          artist: v.artist ?? null,
          song: v.song,
          language: v.language ?? "en",
          embeddable: v.embeddable ?? true,
          published_at: v.published_at ?? "2026-01-01T00:00:00Z",
          source: v.source ?? "sync",
          duration_seconds: v.duration_seconds ?? null,
        })),
      ),
    ],
  );
}

export const PROFILE = { p_avatar: "star", p_colour: "#ff3366" } as const;

/** A room with a tv, optionally opened. */
export async function makeRoom(db: TestDb, opts: { open?: boolean; theme?: string } = {}) {
  const tv = newUser();
  const [created] = await db.rpc<{ room_id: string; code: string; host_key: string }>(
    tv,
    "create_room",
    { p_theme_id: opts.theme ?? "christmas" },
  );
  if (opts.open) await db.rpc(tv, "open_room", { p_room_id: created.room_id });
  return { tv, roomId: created.room_id, code: created.code, hostKey: created.host_key };
}

/** The result document join_room and claim_host return. */
export interface JoinResult {
  ok: boolean;
  error?: string;
  participant?: {
    id: string;
    roomId: string;
    userId: string;
    displayName: string;
    avatar: string;
    colour: string;
    role: string;
  };
}

export async function joinRoom(db: TestDb, user: string | null, args: Args, role?: Role) {
  return (await db.rpcValue<JoinResult>(user, "join_room", args, role))!;
}

export async function claimHost(db: TestDb, user: string | null, args: Args, role?: Role) {
  return (await db.rpcValue<JoinResult>(user, "claim_host", args, role))!;
}

export async function claimTv(db: TestDb, user: string | null, args: Args, role?: Role) {
  return (await db.rpcValue<JoinResult>(user, "claim_tv", args, role))!;
}

/** Make a room look idle for `hours` (last activity in the past). */
export async function ageRoom(db: TestDb, roomId: string, hours: number) {
  await db.sql(
    `update public.rooms set last_activity_at = now() - make_interval(hours => $2) where id = $1`,
    [roomId, hours],
  );
}

export async function joinAs(db: TestDb, code: string, name = "Guest", user = newUser()) {
  const res = await joinRoom(db, user, { p_code: code, p_display_name: name, ...PROFILE });
  if (!res.ok || !res.participant) throw new Error(`join failed: ${res.error}`);
  return { user, participantId: res.participant.id, role: res.participant.role };
}

export async function hostAs(db: TestDb, code: string, hostKey: string, user = newUser()) {
  const res = await claimHost(db, user, {
    p_code: code,
    p_host_key: hostKey,
    p_display_name: "Sam",
    ...PROFILE,
  });
  if (!res.ok || !res.participant) throw new Error(`claim failed: ${res.error}`);
  return user;
}
