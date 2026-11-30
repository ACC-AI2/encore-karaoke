// @vitest-environment node
/**
 * `pnpm encore:setup` end to end (scripts/setup-lib.ts):
 *
 * - with every outside program stubbed: the interactive prompts, what is hidden, that no
 *   value is ever printed, the skip rules on a second run, and the stops (anonymous
 *   sign-ins off, a database that belongs to something else);
 * - against a throwaway Postgres 17 (embedded-postgres, as supabase/tests/postgres.test.ts)
 *   with the real psql and supabase/apply.sh, the real `pnpm admin:password` code, and only
 *   the Supabase HTTP API, the worker and the build stubbed (they need a real project).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER, supabaseDatabaseSql, supabaseRolesSql } from "../supabase/tests/harness";
import { parseArgs, runCheck, runSetup, type RunResult, type SetupDeps } from "./setup-lib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIGRATION_COUNT = (
  spawnSync("bash", ["-c", "ls supabase/migrations/*.sql | wc -l"], { cwd: ROOT, encoding: "utf8" })
    .stdout ?? "0"
).trim();
const tmp = mkdtempSync(join(tmpdir(), "encore-setup-flow-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const REF = "abcdefghijklmnopqrst";
const VALUES = {
  NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_TESTtestTESTtest1234",
  SUPABASE_SECRET_KEY: "sb_secret_TESTtestTESTtestSECRET5678",
  SUPABASE_DB_URL: `postgresql://postgres.${REF}:test-Pa55word@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`,
  YOUTUBE_API_KEY: "AIzaTEST-example-key",
};
const LAN = { wlan0: [{ address: "192.168.1.20", family: "IPv4", internal: false }] };

type Call = {
  cmd: string;
  args: string[];
  env: Record<string, string | undefined>;
  input?: string;
};

/** A fake Supabase auth API: settings (anonymous flag) and the admin users list. */
function fakeFetch(
  opts: { anonymous?: boolean | undefined; secretOk?: boolean } = {},
): typeof fetch {
  const anonymous = "anonymous" in opts ? opts.anonymous : true;
  const secretOk = opts.secretOk ?? true;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const key = new Headers(init?.headers).get("apikey");
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url.endsWith("/auth/v1/settings"))
      return key === VALUES.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
        ? json(200, {
            external: anonymous === undefined ? {} : { anonymous_users: anonymous, email: true },
            disable_signup: false,
          })
        : json(401, { message: "Invalid API key" });
    if (url.includes("/auth/v1/admin/users"))
      return secretOk && key === VALUES.SUPABASE_SECRET_KEY
        ? json(200, { users: [] })
        : json(401, { message: "Invalid API key" });
    return json(404, {});
  }) as typeof fetch;
}

/** The database as the stubbed psql and apply.sh see it. */
interface FakeDb {
  tables: string[];
  pending: string[];
  songs: number;
  lists: number;
}

function fakeRun(db: FakeDb, calls: Call[], adminFile?: string): SetupDeps["run"] {
  return async (cmd, args, opts): Promise<RunResult> => {
    calls.push({ cmd, args, env: opts.env, input: opts.input });
    const ok = (out = "") => ({ code: 0, out });
    if (args[0] === "--version")
      return ok(
        cmd === "pnpm"
          ? "12.0.0\n"
          : cmd === "psql"
            ? "psql (PostgreSQL) 17.2\n"
            : "Python 3.12.3\n",
      );
    if (cmd === "psql") {
      const sql = args[args.length - 1];
      if (sql === "select 1") return ok("1\n");
      if (sql.includes("pg_class")) return ok(db.tables.map((t) => t + "\n").join(""));
      if (sql.includes("pg_publication")) return ok("1\n");
      if (sql.includes("catalogue_videos")) return ok(`${db.songs}\n`);
      if (sql.includes("song_lists")) return ok(`${db.lists}\n`);
      return { code: 1, out: "unexpected query" };
    }
    if (cmd === "bash" && args[0].endsWith("apply.sh")) {
      if (args[1] === "--dry-run")
        return ok(
          db.pending.length
            ? `Pending (${db.pending.length}):\n${db.pending.map((p) => `  ${p}\n`).join("")}`
            : "Nothing to apply: every migration in migrations/ is recorded.\n",
        );
      db.tables = ["catalogue_videos", "rooms", "song_lists", "songs"];
      db.pending = [];
      return ok();
    }
    if (cmd === "pnpm" && args.includes("--import-catalogue")) {
      db.songs = 45_000;
      return ok();
    }
    if (cmd === "pnpm" && args.includes("--seed-theme-lists")) {
      db.lists = 4;
      return ok();
    }
    if (cmd === "pnpm" && args.includes("admin:password")) {
      if (adminFile) writeFileSync(adminFile, "{}");
      return ok();
    }
    if (cmd === "pnpm" && args[0] === "build") return ok();
    return { code: 1, out: `unexpected: ${cmd} ${args.join(" ")}` };
  };
}

