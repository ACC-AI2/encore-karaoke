// @vitest-environment node
// The pure parts of `pnpm encore:setup` (scripts/setup-lib.ts).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import {
  checks,
  childEnv,
  dbUrlToPgEnv,
  defaultAppUrl,
  encoreRelations,
  formatEnvValue,
  isBareIp,
  lanAddress,
  mergeEnv,
  newSecret,
  parseArgs,
  parseDryRun,
  parsePort,
  readCatalogueHeader,
  readEnvValues,
  refFromDbUrl,
  refFromProjectUrl,
  writeEnvFile,
} from "./setup-lib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "encore-setup-unit-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("parseArgs", () => {
  it("defaults: setup, the repo's .env.local, nothing forced", () => {
    const r = parseArgs([], {}, "/repo");
    expect(r).toEqual({
      ok: true,
      options: {
        mode: "setup",
        yes: false,
        envFile: "/repo/.env.local",
        port: null,
        appUrl: null,
        build: null,
        skipSongs: false,
      },
    });
  });

  it("reads every flag, and ENCORE_ENV_FILE for the env file", () => {
    const r = parseArgs(
      ["--yes", "--port", "4100", "--app-url", "http://k.local:4100", "--no-build", "--skip-songs"],
      { ENCORE_ENV_FILE: "/x/test.env" },
      "/repo",
    );
    expect(r.ok && r.options).toMatchObject({
      yes: true,
      envFile: "/x/test.env",
      port: 4100,
      appUrl: "http://k.local:4100",
      build: false,
      skipSongs: true,
    });
    const rel = parseArgs(["--env-file", "my.env", "--check", "--build"], {}, "/repo");
    expect(rel.ok && rel.options).toMatchObject({
      envFile: "/repo/my.env",
      mode: "check",
      build: true,
    });
    expect(parseArgs(["-h"], {}, "/r").ok && parseArgs(["-h"], {}, "/r")).toMatchObject({
      options: { mode: "help" },
    });
  });

  it("refuses unknown flags, missing values and bad ports", () => {
    expect(parseArgs(["--nope"], {}, "/r")).toEqual({ ok: false, error: "unknown option: --nope" });
    expect(parseArgs(["--env-file"], {}, "/r")).toEqual({
      ok: false,
      error: "--env-file needs a value",
    });
    expect(parseArgs(["--app-url", "--yes"], {}, "/r")).toMatchObject({ ok: false });
    expect(parseArgs(["--port", "80"], {}, "/r")).toMatchObject({ ok: false });
    expect(parsePort("4001")).toBe(4001);
    expect(parsePort("65536")).toBeNull();
    expect(parsePort("40a1")).toBeNull();
  });
});

