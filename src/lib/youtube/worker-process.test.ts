// @vitest-environment node
// Runs worker/main.ts as a real process under plain Node 24 (the same command as
// `pnpm worker`), with an empty env file so it never reaches Supabase or YouTube.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { putPair, putZip } from "../library/testing";

const ROOT = resolve(__dirname, "../../..");
const EMPTY_ENV = join(mkdtempSync(join(tmpdir(), "encore-worker-")), "empty.env");
writeFileSync(EMPTY_ENV, "");

function run(
  args: string[],
  opts: { signalAfter?: RegExp; env?: Record<string, string> } = {},
): Promise<{ code: number | null; out: string }> {
  return new Promise((done, fail) => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      ENCORE_ENV_FILE: EMPTY_ENV,
      ...opts.env,
    };
    const p = spawn(
      process.execPath,
      [
        "--conditions=react-server",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import",
        "./worker/register.mjs",
        "worker/main.ts",
        ...args,
      ],
      { cwd: ROOT, env },
    );
    let out = "";
    let signalled = false;
    const onData = (b: Buffer) => {
      out += b.toString();
      if (opts.signalAfter && !signalled && opts.signalAfter.test(out)) {
        signalled = true;
        p.kill("SIGTERM");
      }
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    const t = setTimeout(
      () => (p.kill("SIGKILL"), fail(new Error(`timeout; output so far:\n${out}`))),
      20_000,
    );
    p.on("close", (code) => (clearTimeout(t), done({ code, out })));
  });
}

describe("worker process", () => {
  it("--check loads every module under plain Node", async () => {
    const r = await run(["--check"]);
    expect(r.out).toMatch(/check ok: all worker modules load/);
    expect(r.code).toBe(0);
  });

  it("--help prints the usage and exits 0", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^usage: pnpm worker /m);
  });

  it("--once without keys says what's missing and exits non-zero", async () => {
    const r = await run(["--once"]);
    expect(r.out).toMatch(
      /not configured: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY, YOUTUBE_API_KEY \(optional\) missing/,
    );
    expect(r.code).toBe(78);
  });

  it("loop mode without keys idles politely and exits cleanly on SIGTERM", async () => {
    const r = await run([], { signalAfter: /idling until restarted/ });
    expect(r.out).toMatch(/SIGTERM: finishing the current step/);
    expect(r.code).toBe(0);
  });

  it("loop mode with the database but no YouTube key and no library: sweeps rooms, says sync is off", async () => {
    const home = mkdtempSync(join(tmpdir(), "encore-worker-home-")); // no ~/encore-library
    const r = await run([], {
      signalAfter: /channel sync off/,
      env: {
        HOME: home,
        // Nothing listens on port 9: the sweep's call fails and is logged, which is fine here.
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9",
        SUPABASE_SECRET_KEY: "sb_secret_test_only",
      },
    });
    expect(r.out).toMatch(
      /channel sync off: no YOUTUBE_API_KEY \(optional\)\. Running the idle-room sweep/,
    );
    expect(r.out).toMatch(/library scans off/);
    expect(r.out).not.toMatch(/idling until restarted/);
    expect(r.code).toBe(0);
  });

  it("--once with the database but no YouTube key says the key is what's missing", async () => {
    const r = await run(["--once"], {
      env: { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x" },
    });
    expect(r.out).toMatch(
      /YOUTUBE_API_KEY \(optional\) missing .*everything else works without the key/,
    );
    expect(r.code).toBe(78);
  });

  it("--export-catalogue and --import-catalogue need a file and the database", async () => {
    expect((await run(["--import-catalogue"])).code).toBe(64);
    expect((await run(["--export-catalogue", "a", "--import-catalogue", "b"])).out).toMatch(
      /one at a time/,
    );
    expect((await run(["--export-catalogue", "a", "--dry-run"])).code).toBe(64);
    const r = await run(["--import-catalogue", "/nonexistent.ndjson.gz", "--dry-run"]);
    expect(r.out).toMatch(/NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed/);
    expect(r.code).toBe(78);
  });

  it("--import-catalogue refuses a file of another format before touching the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "encore-worker-cat-"));
    const f = join(dir, "not-a-catalogue.ndjson");
    writeFileSync(f, '{"hello":"world"}\n');
    const r = await run(["--import-catalogue", f, "--dry-run"], {
      env: { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x" },
    });
    expect(r.out).toMatch(/not imported: not an Encore catalogue file/);
    expect(r.code).toBe(65);
    const missing = await run(["--import-catalogue", join(dir, "nope.gz")], {
      env: { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "x" },
    });
    expect(missing.out).toMatch(/can't read .*nope\.gz: ENOENT/);
    expect(missing.code).toBe(66);
  });

  it("rejects unknown arguments with usage", async () => {
    const r = await run(["--bogus"]);
    expect(r.out).toMatch(/usage: pnpm worker/);
    expect(r.code).toBe(64);
  });

  it("--language takes en, th, id or other", async () => {
    const r = await run(["--add-channel", "@x", "--language", "ms"]);
    expect(r.out).toMatch(/--language must be en, th, id, other/);
    expect(r.out).toMatch(/\[--language en\|th\|id\|other\]/);
    expect(r.code).toBe(64);
  });

  it("--scan-library --dry-run with no database: scans the folder against an empty catalogue", async () => {
    const lib = mkdtempSync(join(tmpdir(), "encore-worker-lib-"));
    const cache = mkdtempSync(join(tmpdir(), "encore-worker-cache-"));
    await putPair(lib, "Queen/Queen - Bohemian Rhapsody", 3, 1);
    await putZip(lib, "Zips/SC8245-03 - ABBA - Waterloo", 3, 2);
    const r = await run(["--scan-library", "--dry-run"], {
      env: { ENCORE_LIBRARY_DIR: lib, ENCORE_LIBRARY_CACHE: join(cache, "c") },
    });
    expect(r.out).toMatch(/no database configured: a dry run against an empty catalogue/);
    expect(r.out).toMatch(/2 song file\(s\); 2 new, 0 changed/);
    expect(r.out).toMatch(/songs \+2/);
    expect(r.code).toBe(0);
  });

  it("--scan-library for real needs the database", async () => {
    const r = await run(["--scan-library"]);
    expect(r.out).toMatch(/NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed/);
    expect(r.code).toBe(78);
  });

  it("--prune-library-cache needs the database, even for a dry run", async () => {
    const r = await run(["--prune-library-cache", "--dry-run"]);
    expect(r.out).toMatch(/pruning needs the database/);
    expect(r.code).toBe(78);
  });
});