function deps(over: Partial<SetupDeps> & { lines: string[] }): SetupDeps {
  const { lines, ...rest } = over;
  return {
    repoRoot: ROOT,
    env: { PATH: process.env.PATH, HOME: tmp },
    interactive: false,
    out: (l) => lines.push(l),
    ask: async () => {
      throw new Error("no prompt expected");
    },
    askHidden: async () => {
      throw new Error("no hidden prompt expected");
    },
    run: async () => ({ code: 1, out: "" }),
    fetch: fakeFetch(),
    interfaces: () => LAN,
    nodeVersion: "v24.15.0",
    timeZone: "Europe/London",
    homedir: join(tmp, "home"),
    ...rest,
  };
}

function options(argv: string[], envFile: string) {
  const r = parseArgs([...argv, "--env-file", envFile], {}, ROOT);
  if (!r.ok) throw new Error(r.error);
  return r.options;
}

describe("setup with stubbed programs", () => {
  it("asks for each value interactively, hides the secret ones and never prints a value", async () => {
    const envFile = join(tmp, "interactive.env");
    const adminFile = join(tmp, "interactive-admin.json");
    writeFileSync(
      envFile,
      `ENCORE_ADMIN_CREDENTIALS_FILE=${adminFile}\nNEXT_PUBLIC_SUPABASE_URL=\n`,
      {
        mode: 0o644,
      },
    );
    const visible = [
      "https://supabase.com/dashboard/project/x", // refused: the dashboard's address
      VALUES.NEXT_PUBLIC_SUPABASE_URL,
      VALUES.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
      "", // port: default
      "", // app URL: default
      "", // time zone: default
      "", // apply migrations: yes
      "", // choose admin now: yes
      "karaoke-admin", // username
      "n", // build now: no
    ];
    const hidden = [VALUES.SUPABASE_SECRET_KEY, VALUES.SUPABASE_DB_URL, VALUES.YOUTUBE_API_KEY];
    const prompts: string[] = [];
    const hiddenPrompts: string[] = [];
    const lines: string[] = [];
    const calls: Call[] = [];
    const db: FakeDb = {
      tables: [],
      pending: ["20261128100100_foundation.sql", "20261130100000_indonesian.sql"],
      songs: 0,
      lists: 0,
    };
    const code = await runSetup(
      options([], envFile),
      deps({
        lines,
        interactive: true,
        env: { PATH: process.env.PATH, HOME: tmp, NEXT_PUBLIC_APP_URL: "http://from-the-shell" },
        ask: async (q) => {
          prompts.push(q);
          return visible.shift() ?? "";
        },
        askHidden: async (q) => {
          hiddenPrompts.push(q);
          return hidden.shift() ?? "";
        },
        run: fakeRun(db, calls, adminFile),
      }),
    );
    const output = lines.join("\n");
    expect(code, output).toBe(0);
    expect(visible).toEqual([]);
    expect(hidden).toEqual([]);
    expect(hiddenPrompts.map((p) => p.trim())).toEqual([
      "SUPABASE_SECRET_KEY:",
      "SUPABASE_DB_URL:",
      "YOUTUBE_API_KEY (Enter to skip):",
    ]);
    expect(prompts.some((p) => p.includes("[http://192.168.1.20.nip.io:4001]"))).toBe(true);
    expect(output).toContain("that is the dashboard's address");

    // Never a value in the output, or on any command line.
    const file = parseEnv(readFileSync(envFile, "utf8"));
    for (const v of [
      ...Object.values(VALUES),
      file.ENCORE_ADMIN_SESSION_SECRET,
      file.ENCORE_MEDIA_SECRET,
    ]) {
      expect(output).not.toContain(v);
      for (const c of calls) expect(c.args.join(" ")).not.toContain(v);
    }

    expect(file).toMatchObject({
      ...VALUES,
      NEXT_PUBLIC_APP_URL: "http://192.168.1.20.nip.io:4001",
      ENCORE_PROD_PORT: "4001",
      ENCORE_TZ: "Europe/London",
      ENCORE_ADMIN_CREDENTIALS_FILE: adminFile,
    });
    expect(file.ENCORE_ADMIN_SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(file.ENCORE_MEDIA_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(file.ENCORE_MEDIA_SECRET).not.toBe(file.ENCORE_ADMIN_SESSION_SECRET);
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(output).toMatch(/Made \S*interactive\.env readable by you only \(it was mode 644\)/);

    // The children: the shell's NEXT_PUBLIC_APP_URL never reaches one; the worker gets the file.
    for (const c of calls) expect(c.env.NEXT_PUBLIC_APP_URL).toBeUndefined();
    const importCall = calls.find((c) => c.args.includes("--import-catalogue"))!;
    expect(importCall.env.ENCORE_ENV_FILE).toBe(envFile);
    expect(importCall.args.at(-1)).toBe(join(ROOT, "data", "encore-catalogue.ndjson.gz"));
    expect(calls.find((c) => c.cmd === "psql" && c.args.at(-1) === "select 1")!.env).toMatchObject({
      PGUSER: `postgres.${REF}`,
      PGPORT: "5432",
    });
    const admin = calls.find((c) => c.args.includes("admin:password"))!;
    expect(admin.args).toEqual([
      "--silent",
      "admin:password",
      "--file",
      adminFile,
      "--user",
      "karaoke-admin",
    ]);
    expect(admin.input).toBeUndefined(); // the real CLI asks on the terminal itself
    expect(calls.some((c) => c.args[0] === "build")).toBe(false);
    expect(output).toContain("Applied 2 migration(s).");
    expect(output).toContain("Done. On the TV, open http://192.168.1.20.nip.io:4001/tv");

    // A second run skips everything that is done and changes nothing.
    const before = readFileSync(envFile, "utf8");
    const again: string[] = [];
    const calls2: Call[] = [];
    const code2 = await runSetup(
      options(["--yes"], envFile),
      deps({ lines: again, run: fakeRun(db, calls2, adminFile) }),
    );
    const out2 = again.join("\n");
    expect(code2, out2).toBe(0);
    expect(readFileSync(envFile, "utf8")).toBe(before);
    expect(out2).toContain("SUPABASE_SECRET_KEY: already set");
    expect(out2).toContain("Nothing to change.");
    expect(out2).toContain("Every migration is already applied.");
    expect(out2).toContain("The catalogue already has 45000 songs; not importing again");
    expect(out2).toContain("Song lists: 4 already there");
    expect(out2).toContain("Already set (");
    expect(calls2.filter((c) => c.cmd === "pnpm" && c.args[0] !== "--version")).toEqual([]);

    // --check agrees.
    const check: string[] = [];
    expect(
      await runCheck(options(["--check"], envFile), deps({ lines: check, run: fakeRun(db, []) })),
    ).toBe(0);
    expect(check.join("\n")).toContain("Everything is in place.");
  });

  it("--check says when the app would listen on another port than its address", async () => {
    const envFile = join(tmp, "ports.env");
    writeFileSync(
      envFile,
      Object.entries({
        ...VALUES,
        NEXT_PUBLIC_APP_URL: "http://192.168.1.20.nip.io:4100",
        ENCORE_PROD_PORT: "4100",
        ENCORE_ADMIN_SESSION_SECRET: "x".repeat(64),
        ENCORE_MEDIA_SECRET: "y".repeat(64),
      })
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
      { mode: 0o600 },
    );
    const lines: string[] = [];
    const db: FakeDb = { tables: [], pending: [], songs: 45_000, lists: 4 };
    await runCheck(options(["--check"], envFile), deps({ lines, run: fakeRun(db, []) }));
    expect(lines.join("\n")).toContain(
      "NEXT_PUBLIC_APP_URL says port 4100, but the app would listen on 4100 under PM2 (ENCORE_PROD_PORT) and 4001 with pnpm start (ENCORE_PORT)",
    );
  });

  it("--check says why it didn't look at the songs", async () => {
    const envFile = join(tmp, "unreachable.env");
    writeFileSync(
      envFile,
      Object.entries({
        ...VALUES,
        NEXT_PUBLIC_APP_URL: "http://192.168.1.20.nip.io:4001",
        ENCORE_ADMIN_SESSION_SECRET: "x".repeat(64),
        ENCORE_MEDIA_SECRET: "y".repeat(64),
      })
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
      { mode: 0o600 },
    );
    const lines: string[] = [];
    const down: SetupDeps["run"] = async (cmd, args, o) =>
      (cmd === "psql" && args[0] !== "--version") ||
      (cmd === "bash" && args[0].endsWith("apply.sh"))
        ? { code: 2, out: "could not connect to server" }
        : fakeRun({ tables: [], pending: [], songs: 0, lists: 0 }, [])(cmd, args, o);
    expect(await runCheck(options(["--check"], envFile), deps({ lines, run: down }))).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("[5/7] Songs");
    expect(out).toContain("not checked: the database can't be reached (step 4)");
  });

  it("without pnpm, says how to get it: corepack where Node has it, npm otherwise", async () => {
    const pinned = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).packageManager;
    for (const corepack of [true, false]) {
      const lines: string[] = [];
      const run: SetupDeps["run"] = async (cmd, args) =>
        args[0] === "--version" &&
        (cmd === "psql" || cmd === "python3" || (corepack && cmd === "corepack"))
          ? { code: 0, out: cmd === "psql" ? "psql (PostgreSQL) 17.2\n" : "1.0.0\n" }
          : { code: 1, out: "" };
      await runCheck(options(["--check"], join(tmp, "no-pnpm.env")), deps({ lines, run }));
      const out = lines.join("\n");
      if (corepack) expect(out).toContain("pnpm: MISSING. Turn it on with `corepack enable`");
      else
        expect(out).toContain(
          `pnpm: MISSING. Install it with \`npm install -g ${pinned}\` (this Node has no corepack).`,
        );
    }
  });

  it("with --yes takes values from the environment and says which are missing", async () => {
    const envFile = join(tmp, "yes-missing.env");
    const lines: string[] = [];
    const code = await runSetup(
      options(["--yes"], envFile),
      deps({
        lines,
        env: { PATH: process.env.PATH, NEXT_PUBLIC_SUPABASE_URL: VALUES.NEXT_PUBLIC_SUPABASE_URL },
        run: fakeRun({ tables: [], pending: [], songs: 0, lists: 0 }, []),
      }),
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain(
      "Stopped: Missing: NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY, SUPABASE_DB_URL.",
    );
    // What it had is saved, so the next run starts from there.
    expect(parseEnv(readFileSync(envFile, "utf8")).NEXT_PUBLIC_SUPABASE_URL).toBe(
      VALUES.NEXT_PUBLIC_SUPABASE_URL,
    );
  });

  it("refuses to run without a terminal unless --yes", async () => {
    const lines: string[] = [];
    expect(await runSetup(options([], join(tmp, "x.env")), deps({ lines }))).toBe(2);
    expect(existsSync(join(tmp, "x.env"))).toBe(false);
  });

  async function yesRun(envFile: string, db: FakeDb, fetchImpl: typeof fetch) {
    const lines: string[] = [];
    const calls: Call[] = [];
    const code = await runSetup(
      options(["--yes"], envFile),
      deps({
        lines,
        env: { PATH: process.env.PATH, ...VALUES },
        run: fakeRun(db, calls),
        fetch: fetchImpl,
      }),
    );
    return { code, output: lines.join("\n"), calls };
  }

  it("stops before touching the database when anonymous sign-ins are off", async () => {
    const r = await yesRun(
      join(tmp, "anon.env"),
      { tables: [], pending: ["a"], songs: 0, lists: 0 },
      fakeFetch({ anonymous: false }),
    );
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/Stopped: Anonymous sign-ins are off\..*Allow anonymous sign-ins/);
    expect(r.calls.some((c) => c.cmd === "bash")).toBe(false);
  });

  it("says to check by hand when the API doesn't tell", async () => {
    const r = await yesRun(
      join(tmp, "anon-unknown.env"),
      { tables: [], pending: [], songs: 9e9, lists: 1 },
      fakeFetch({ anonymous: undefined }),
    );
    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain("Anonymous sign-ins: couldn't tell from the API. Check by hand");
  });

  it("stops on a refused secret key", async () => {
    const r = await yesRun(
      join(tmp, "secret.env"),
      { tables: [], pending: [], songs: 0, lists: 0 },
      fakeFetch({ secretOk: false }),
    );
    expect(r.code).toBe(1);
    expect(r.output).toContain("Supabase refused the secret key");
  });

  // Shaped right (they pass the format checks) but not the project's keys.
  const WRONG_SECRET = "sb_secret_TESTwrongTESTwrongWRONG0000";
  const WRONG_PUBLISHABLE = "sb_publishable_TESTwrongTESTwrong00";

  it("a re-run with --yes replaces a refused key from the environment, and only that one", async () => {
    const envFile = join(tmp, "refused-yes.env");
    const db: FakeDb = { tables: [], pending: [], songs: 45_000, lists: 4 };
    const run = (env: Record<string, string | undefined>) => {
      const lines: string[] = [];
      return runSetup(
        options(["--yes"], envFile),
        deps({ lines, env: { PATH: process.env.PATH, ...env }, run: fakeRun(db, []) }),
      ).then((code) => ({ code, output: lines.join("\n") }));
    };
    const first = await run({ ...VALUES, SUPABASE_SECRET_KEY: WRONG_SECRET });
    expect(first.code).toBe(1);
    expect(first.output).toContain("Supabase refused the secret key");
    const saved = readFileSync(envFile, "utf8");
    expect(parseEnv(saved).SUPABASE_SECRET_KEY).toBe(WRONG_SECRET);

    // The same wrong value again: nothing to replace it with, so it stops as before.
    const same = await run({ ...VALUES, SUPABASE_SECRET_KEY: WRONG_SECRET });
    expect(same.code).toBe(1);
    expect(readFileSync(envFile, "utf8")).toBe(saved);

    // The corrected value: it replaces the refused one and setup carries on.
    const fixed = await run({ ...VALUES, NEXT_PUBLIC_SUPABASE_URL: "https://other.example" });
    expect(fixed.code, fixed.output).toBe(0);
    expect(fixed.output).toContain("SUPABASE_SECRET_KEY: replaced in");
    expect(fixed.output).not.toContain(VALUES.SUPABASE_SECRET_KEY);
    const after = parseEnv(readFileSync(envFile, "utf8"));
    expect(after.SUPABASE_SECRET_KEY).toBe(VALUES.SUPABASE_SECRET_KEY);
    // A value that was fine is never overwritten, even when the environment differs.
    expect(after.NEXT_PUBLIC_SUPABASE_URL).toBe(VALUES.NEXT_PUBLIC_SUPABASE_URL);
    expect(readFileSync(envFile, "utf8").match(/^SUPABASE_SECRET_KEY=/gm)).toHaveLength(1);
  });

  it("a re-run in a terminal asks again for a refused key", async () => {
    const envFile = join(tmp, "refused-ask.env");
    const adminFile = join(tmp, "refused-ask-admin.json");
    writeFileSync(adminFile, "{}");
    writeFileSync(
      envFile,
      Object.entries({
        ...VALUES,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: WRONG_PUBLISHABLE,
        NEXT_PUBLIC_APP_URL: "http://192.168.1.20.nip.io:4001",
        ENCORE_ADMIN_SESSION_SECRET: "x".repeat(64),
        ENCORE_MEDIA_SECRET: "y".repeat(64),
        ENCORE_TZ: "Europe/London",
        ENCORE_ADMIN_CREDENTIALS_FILE: adminFile,
      })
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
      { mode: 0o600 },
    );
    const asked: string[] = [];
    const answers = [
      WRONG_PUBLISHABLE.replace("00", "11"),
      VALUES.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
      "n",
    ];
    const lines: string[] = [];
    const code = await runSetup(
      options([], envFile),
      deps({
        lines,
        interactive: true,
        ask: async (q) => {
          asked.push(q);
          return answers.shift() ?? "";
        },
        run: fakeRun({ tables: [], pending: [], songs: 45_000, lists: 4 }, []),
      }),
    );
    expect(code, lines.join("\n")).toBe(0);
    expect(asked.filter((q) => q.includes("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"))).toHaveLength(2);
    expect(lines.join("\n").match(/Supabase refused the publishable key/g)).toHaveLength(2);
    expect(parseEnv(readFileSync(envFile, "utf8")).NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY).toBe(
      VALUES.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    );
  });

  it("stops when the database already has someone else's tables", async () => {
    const r = await yesRun(
      join(tmp, "foreign.env"),
      { tables: ["invoices", "rooms"], pending: ["a"], songs: 0, lists: 0 },
      fakeFetch(),
    );
    expect(r.code).toBe(1);
    expect(r.output).toContain("already has tables that aren't Encore's (invoices)");
    expect(r.calls.some((c) => c.cmd === "bash")).toBe(false);
  });

  it("stops when the connection string is for another project", async () => {
    const envFile = join(tmp, "other-project.env");
    const lines: string[] = [];
    const code = await runSetup(
      options(["--yes"], envFile),
      deps({
        lines,
        env: {
          PATH: process.env.PATH,
          ...VALUES,
          SUPABASE_DB_URL:
            "postgresql://postgres.zzzzzzzzzzzzzzzzzzzz:pw@pooler.supabase.com:5432/postgres",
        },
        run: fakeRun({ tables: [], pending: [], songs: 0, lists: 0 }, []),
      }),
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("is for a different Supabase project");
  });
});

// ---------------------------------------------------------------------------

const SUPER_PASSWORD = "super-" + crypto.randomUUID();
const OWNER_PASSWORD = "owner-" + crypto.randomUUID();
let cluster: EmbeddedPostgres;
let port: number;

interface PgClient {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<R = Record<string, unknown>>(sql: string): Promise<{ rows: R[] }>;
}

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

async function sql<R = Record<string, unknown>>(database: string, text: string): Promise<R[]> {
  const Client = cluster.getPgClient().constructor as unknown as new (c: object) => PgClient;
  const c = new Client({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: SUPER_PASSWORD,
    database,
  });
  await c.connect();
  try {
    return (await c.query<R>(text)).rows;
  } finally {
    await c.end();
  }
}

async function makeDatabase(name: string, extra = "") {
  await sql(
    "postgres",
    `create database ${name} owner postgres template template0 locale 'en_US.UTF-8'`,
  );
  await sql(name, supabaseDatabaseSql() + extra);
}

describe("setup against a throwaway Postgres", () => {
  const pgTmp = mkdtempSync(join(tmpdir(), "encore-setup-pg-"));

  beforeAll(async () => {
    port = await freePort();
    cluster = new EmbeddedPostgres({
      databaseDir: join(pgTmp, "data"),
      user: "postgres",
      password: SUPER_PASSWORD,
      port,
      persistent: false,
      onLog: () => undefined,
      onError: () => undefined,
    });
    await cluster.initialise();
    await cluster.start();
    await sql("postgres", supabaseRolesSql());
    await sql("postgres", `alter role ${OWNER} login password '${OWNER_PASSWORD}'`);
  }, 120_000);

  afterAll(async () => {
    await cluster?.stop().catch(() => undefined);
    rmSync(pgTmp, { recursive: true, force: true });
  }, 60_000);

  /** Real psql, bash and python3; the pnpm commands stubbed, except admin:password, which runs for real. */
  function realRun(calls: Call[]): SetupDeps["run"] {
    return async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env, input: opts.input });
      if (cmd === "pnpm" && args[0] === "--version") return { code: 0, out: "12.0.0\n" };
      if (cmd === "pnpm" && args.includes("admin:password")) {
        const r = spawnSync(
          process.execPath,
          [
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--import",
            "./worker/register.mjs",
            "scripts/admin-password.ts",
            ...args.slice(args.indexOf("admin:password") + 1),
          ],
          {
            cwd: ROOT,
            env: opts.env as NodeJS.ProcessEnv,
            input: opts.input,
            encoding: "utf8",
            timeout: 60_000,
          },
        );
        return { code: r.status, out: r.stdout + r.stderr };
      }
      if (cmd === "pnpm") return { code: 0, out: "" }; // worker and build: need a real project
      const r = spawnSync(cmd, args, {
        cwd: ROOT,
        env: opts.env as NodeJS.ProcessEnv,
        input: opts.input,
        encoding: "utf8",
        timeout: 120_000,
      });
      return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
    };
  }

  function pgDeps(
    lines: string[],
    calls: Call[],
    database: string,
    extraEnv: Record<string, string> = {},
  ) {
    return deps({
      lines,
      run: realRun(calls),
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        ...VALUES,
        SUPABASE_DB_URL: `postgresql://${OWNER}:${encodeURIComponent(OWNER_PASSWORD)}@127.0.0.1:${port}/${database}`,
        ...extraEnv,
      },
    });
  }

  it("applies every migration to an empty database, sets the admin sign-in, and runs again cleanly", async () => {
    await makeDatabase("fresh");
    const envFile = join(tmp, "pg.env");
    const adminFile = join(tmp, "pg-admin", "admin-credentials.json");
    writeFileSync(envFile, `ENCORE_ADMIN_CREDENTIALS_FILE=${adminFile}\n`, { mode: 0o600 });
    const lines: string[] = [];
    const calls: Call[] = [];
    const code = await runSetup(
      options(["--yes", "--port", "4100", "--no-build"], envFile),
      pgDeps(lines, calls, "fresh", {
        ENCORE_SETUP_ADMIN_PASSWORD: "test-password-123",
        ENCORE_SETUP_ADMIN_USER: "host",
      }),
    );
    const output = lines.join("\n");
    expect(code, output).toBe(0);
    expect(output).toContain("Database: empty, ready for Encore");
    expect(output).toContain(`${MIGRATION_COUNT} migration(s) to apply`);
    const applied = await sql<{ n: string }>(
      "fresh",
      "select count(*)::text as n from supabase_migrations.schema_migrations",
    );
    expect(applied[0].n).toBe(MIGRATION_COUNT);
    const tables = await sql<{ n: string }>(
      "fresh",
      "select count(*)::text as n from information_schema.tables where table_schema = 'public'",
    );
    expect(Number(tables[0].n)).toBeGreaterThan(15);

    // The admin file was written by the real CLI, with a hash and never the password.
    const saved = readFileSync(adminFile, "utf8");
    expect(JSON.parse(saved).username).toBe("host");
    expect(saved).not.toContain("test-password-123");
    expect(output).not.toContain("test-password-123");
    const adminCall = calls.find((c) => c.args.includes("admin:password"))!;
    expect(adminCall.args.join(" ")).not.toContain("test-password-123");
    expect(adminCall.env.ENCORE_SETUP_ADMIN_PASSWORD).toBeUndefined();

    const file = parseEnv(readFileSync(envFile, "utf8"));
    expect(file.NEXT_PUBLIC_APP_URL).toBe("http://192.168.1.20.nip.io:4100");
    expect(file.ENCORE_PROD_PORT).toBe("4100");
    // pnpm start reads it from the file too: the QR code's port is the served one.
    expect(file.ENCORE_PORT).toBe("4100");
    expect(output).toContain("pnpm build && pnpm start");
    expect(output).not.toContain("ENCORE_PORT=4100 pnpm start");

    // Again: nothing to apply, the sign-in kept.
    const again: string[] = [];
    expect(
      await runSetup(options(["--yes", "--no-build"], envFile), pgDeps(again, [], "fresh")),
    ).toBe(0);
    expect(again.join("\n")).toContain("Database: already has Encore's tables");
    expect(again.join("\n")).toContain("Every migration is already applied.");
    expect(readFileSync(adminFile, "utf8")).toBe(saved);

    // --check reads the real database: songs are missing (the import was stubbed).
    const check: string[] = [];
    expect(await runCheck(options(["--check"], envFile), pgDeps(check, [], "fresh"))).toBe(1);
    expect(check.join("\n")).toMatch(/OK +every migration applied/);
    expect(check.join("\n")).toMatch(/MISSING 0 songs in the catalogue/);
  }, 240_000);

  it("leaves a database with other tables alone", async () => {
    await makeDatabase("taken", "create table public.invoices (id int primary key);");
    const lines: string[] = [];
    const code = await runSetup(
      options(["--yes", "--no-build"], join(tmp, "taken.env")),
      pgDeps(lines, [], "taken"),
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("already has tables that aren't Encore's (invoices)");
    const recorded = await sql<{ t: string | null }>(
      "taken",
      "select to_regclass('supabase_migrations.schema_migrations')::text as t",
    );
    expect(recorded[0].t).toBeNull();
  }, 120_000);
});