describe("the env file", () => {
  const EXAMPLE = [
    "# Supabase",
    "NEXT_PUBLIC_SUPABASE_URL=",
    "SUPABASE_SECRET_KEY=already-here",
    "# a comment that stays",
    "YOUTUBE_API_KEY=",
    "",
  ].join("\n");

  it("fills empty names in place, appends new ones, keeps comments and order", () => {
    const r = mergeEnv(EXAMPLE, {
      NEXT_PUBLIC_SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
      ENCORE_MEDIA_SECRET: "f".repeat(64),
    });
    expect(r.text).toBe(
      [
        "# Supabase",
        "NEXT_PUBLIC_SUPABASE_URL=https://abcdefghijklmnopqrst.supabase.co",
        "SUPABASE_SECRET_KEY=already-here",
        "# a comment that stays",
        "YOUTUBE_API_KEY=",
        `ENCORE_MEDIA_SECRET=${"f".repeat(64)}`,
        "",
      ].join("\n"),
    );
    expect(r.written).toEqual(["NEXT_PUBLIC_SUPABASE_URL", "ENCORE_MEDIA_SECRET"]);
  });

  it("never overwrites a value that is already set", () => {
    const r = mergeEnv(EXAMPLE, { SUPABASE_SECRET_KEY: "new-value" });
    expect(r.text).toBe(EXAMPLE);
    expect(r.kept).toEqual(["SUPABASE_SECRET_KEY"]);
    expect(r.written).toEqual([]);
    // Set on a later line, empty on an earlier one: still counts as set.
    const twice = "A=\nA=set\n";
    expect(mergeEnv(twice, { A: "other" }).text).toBe(twice);
  });

  it("drops later empty duplicates, which would otherwise win when read", () => {
    const r = mergeEnv("A=\n# x\nA=\n", { A: "v" });
    expect(r.text).toBe("A=v\n# x\n");
    expect(parseEnv(r.text).A).toBe("v");
  });

  it("quotes what needs quoting so Node, Next and a shell all read the same value", () => {
    expect(formatEnvValue("sb_secret_abc-123")).toBe("sb_secret_abc-123");
    expect(formatEnvValue("https://x.supabase.co")).toBe("https://x.supabase.co");
    expect(formatEnvValue("postgresql://u:p@h:5432/db?sslmode=require")).toBe(
      "'postgresql://u:p@h:5432/db?sslmode=require'",
    );
    expect(() => formatEnvValue("it's")).toThrow(/single quote/);
    expect(() => formatEnvValue("a\nb")).toThrow();

    const values = {
      DB: 'postgresql://postgres.abcdefghijklmnopqrst:p#w"rd&x y@aws-0.pooler.supabase.com:5432/postgres?sslmode=require',
      KEY: "sb_publishable_AbC-123",
    };
    const text = mergeEnv("", values).text;
    expect(parseEnv(text)).toEqual(values);
    const file = join(tmp, "shell.env");
    writeFileSync(file, text);
    const sh = spawnSync(
      "bash",
      ["-c", 'set -a; . "$1"; set +a; printf "%s\\n%s" "$DB" "$KEY"', "-", file],
      {
        encoding: "utf8",
      },
    );
    expect(sh.stdout).toBe(`${values.DB}\n${values.KEY}`);
  });

  it("reads only non-empty values", () => {
    expect(readEnvValues("A=\nB=x\nC=  \n# D=y\n")).toEqual({ B: "x" });
  });

  it("writes the file with mode 0600, replacing it atomically", async () => {
    const file = join(tmp, "written.env");
    writeFileSync(file, "OLD=1\n", { mode: 0o644 });
    await writeEnvFile(file, "NEW=2\n");
    expect(readFileSync(file, "utf8")).toBe("NEW=2\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("generates 64-hex-character secrets, a new one each time", () => {
    const a = newSecret();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newSecret()).not.toBe(a);
  });
});

describe("the home-network address", () => {
  it("prefers a private address on a wired or Wi-Fi interface", () => {
    expect(
      lanAddress({
        lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
        docker0: [{ address: "10.0.0.1", family: "IPv4", internal: false }],
        tailscale0: [{ address: "100.64.0.7", family: "IPv4", internal: false }],
        "br-1a2b": [{ address: "192.168.1.99", family: "IPv4", internal: false }],
        wlp2s0: [
          { address: "fe80::1", family: "IPv6", internal: false },
          { address: "192.168.1.20", family: "IPv4", internal: false },
        ],
        eno1: [{ address: "10.0.0.5", family: 4, internal: false }],
      }),
    ).toBe("192.168.1.20");
  });

  it("takes another private interface when that's all there is; null when none", () => {
    expect(lanAddress({ bond0: [{ address: "10.0.0.9", family: "IPv4", internal: false }] })).toBe(
      "10.0.0.9",
    );
    expect(
      lanAddress({
        lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
        eth0: [{ address: "203.0.113.4", family: "IPv4", internal: false }],
        utun3: [{ address: "10.0.0.8", family: "IPv4", internal: false }],
      }),
    ).toBeNull();
  });

  it("builds a nip.io name, or localhost without an address", () => {
    expect(defaultAppUrl("192.168.1.20", 4001)).toBe("http://192.168.1.20.nip.io:4001");
    expect(defaultAppUrl(null, 4100)).toBe("http://localhost:4100");
    expect(isBareIp("http://192.168.1.20:4001")).toBe(true);
    expect(isBareIp("http://192.168.1.20.nip.io:4001")).toBe(false);
  });
});

describe("Supabase values", () => {
  const ref = "abcdefghijklmnopqrst";
  it("finds the project in the URL and in either connection string", () => {
    expect(refFromProjectUrl(`https://${ref}.supabase.co`)).toBe(ref);
    expect(refFromProjectUrl("http://127.0.0.1:54321")).toBeNull();
    expect(
      refFromDbUrl(
        `postgresql://postgres.${ref}:pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`,
      ),
    ).toBe(ref);
    expect(refFromDbUrl(`postgresql://postgres:pw@db.${ref}.supabase.co:5432/postgres`)).toBe(ref);
    expect(refFromDbUrl("postgresql://app:pw@127.0.0.1:5432/x")).toBeNull();
  });

  it("splits a connection string into libpq variables", () => {
    expect(
      dbUrlToPgEnv(
        "postgresql://postgres.abc:p%40ss%23@pooler.example.com:5432/postgres?sslmode=require",
      ),
    ).toEqual({
      PGHOST: "pooler.example.com",
      PGPORT: "5432",
      PGUSER: "postgres.abc",
      PGPASSWORD: "p@ss#",
      PGDATABASE: "postgres",
      PGCONNECT_TIMEOUT: "15",
      PGAPPNAME: "encore-setup",
      PGSSLMODE: "require",
    });
    expect(() => dbUrlToPgEnv("mysql://x@y/z")).toThrow();
  });

  it("says what is wrong with a pasted value", () => {
    expect(checks.NEXT_PUBLIC_SUPABASE_URL(`https://${ref}.supabase.co`)).toBeNull();
    expect(checks.NEXT_PUBLIC_SUPABASE_URL("https://supabase.com/dashboard/project/x")).toMatch(
      /dashboard/,
    );
    expect(checks.NEXT_PUBLIC_SUPABASE_URL(`https://${ref}.supabase.co/rest/v1`)).toMatch(/path/);
    expect(checks.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY("sb_secret_x")).toMatch(/secret/);
    expect(checks.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY("sb_publishable_x")).toBeNull();
    expect(checks.SUPABASE_SECRET_KEY("sb_publishable_x")).toMatch(/publishable/);
    expect(checks.SUPABASE_SECRET_KEY("sb_secret_x")).toBeNull();
    expect(
      checks.SUPABASE_DB_URL("postgresql://postgres.x:[YOUR-PASSWORD]@h:5432/postgres"),
    ).toMatch(/YOUR-PASSWORD/);
    expect(checks.SUPABASE_DB_URL("postgresql://postgres.x:pw@h:6543/postgres")).toMatch(/session/);
    expect(checks.SUPABASE_DB_URL("postgresql://postgres.x@h:5432/postgres")).toMatch(/password/);
    expect(checks.SUPABASE_DB_URL("postgresql://postgres.x:it's@h:5432/postgres")).toMatch(/quote/);
    expect(checks.SUPABASE_DB_URL("postgresql://postgres.x:pw@h:5432/postgres")).toBeNull();
    expect(checks.ENCORE_TZ("Europe/London")).toBeNull();
    expect(checks.ENCORE_TZ("Mars/Olympus")).not.toBeNull();
    expect(checks.NEXT_PUBLIC_APP_URL("karaoke.local")).not.toBeNull();
  });
});

describe("the database and the catalogue", () => {
  it("knows Encore's tables and views from the migrations", () => {
    const names = encoreRelations(join(ROOT, "supabase", "migrations"));
    for (const t of ["catalogue_videos", "rooms", "song_lists", "songs", "households"])
      expect(names.has(t)).toBe(true);
    expect(names.has("invoices")).toBe(false);
  });

  it("reads apply.sh's dry run", () => {
    expect(parseDryRun("Pending (2):\n  20260101000000_a.sql\n  20260102000000_b.sql\n")).toEqual({
      pending: ["20260101000000_a.sql", "20260102000000_b.sql"],
    });
    expect(parseDryRun("Nothing to apply: every migration in migrations/ is recorded.\n")).toEqual({
      pending: [],
    });
    expect(parseDryRun("apply.sh: psql not found")).toBeNull();
  });

  it("reads the bundled catalogue's header", async () => {
    const h = await readCatalogueHeader(join(ROOT, "data", "encore-catalogue.ndjson.gz"));
    expect(h).toMatchObject({ format: "encore-catalogue", version: 1 });
    expect(h!.videos).toBeGreaterThan(40_000);
    const bad = join(tmp, "not.gz");
    writeFileSync(bad, "plain text");
    expect(await readCatalogueHeader(bad)).toBeNull();
  });
});

describe("childEnv", () => {
  it("drops the env file's names and the app's, keeps the rest, adds extras", () => {
    const env = childEnv(
      {
        PATH: "/bin",
        HOME: "/h",
        NEXT_PUBLIC_APP_URL: "http://shell",
        SUPABASE_DB_URL: "postgresql://shell",
        YOUTUBE_API_KEY: "k",
        ENCORE_TZ: "Europe/Paris",
        ENCORE_SETUP_ADMIN_PASSWORD: "pw",
        OTHER: "1",
      },
      ["ENCORE_TZ"],
      { ENCORE_ENV_FILE: "/x.env" },
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", OTHER: "1", ENCORE_ENV_FILE: "/x.env" });
  });
});
