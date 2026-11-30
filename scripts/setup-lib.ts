/**
 * `pnpm encore:setup`: guided, re-runnable first-time setup (scripts/setup.ts wires it up).
 *
 * Everything that touches the outside world comes in through `SetupDeps` (prompts, child
 * processes, HTTP, the network interfaces), so the flow is tested with stubs and against a
 * throwaway Postgres. Only node: built-ins here: it must run before `pnpm install` has.
 *
 * Rules it keeps:
 *   - never overwrites a value already in the env file, and never prints a value from it;
 *   - never loads the env file into its own environment, and starts every child process
 *     with those names removed from the inherited environment, so a shell that sourced
 *     .env.local can't override the file (or bake the wrong values into a build);
 *   - the connection string never goes on a command line: psql gets libpq variables.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseEnv } from "node:util";
import { createGunzip } from "node:zlib";

// ---------------------------------------------------------------------------
// Arguments

export interface SetupOptions {
  mode: "setup" | "check" | "help";
  yes: boolean;
  envFile: string;
  port: number | null;
  appUrl: string | null;
  build: boolean | null; // null: ask (interactive) / don't (--yes)
  skipSongs: boolean;
}

export const USAGE = `Usage: pnpm encore:setup [options]

Guided first-time setup: checks the tools, writes .env.local, checks the Supabase project,
applies the database migrations, loads the bundled song catalogue, sets the admin sign-in
and builds the app. Safe to run again: every step that is already done is skipped.

  --check            report what is configured or missing; change nothing
  --yes, -y          don't ask: take values from the environment (same names as in
                     .env.example) and the flags below; fail with the names still missing
  --env-file <path>  the env file to write (default .env.local; ENCORE_ENV_FILE too)
  --port <n>         the port Encore listens on (default 4001)
  --app-url <url>    NEXT_PUBLIC_APP_URL (default http://<this machine's LAN IP>.nip.io:<port>)
  --build            build the app at the end without asking
  --no-build         don't build at the end
  --skip-songs       don't import the bundled catalogue or seed the theme lists
  --help, -h         this text

Non-interactive admin sign-in: ENCORE_SETUP_ADMIN_PASSWORD (and ENCORE_SETUP_ADMIN_USER,
default "admin") in the environment. Never pass a password as a flag.`;

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined>,
  repoRoot: string,
): { ok: true; options: SetupOptions } | { ok: false; error: string } {
  const o: SetupOptions = {
    mode: "setup",
    yes: false,
    envFile: env.ENCORE_ENV_FILE?.trim() || join(repoRoot, ".env.local"),
    port: null,
    appUrl: null,
    build: null,
    skipSongs: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--") continue;
      else if (a === "--help" || a === "-h") o.mode = "help";
      else if (a === "--check") o.mode = "check";
      else if (a === "--yes" || a === "-y") o.yes = true;
      else if (a === "--env-file") o.envFile = value();
      else if (a === "--port") {
        const p = parsePort(value());
        if (p === null) return { ok: false, error: "--port must be a whole number, 1024-65535" };
        o.port = p;
      } else if (a === "--app-url") o.appUrl = value();
      else if (a === "--build") o.build = true;
      else if (a === "--no-build") o.build = false;
      else if (a === "--skip-songs") o.skipSongs = true;
      else return { ok: false, error: `unknown option: ${a}` };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
  o.envFile = resolve(repoRoot, o.envFile);
  return { ok: true, options: o };
}

export function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1024 && n <= 65535 ? n : null;
}

// ---------------------------------------------------------------------------
// The env file

/** A random secret for ENCORE_ADMIN_SESSION_SECRET / ENCORE_MEDIA_SECRET: 64 hex characters. */
export function newSecret(): string {
  return randomBytes(32).toString("hex");
}

const BARE = /^[A-Za-z0-9_.:/@%+=,~-]*$/;

/**
 * One value as a line the three readers agree on: Next's loader, Node's parseEnv and a
 * shell's `set -a; . ./.env.local` (supabase/apply.sh's instructions). Plain characters
 * stay bare; anything else is single-quoted. A single quote or a line break can't be
 * written safely: the caller asks again.
 */
export function formatEnvValue(value: string): string {
  if (BARE.test(value)) return value;
  if (/['\r\n]/.test(value))
    throw new Error("can't contain a single quote or a line break (URL-encode it: ' is %27)");
  return `'${value}'`;
}

const ASSIGN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Every non-empty value in an env file's text (Node's parser, the same one the worker uses). */
export function readEnvValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parseEnv(text))) if (v && v.trim() !== "") out[k] = v;
  return out;
}

/**
 * Fills in `updates` without ever replacing a value that is already there.
 * A name whose lines are all empty (`NAME=` from .env.example) gets its first line set
 * and any later empty duplicates dropped (a later empty line would win when read).
 * A name not in the file is appended. Comments, order and other lines are kept.
 */
export function mergeEnv(
  text: string,
  updates: Record<string, string>,
): { text: string; written: string[]; kept: string[] } {
  const present = readEnvValues(text);
  const kept = Object.keys(updates).filter((k) => k in present);
  const todo = new Map(Object.entries(updates).filter(([k]) => !(k in present)));
  const done = new Set<string>();
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    const m = ASSIGN.exec(line);
    const name = m?.[1];
    if (name && todo.has(name)) {
      if (done.has(name)) continue; // a later empty duplicate
      out.push(`${name}=${formatEnvValue(todo.get(name)!)}`);
      done.add(name);
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  for (const [name, value] of todo)
    if (!done.has(name)) out.push(`${name}=${formatEnvValue(value)}`);
  return { text: out.join("\n") + "\n", written: [...todo.keys()], kept };
}

/**
 * `text` with `name` set to `value`, replacing what it had: the first line that assigns it
 * is rewritten and later ones are dropped (a later line would win when read). Appended
 * when absent. Only for a value that failed its check: mergeEnv never overwrites.
 */
export function replaceEnvValue(text: string, name: string, value: string): string {
  const out: string[] = [];
  let done = false;
  for (const line of text.split(/\r?\n/)) {
    if (ASSIGN.exec(line)?.[1] === name) {
      if (!done) out.push(`${name}=${formatEnvValue(value)}`);
      done = true;
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  if (!done) out.push(`${name}=${formatEnvValue(value)}`);
  return out.join("\n") + "\n";
}

/** Writes the env file atomically with mode 0600 (a temp file beside it, then a rename). */
export async function writeEnvFile(path: string, text: string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

// ---------------------------------------------------------------------------
// The network address

export interface NetIf {
  address: string;
  family: string | number;
  internal: boolean;
}

const VIRTUAL_IF =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|tun|tap|wg|zt|lxc|lxd|cni|flannel|cali|kube|podman|utun|ham)/i;
const PHYSICAL_IF = /^(en|eth|wl|wlan|wi-?fi|ethernet)/i;

function privateRank(ip: string): number {
  if (/^192\.168\./.test(ip)) return 0;
  if (/^10\./.test(ip)) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  return -1;
}

/**
 * This machine's address on the home network: a private IPv4 address on a real
 * interface (not Docker, VPN, Tailscale or other virtual ones), wired or Wi-Fi first.
 * Null when there is none.
 */
export function lanAddress(interfaces: Record<string, NetIf[] | undefined>): string | null {
  const found: { ip: string; score: number }[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL_IF.test(name)) continue;
    for (const i of list ?? []) {
      if (i.internal || !(i.family === "IPv4" || i.family === 4)) continue;
      const rank = privateRank(i.address);
      if (rank < 0) continue;
      found.push({ ip: i.address, score: (PHYSICAL_IF.test(name) ? 0 : 10) + rank });
    }
  }
  found.sort((a, b) => a.score - b.score);
  return found[0]?.ip ?? null;
}

/** http://<ip>.nip.io:<port>: a name, because YouTube refuses most embeds on a bare IP. */
export function defaultAppUrl(ip: string | null, port: number): string {
  return ip ? `http://${ip}.nip.io:${port}` : `http://localhost:${port}`;
}

// ---------------------------------------------------------------------------
// Supabase values

/** The project ref from https://<ref>.supabase.co. */
export function refFromProjectUrl(url: string): string | null {
  try {
    return (
      /^([a-z0-9]{20})\.supabase\.co$/i.exec(new URL(url).hostname)?.[1]?.toLowerCase() ?? null
    );
  } catch {
    return null;
  }
}

/** The project ref from a connection string: user postgres.<ref> (pooler) or host db.<ref>.supabase.co. */
export function refFromDbUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const user = decodeURIComponent(u.username);
    return (
      /^postgres\.([a-z0-9]{20})$/i.exec(user)?.[1]?.toLowerCase() ??
      /^db\.([a-z0-9]{20})\.supabase\.co$/i.exec(u.hostname)?.[1]?.toLowerCase() ??
      null
    );
  } catch {
    return null;
  }
}

/** libpq variables from a connection string (as supabase/apply.sh does). */
export function dbUrlToPgEnv(url: string): Record<string, string> {
  const u = new URL(url);
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:")
    throw new Error("must start with postgresql://");
  const env: Record<string, string> = {
    PGHOST: u.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: u.port || "5432",
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres",
    PGCONNECT_TIMEOUT: "15",
    PGAPPNAME: "encore-setup",
  };
  const names: Record<string, string> = {
    sslmode: "PGSSLMODE",
    sslrootcert: "PGSSLROOTCERT",
    connect_timeout: "PGCONNECT_TIMEOUT",
  };
  for (const [k, v] of u.searchParams) if (names[k]) env[names[k]] = v;
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
}

type Check = (value: string) => string | null; // an error message, or null

function checkUrl(v: string): URL | null {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

export const checks: Record<string, Check> = {
  NEXT_PUBLIC_SUPABASE_URL: (v) => {
    const u = checkUrl(v);
    if (!u) return "that isn't a web address (it looks like https://<project-ref>.supabase.co)";
    if (/(^|\.)supabase\.com$/i.test(u.hostname))
      return "that is the dashboard's address; use the Project URL, https://<ref>.supabase.co";
    if (u.pathname !== "/" && u.pathname !== "")
      return "use the Project URL alone, without a path (https://<ref>.supabase.co)";
    return null;
  },
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: (v) => {
    if (v.startsWith("sb_secret_"))
      return "that is the secret key; this one starts sb_publishable_";
    if (!v.startsWith("sb_publishable_") && !v.startsWith("eyJ"))
      return "a publishable key starts sb_publishable_";
    return null;
  },
  SUPABASE_SECRET_KEY: (v) => {
    if (v.startsWith("sb_publishable_"))
      return "that is the publishable key; this one starts sb_secret_";
    if (!v.startsWith("sb_secret_") && !v.startsWith("eyJ"))
      return "a secret key starts sb_secret_";
    return null;
  },
  SUPABASE_DB_URL: (v) => {
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      return "that isn't a connection string (it starts postgresql://)";
    }
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:")
      return "a connection string starts postgresql://";
    if (/YOUR[-_]PASSWORD/i.test(v))
      return "put your database password in place of [YOUR-PASSWORD]";
    if (!u.password) return "the connection string has no password in it";
    if (u.port === "6543")
      return "that is the transaction pooler (port 6543); use the session pooler string (port 5432)";
    try {
      formatEnvValue(v);
    } catch (e) {
      return `the password ${(e as Error).message}`;
    }
    return null;
  },
  NEXT_PUBLIC_APP_URL: (v) => {
    const u = checkUrl(v);
    if (!u) return "that isn't a web address (http://... or https://...)";
    if (u.pathname !== "/" && u.pathname !== "") return "use the address alone, without a path";
    return null;
  },
  ENCORE_TZ: (v) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: v });
      return null;
    } catch {
      return "not a time zone name (like Europe/London or America/New_York)";
    }
  },
  YOUTUBE_API_KEY: (v) => (/\s/.test(v) ? "a key has no spaces" : null),
};

/** True for a bare IPv4/IPv6 host: YouTube refuses most embeds on such a page. */
export function isBareIp(url: string): boolean {
  const h = checkUrl(url)?.hostname ?? "";
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[");
}

// ---------------------------------------------------------------------------
// The database

/** Tables and views Encore's migrations create in `public`. */
export function encoreRelations(migrationsDir: string): Set<string> {
  const names = new Set<string>();
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql"))) {
    const sql = readFileSync(join(migrationsDir, f), "utf8");
    for (const m of sql.matchAll(
      /create\s+(?:or\s+replace\s+)?(?:table|view|materialized\s+view)\s+(?:if\s+not\s+exists\s+)?public\.([a-z_][a-z0-9_]*)/gi,
    ))
      names.add(m[1].toLowerCase());
  }
  return names;
}

/** `Pending (N):` / `Nothing to apply` from `supabase/apply.sh --dry-run`. */
export function parseDryRun(output: string): { pending: string[] } | null {
  if (/Nothing to apply/.test(output)) return { pending: [] };
  const m = /Pending \((\d+)\):\n((?:\s+\S+\n?)*)/.exec(output);
  if (!m) return null;
  return {
    pending: m[2]
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/** The header line of a catalogue file (format, version, counts), or null. */
export async function readCatalogueHeader(
  file: string,
): Promise<{ format: string; version: number; exportedAt: string; videos: number } | null> {
  const input = createReadStream(file).pipe(createGunzip());
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const h = JSON.parse(line) as {
        type?: string;
        format?: string;
        version?: number;
        exportedAt?: string;
        counts?: { videos?: number };
      };
      if (h.type !== "header" || typeof h.counts?.videos !== "number") return null;
      return {
        format: String(h.format),
        version: Number(h.version),
        exportedAt: String(h.exportedAt),
        videos: h.counts.videos,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

// ---------------------------------------------------------------------------
// The flow

export interface RunResult {
  code: number | null;
  out: string;
}

export interface SetupDeps {
  repoRoot: string;
  /** The environment this process was started with (never the env file's values). */
  env: Record<string, string | undefined>;
  interactive: boolean;
  out(line: string): void;
  ask(question: string): Promise<string>;
  askHidden(question: string): Promise<string>;
  /**
   * Runs a program. `capture`: return its output instead of showing it. `input`: its stdin.
   * Never throws for a non-zero exit; `code` is null when it couldn't start.
   */
  run(
    cmd: string,
    args: string[],
    opts: { env: Record<string, string | undefined>; capture?: boolean; input?: string },
  ): Promise<RunResult>;
  fetch: typeof fetch;
  interfaces(): Record<string, NetIf[] | undefined>;
  nodeVersion: string;
  timeZone: string;
  homedir: string;
}

/** What each value is and where to find it, one line each. */
const FIELDS = [
  {
    name: "NEXT_PUBLIC_SUPABASE_URL",
    label: "Supabase Project URL",
    where:
      "Supabase dashboard > your project > Project Settings > Data API: Project URL (https://<ref>.supabase.co)",
    secret: false,
  },
  {
    name: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    label: "Supabase publishable key",
    where: "Project Settings > API Keys: the publishable key (sb_publishable_...)",
    secret: false,
  },
  {
    name: "SUPABASE_SECRET_KEY",
    label: "Supabase secret key",
    where:
      "Project Settings > API Keys > Secret keys: reveal and copy (sb_secret_...). It stays on this machine",
    secret: true,
  },
  {
    name: "SUPABASE_DB_URL",
    label: "Database connection string",
    where:
      'the "Connect" button at the top of the dashboard > Session pooler: the postgresql:// string, with your database password in place of [YOUR-PASSWORD]',
    secret: true,
  },
] as const;

const REQUIRED = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_DB_URL",
  "NEXT_PUBLIC_APP_URL",
  "ENCORE_ADMIN_SESSION_SECRET",
  "ENCORE_MEDIA_SECRET",
] as const;

export const DEFAULT_PORT = 4001;
export const CATALOGUE_FILE = join("data", "encore-catalogue.ndjson.gz");

/** Stops the flow with a message; exit code 1. */
class Stop extends Error {}

function displayPath(repoRoot: string, p: string): string {
  const r = relative(repoRoot, p);
  return r && !r.startsWith("..") && !isAbsolute(r) ? r : p;
}

function majorOf(version: string): number {
  return Number(/^v?(\d+)/.exec(version)?.[1] ?? 0);
}

/**
 * The environment for a child process: ours, minus every name the env file sets (and
 * the app's own names), so the child reads the env file and nothing else; plus `extra`.
 */
export function childEnv(
  base: Record<string, string | undefined>,
  fileNames: Iterable<string>,
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const drop = new Set(fileNames);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (drop.has(k) || k.startsWith("NEXT_PUBLIC_") || k.startsWith("SUPABASE_")) continue;
    if (k === "YOUTUBE_API_KEY" || k === "ENCORE_ENV_FILE" || k === "ENCORE_SETUP_ADMIN_PASSWORD")
      continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

interface Ctx {
  deps: SetupDeps;
  o: SetupOptions;
  values: Record<string, string>; // the env file's values after step 2
  fileNames: string[];
  envShown: string;
}

async function askValid(
  deps: SetupDeps,
  question: string,
  check: Check | undefined,
  opts: { secret?: boolean; fallback?: string; optional?: boolean },
): Promise<string> {
  for (;;) {
    const raw = (opts.secret ? await deps.askHidden(question) : await deps.ask(question)).trim();
    const value = raw === "" ? (opts.fallback ?? "") : raw;
    if (value === "" && opts.optional) return "";
    if (value === "") {
      deps.out("    This one is needed.");
      continue;
    }
    const problem = check?.(value);
    if (!problem) return value;
    deps.out(`    ${problem}. Try again.`);
  }
}

function header(deps: SetupDeps, n: number, title: string) {
  deps.out("");
  deps.out(`[${n}/7] ${title}`);
}

// --- step 1 ---------------------------------------------------------------

async function tool(deps: SetupDeps, cmd: string, args: string[]): Promise<string | null> {
  const r = await deps.run(cmd, args, { env: childEnv(deps.env, []), capture: true });
  return r.code === 0 ? r.out.trim().split("\n")[0] : null;
}

const PSQL_HELP = [
  "    psql (the PostgreSQL command-line client) applies the database migrations. Install it:",
  "      Debian/Ubuntu:  sudo apt install postgresql-client",
  "      Fedora:         sudo dnf install postgresql",
  "      macOS:          brew install libpq && brew link --force libpq",
  "      Windows:        use WSL (Ubuntu) and the Debian/Ubuntu line",
];

/** The pnpm version package.json pins (packageManager), or "latest". */
export function pnpmVersion(repoRoot: string): string {
  try {
    const pm = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).packageManager;
    const m = typeof pm === "string" ? /^pnpm@(\d+\.\d+\.\d+)/.exec(pm) : null;
    return m ? m[1] : "latest";
  } catch {
    return "latest";
  }
}

async function stepTools(c: Ctx, check: boolean): Promise<{ problems: number; psql: boolean }> {
  const { deps } = c;
  let problems = 0;
  const major = majorOf(deps.nodeVersion);
  if (major >= 24) deps.out(`  Node ${deps.nodeVersion}: OK`);
  else {
    problems++;
    deps.out(
      `  Node ${deps.nodeVersion}: TOO OLD. Encore needs Node 24 or newer (https://nodejs.org).`,
    );
  }
  const pnpm = await tool(deps, "pnpm", ["--version"]);
  if (pnpm) deps.out(`  pnpm ${pnpm}: OK`);
  else {
    problems++;
    // Node 24 ships corepack, which provides the pnpm version package.json names; newer
    // Node releases may not, and then npm installs that version directly.
    const corepack = await tool(deps, "corepack", ["--version"]);
    deps.out(
      corepack
        ? "  pnpm: MISSING. Turn it on with `corepack enable` (corepack comes with Node 24)."
        : `  pnpm: MISSING. Install it with \`npm install -g pnpm@${pnpmVersion(deps.repoRoot)}\` (this Node has no corepack).`,
    );
  }
  const psql = await tool(deps, "psql", ["--version"]);
  if (psql) deps.out(`  ${psql}: OK`);
  else {
    problems++;
    deps.out("  psql: MISSING.");
    for (const l of PSQL_HELP) deps.out(l);
  }
  const py = await tool(deps, "python3", ["--version"]);
  if (py) deps.out(`  ${py}: OK`);
  else {
    problems++;
    deps.out("  python3: MISSING. supabase/apply.sh uses it to read the connection string.");
  }
  const installed = existsSync(join(deps.repoRoot, "node_modules", ".modules.yaml"));
  if (installed) deps.out("  Dependencies: installed");
  else if (check) {
    problems++;
    deps.out("  Dependencies: NOT INSTALLED. Run `pnpm install`.");
  } else if (pnpm) {
    const go =
      c.o.yes ||
      (await confirm(deps, "  Dependencies aren't installed. Run `pnpm install` now?", true));
    if (!go) throw new Stop("Run `pnpm install`, then run this again.");
    deps.out("  Running pnpm install --frozen-lockfile ...");
    const r = await deps.run("pnpm", ["install", "--frozen-lockfile"], {
      env: childEnv(deps.env, []),
    });
    if (r.code !== 0) throw new Stop("`pnpm install` failed (see above).");
    deps.out("  Dependencies: installed");
  }
  return { problems, psql: Boolean(psql && py) };
}

async function confirm(deps: SetupDeps, q: string, def: boolean): Promise<boolean> {
  if (!deps.interactive) return def;
  const a = (await deps.ask(`${q} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  if (a === "") return def;
  return a === "y" || a === "yes";
}

// --- step 2 ---------------------------------------------------------------

async function stepEnvFile(c: Ctx): Promise<void> {
  const { deps, o } = c;
  const path = o.envFile;
  let text: string;
  if (existsSync(path)) {
    text = readFileSync(path, "utf8");
    const mode = statSync(path).mode & 0o777;
    deps.out(`  ${c.envShown} exists; values already in it are kept.`);
    if (mode & 0o077) {
      await chmod(path, 0o600);
      deps.out(`  Made ${c.envShown} readable by you only (it was mode ${mode.toString(8)}).`);
    }
  } else {
    const example = join(deps.repoRoot, ".env.example");
    text = existsSync(example) ? readFileSync(example, "utf8") : "";
    await writeEnvFile(path, text);
    deps.out(
      `  Created ${c.envShown}${existsSync(example) ? " from .env.example" : ""} (readable by you only).`,
    );
  }
  const have = readEnvValues(text);
  const updates: Record<string, string> = {};
  const missing: string[] = [];
  const fromEnv = (name: string) => (o.yes ? deps.env[name]?.trim() || "" : "");

  const take = async (
    name: string,
    label: string,
    where: string,
    opts: { secret?: boolean; fallback?: string; optional?: boolean; flag?: string | null } = {},
  ) => {
    if (have[name]) {
      deps.out(`  ${name}: already set`);
      return have[name];
    }
    let value = opts.flag ?? fromEnv(name);
    if (!value && o.yes && opts.fallback) value = opts.fallback;
    if (value) {
      const problem = checks[name]?.(value);
      if (problem) throw new Stop(`${name}: ${problem}.`);
    } else if (deps.interactive && !o.yes) {
      deps.out(`  ${label}: ${where}`);
      const suffix = opts.fallback
        ? ` [${opts.fallback}]`
        : opts.optional
          ? " (Enter to skip)"
          : "";
      value = await askValid(deps, `    ${name}${suffix}: `, checks[name], opts);
    }
    if (value) {
      updates[name] = value;
      deps.out(`  ${name}: set${opts.secret ? " (hidden)" : ""}`);
    } else if (opts.optional) deps.out(`  ${name}: skipped`);
    else missing.push(name);
    return value;
  };

  for (const f of FIELDS) await take(f.name, f.label, f.where, { secret: f.secret });

  for (const name of ["ENCORE_ADMIN_SESSION_SECRET", "ENCORE_MEDIA_SECRET"]) {
    if (have[name]) deps.out(`  ${name}: already set`);
    else {
      updates[name] = newSecret();
      deps.out(`  ${name}: generated (a new random secret)`);
    }
  }

  // The address phones and the TV open, and the port behind it.
  let appUrl = have.NEXT_PUBLIC_APP_URL ?? "";
  if (appUrl) deps.out("  NEXT_PUBLIC_APP_URL: already set");
  else {
    let port = o.port ?? parsePort(deps.env.ENCORE_PROD_PORT ?? "") ?? DEFAULT_PORT;
    if (deps.interactive && !o.yes && o.port === null && !o.appUrl) {
      deps.out(
        "  Port: the port Encore listens on (any free one; 4001 unless something else uses it).",
      );
      port = Number(
        await askValid(
          deps,
          `    Port [${port}]: `,
          (v) => (parsePort(v) ? null : "a number, 1024-65535"),
          {
            fallback: String(port),
          },
        ),
      );
    }
    const ip = lanAddress(deps.interfaces());
    const suggested = defaultAppUrl(ip, port);
    const value = await take(
      "NEXT_PUBLIC_APP_URL",
      "The address phones and the TV open",
      `a name rather than a bare IP, because YouTube refuses to play most videos on a page opened by IP; <ip>.nip.io is a free name that points at that IP${ip ? "" : ". No home-network address was found, so the default is localhost: change it to this machine's address"}`,
      { fallback: suggested, flag: o.appUrl },
    );
    appUrl = value;
    if (value && isBareIp(value))
      deps.out(
        "    Note: that is a bare IP. YouTube refuses most karaoke videos there; a name works.",
      );
  }

  // The port in the address is the port the app must serve: PM2's production server
  // (ENCORE_PROD_PORT) and `pnpm start` (ENCORE_PORT, read through
  // scripts/encore-settings.cjs) both take it, so the QR code and the server agree
  // whichever way it runs. A value already in the file is kept (--check flags a mismatch).
  const urlPort = appUrl ? checkUrl(appUrl)?.port : "";
  if (urlPort)
    for (const name of ["ENCORE_PROD_PORT", "ENCORE_PORT"])
      if (!have[name]) {
        updates[name] = urlPort;
        deps.out(`  ${name}: set to ${urlPort} (the port in NEXT_PUBLIC_APP_URL)`);
      }

  await take("ENCORE_TZ", "Time zone", "for the New Year midnight countdown", {
    fallback: deps.timeZone,
  });

  await take(
    "YOUTUBE_API_KEY",
    "YouTube Data API key (optional)",
    "lets Encore keep adding new songs from the channels and lets guests search YouTube; the bundled catalogue works without it. Get one free in the Google Cloud console (YouTube Data API v3 > Credentials)",
    { secret: true, optional: true },
  );

  // Saved before any stop below, so the next run starts from what was given.
  if (Object.keys(updates).length) {
    const current = readFileSync(path, "utf8");
    const merged = mergeEnv(current, updates);
    await writeEnvFile(path, merged.text);
    if (merged.written.length)
      deps.out(`  Saved to ${c.envShown}: ${merged.written.join(", ")} (values not shown).`);
  } else deps.out("  Nothing to change.");

  if (missing.length)
    throw new Stop(
      `Missing: ${missing.join(", ")}. ${o.yes ? "Set them in the environment or in " + c.envShown : "Add them to " + c.envShown} and run this again.`,
    );
  c.values = readEnvValues(readFileSync(path, "utf8"));
  c.fileNames = Object.keys(parseEnv(readFileSync(path, "utf8")));
  for (const name of REQUIRED)
    if (!c.values[name]) throw new Stop(`${name} is still empty in ${c.envShown}.`);
}

// --- step 3 ---------------------------------------------------------------

async function getJson(
  deps: SetupDeps,
  url: string,
  key: string,
): Promise<{ status: number; body: unknown } | { error: string }> {
  try {
    const r = await deps.fetch(url, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

async function psqlQuery(
  c: Ctx,
  sql: string,
): Promise<{ ok: true; rows: string[] } | { ok: false; error: string }> {
  let pg: Record<string, string>;
  try {
    pg = dbUrlToPgEnv(c.values.SUPABASE_DB_URL);
  } catch (e) {
    return { ok: false, error: `SUPABASE_DB_URL ${(e as Error).message}` };
  }
  const r = await c.deps.run("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    env: childEnv(c.deps.env, c.fileNames, pg),
    capture: true,
  });
  if (r.code !== 0)
    return {
      ok: false,
      error: r.out.trim().split("\n").filter(Boolean).slice(-2).join(" ") || "psql failed",
    };
  return { ok: true, rows: r.out.split("\n").filter((l) => l !== "") };
}

interface DbState {
  encore: number;
  foreign: string[];
}

async function dbState(c: Ctx): Promise<DbState> {
  // pg_class, not information_schema.tables: that one hides tables this role has no
  // rights on, and those are exactly the ones that belong to something else.
  const q = await psqlQuery(
    c,
    "select c.relname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') order by 1",
  );
  if (!q.ok) throw new Stop(`Couldn't read the database: ${q.error}`);
  const ours = encoreRelations(join(c.deps.repoRoot, "supabase", "migrations"));
  return {
    encore: q.rows.filter((t) => ours.has(t)).length,
    foreign: q.rows.filter((t) => !ours.has(t)),
  };
}

const ANON_HOWTO =
  'Supabase dashboard > Authentication > Sign In / Providers > "Allow anonymous sign-ins": on, then Save';

/**
 * A saved key that Supabase refused: a run (never --check) asks for it again, or under
 * --yes takes a different value from the environment, and saves it in place of the
 * refused one. Values that passed their checks are never touched. True when replaced.
 */
async function replaceRefused(c: Ctx, name: string, secret: boolean): Promise<boolean> {
  const { deps, o } = c;
  let value = "";
  if (o.yes) {
    const env = deps.env[name]?.trim() ?? "";
    if (env && env !== c.values[name] && !checks[name]?.(env)) value = env;
  } else if (deps.interactive) {
    deps.out(`  Paste ${name} again (Enter to stop here).`);
    value = await askValid(deps, `    ${name}: `, checks[name], { secret, optional: true });
  }
  if (!value || value === c.values[name]) return false;
  await writeEnvFile(o.envFile, replaceEnvValue(readFileSync(o.envFile, "utf8"), name, value));
  c.values = readEnvValues(readFileSync(o.envFile, "utf8"));
  deps.out(`  ${name}: replaced in ${c.envShown} (the old value was refused)`);
  return true;
}

async function stepSupabase(c: Ctx, check: boolean): Promise<number> {
  const { deps } = c;
  let problems = 0;
  const problem = (msg: string) => {
    if (!check) throw new Stop(msg);
    problems++;
    deps.out(`  PROBLEM: ${msg}`);
  };
  const base = c.values.NEXT_PUBLIC_SUPABASE_URL.replace(/\/+$/, "");
  const refused = (status: number) => status === 401 || status === 403;

  // 1. The API answers with the publishable key; anonymous sign-ins are on.
  const readSettings = () =>
    getJson(deps, `${base}/auth/v1/settings`, c.values.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY);
  let settings = await readSettings();
  while (!check && !("error" in settings) && refused(settings.status)) {
    deps.out("  Supabase refused the publishable key.");
    if (!(await replaceRefused(c, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", false))) break;
    settings = await readSettings();
  }
  if ("error" in settings)
    problem(
      `Couldn't reach ${base} (${settings.error}). Check NEXT_PUBLIC_SUPABASE_URL and the internet connection.`,
    );
  else if (refused(settings.status))
    problem(
      "Supabase refused the publishable key. Copy NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY again from Project Settings > API Keys.",
    );
  else if (settings.status !== 200)
    problem(
      `Supabase answered ${settings.status} at ${base}/auth/v1/settings. Is NEXT_PUBLIC_SUPABASE_URL right?`,
    );
  else {
    deps.out("  Supabase API: answers, publishable key accepted");
    const s = settings.body as {
      external?: { anonymous_users?: unknown };
      disable_signup?: unknown;
    } | null;
    const anon = s?.external?.anonymous_users;
    if (anon === true) deps.out("  Anonymous sign-ins: on");
    else if (anon === false)
      problem(
        `Anonymous sign-ins are off. Every TV and phone signs in anonymously, so without them no room can be made or joined (the screens say Encore isn't set up). Turn them on: ${ANON_HOWTO}.`,
      );
    else
      deps.out(`  Anonymous sign-ins: couldn't tell from the API. Check by hand: ${ANON_HOWTO}.`);
    if (s?.disable_signup === true)
      problem(
        'New sign-ups are switched off, which also stops anonymous sign-ins. Supabase dashboard > Authentication > Sign In / Providers > "Allow new users to sign up": on.',
      );
  }

  // 2. The secret key.
  const usersUrl = `${base}/auth/v1/admin/users?page=1&per_page=1`;
  let admin = await getJson(deps, usersUrl, c.values.SUPABASE_SECRET_KEY);
  while (!check && !("error" in admin) && admin.status !== 200) {
    deps.out("  Supabase refused the secret key.");
    if (!(await replaceRefused(c, "SUPABASE_SECRET_KEY", true))) break;
    admin = await getJson(deps, usersUrl, c.values.SUPABASE_SECRET_KEY);
  }
  if ("error" in admin) {
    if (!("error" in settings)) problem(`Couldn't check the secret key (${admin.error}).`);
  } else if (admin.status === 200) deps.out("  Secret key: accepted");
  else
    problem(
      "Supabase refused the secret key. Copy SUPABASE_SECRET_KEY again from Project Settings > API Keys > Secret keys.",
    );

  // 3. The connection string is for the same project.
  const ref = refFromProjectUrl(c.values.NEXT_PUBLIC_SUPABASE_URL);
  const dbRef = refFromDbUrl(c.values.SUPABASE_DB_URL);
  if (ref && dbRef && ref !== dbRef)
    problem(
      "SUPABASE_DB_URL is for a different Supabase project than NEXT_PUBLIC_SUPABASE_URL. Copy it from this project's Connect button.",
    );

  // 4. The database answers and holds nothing else.
  const ping = await psqlQuery(c, "select 1");
  if (!ping.ok) {
    problem(
      `Couldn't connect to the database: ${ping.error}. Check SUPABASE_DB_URL (the session pooler string, with your database password).`,
    );
    return problems;
  }
  deps.out("  Database: connected");
  const state = await dbState(c);
  if (state.foreign.length) {
    const list =
      state.foreign.slice(0, 5).join(", ") +
      (state.foreign.length > 5 ? `, and ${state.foreign.length - 5} more` : "");
    problem(
      `This database already has tables that aren't Encore's (${list}). Encore needs a Supabase project of its own: create a new (free) project and use its values. Nothing was changed.`,
    );
  } else if (state.encore)
    deps.out(`  Database: already has Encore's tables (${state.encore}); continuing`);
  else deps.out("  Database: empty, ready for Encore");

  const pub = await psqlQuery(
    c,
    "select count(*) from pg_publication where pubname = 'supabase_realtime'",
  );
  if (pub.ok && pub.rows[0] === "0")
    deps.out(
      "  Warning: the supabase_realtime publication is missing, so screens won't update live. Database > Publications in the dashboard; new projects have it.",
    );
  return problems;
}

// --- step 4 ---------------------------------------------------------------

async function dryRun(c: Ctx): Promise<{ pending: string[] }> {
  const r = await c.deps.run("bash", [join(c.deps.repoRoot, "supabase", "apply.sh"), "--dry-run"], {
    env: childEnv(c.deps.env, c.fileNames, { SUPABASE_DB_URL: c.values.SUPABASE_DB_URL }),
    capture: true,
  });
  const parsed = r.code === 0 ? parseDryRun(r.out) : null;
  if (!parsed)
    throw new Stop(
      `supabase/apply.sh --dry-run failed: ${r.out.trim().split("\n").slice(-3).join(" ")}`,
    );
  return parsed;
}

async function stepMigrations(c: Ctx): Promise<void> {
  const { deps } = c;
  const { pending } = await dryRun(c);
  if (!pending.length) {
    deps.out("  Every migration is already applied.");
    return;
  }
  deps.out(
    `  ${pending.length} migration(s) to apply (${pending[0]}${pending.length > 1 ? ` ... ${pending[pending.length - 1]}` : ""}).`,
  );
  if (!c.o.yes && !(await confirm(deps, "  Apply them now?", true)))
    throw new Stop("Not applied. Run this again when you're ready.");
  const r = await deps.run("bash", [join(deps.repoRoot, "supabase", "apply.sh")], {
    env: childEnv(deps.env, c.fileNames, { SUPABASE_DB_URL: c.values.SUPABASE_DB_URL }),
  });
  if (r.code !== 0)
    throw new Stop(
      "Applying the migrations failed (see above). Fix it and run this again: it resumes where it stopped.",
    );
  deps.out(`  Applied ${pending.length} migration(s).`);
}

// --- step 5 ---------------------------------------------------------------

async function count(c: Ctx, sql: string): Promise<number | null> {
  const q = await psqlQuery(c, sql);
  return q.ok ? Number(q.rows[0] ?? 0) : null;
}

const SONGS_SQL = "select count(*) from public.catalogue_videos where source <> 'library'";
const LISTS_SQL = "select count(*) from public.song_lists";

function worker(c: Ctx, args: string[]) {
  return c.deps.run("pnpm", ["--silent", "worker", ...args], {
    env: childEnv(c.deps.env, c.fileNames, { ENCORE_ENV_FILE: c.o.envFile }),
  });
}

async function stepSongs(c: Ctx): Promise<void> {
  const { deps } = c;
  if (c.o.skipSongs) {
    deps.out("  Skipped (--skip-songs).");
    return;
  }
  const file = join(deps.repoRoot, CATALOGUE_FILE);
  const head = existsSync(file) ? await readCatalogueHeader(file) : null;
  const have = await count(c, SONGS_SQL);
  if (!head) deps.out(`  No bundled catalogue at ${CATALOGUE_FILE}; skipping the import.`);
  else if (have !== null && have >= head.videos * 0.9)
    deps.out(
      `  The catalogue already has ${have} songs; not importing again (to top it up: pnpm worker --import-catalogue ${CATALOGUE_FILE}).`,
    );
  else {
    deps.out(
      `  Importing ${head.videos} songs from ${CATALOGUE_FILE} (a minute or two; no YouTube key needed) ...`,
    );
    const r = await worker(c, ["--import-catalogue", file]);
    if (r.code !== 0)
      throw new Stop(
        "The catalogue import failed (see above). Run this again to retry; it never adds a song twice.",
      );
    deps.out(`  Songs: ${(await count(c, SONGS_SQL)) ?? "?"} in the catalogue.`);
  }
  const lists = await count(c, LISTS_SQL);
  if (lists)
    deps.out(
      `  Song lists: ${lists} already there; not seeding (pnpm worker --seed-theme-lists --apply re-seeds).`,
    );
  else {
    deps.out("  Making the theme song lists (Christmas, New Year, ...) from the catalogue ...");
    const r = await worker(c, ["--seed-theme-lists", "--apply"]);
    if (r.code !== 0)
      throw new Stop("Seeding the theme lists failed (see above). Run this again to retry.");
    deps.out(`  Song lists: ${(await count(c, LISTS_SQL)) ?? "?"}.`);
  }
}

// --- step 6 ---------------------------------------------------------------

function adminTarget(c: Ctx): { args: string[]; file: string } {
  const set = c.values.ENCORE_ADMIN_CREDENTIALS_FILE;
  if (set && isAbsolute(set)) return { args: ["--file", set], file: set };
  const file = join(c.deps.homedir, ".config", "encore", "admin-credentials.json");
  return { args: ["--prod"], file };
}

const ALLOW_DEFAULT_HOWTO =
  "To let the default admin / admin in until you choose one (from this network only), put ENCORE_ADMIN_ALLOW_DEFAULT=1 in .env.production.local.";

async function stepAdmin(c: Ctx): Promise<void> {
  const { deps } = c;
  const t = adminTarget(c);
  if (existsSync(t.file)) {
    deps.out(`  Already set (${t.file}). To change it: pnpm admin:password ${t.args.join(" ")}`);
    return;
  }
  const scripted = deps.env.ENCORE_SETUP_ADMIN_PASSWORD;
  let user = deps.env.ENCORE_SETUP_ADMIN_USER?.trim() || "admin";
  let input: string | undefined;
  if (c.o.yes || !deps.interactive) {
    if (!scripted) {
      deps.out(
        `  Skipped: no ENCORE_SETUP_ADMIN_PASSWORD. The admin area (/admin) stays off until you run: pnpm admin:password ${t.args.join(" ")}`,
      );
      deps.out(`  ${ALLOW_DEFAULT_HOWTO}`);
      return;
    }
    input = `${scripted}\n`;
  } else {
    deps.out(
      "  The admin area (/admin) manages songs, lists and rooms. It needs a username and password.",
    );
    if (!(await confirm(deps, "  Choose them now?", true))) {
      deps.out(
        `  Skipped. /admin stays off until you run: pnpm admin:password ${t.args.join(" ")}`,
      );
      deps.out(`  ${ALLOW_DEFAULT_HOWTO}`);
      return;
    }
    user = (await deps.ask("    Username [admin]: ")).trim() || "admin";
  }
  const r = await deps.run("pnpm", ["--silent", "admin:password", ...t.args, "--user", user], {
    env: childEnv(deps.env, c.fileNames),
    input,
  });
  if (r.code !== 0)
    throw new Stop(
      "Setting the admin sign-in failed (see above). Run this again, or later: pnpm admin:password --prod",
    );
}

// --- step 7 ---------------------------------------------------------------

function runInstructions(): string[] {
  // Both read the port from .env.local (ENCORE_PORT, ENCORE_PROD_PORT; set above).
  return [
    "  Two ways to run it:",
    "    Simple (two terminals, stops when you close them):",
    "      pnpm build && pnpm start       the app",
    "      pnpm worker                    the background worker (song checks, tidying up)",
    "    Long-running (survives logout and restarts; needs PM2: npm install -g pm2):",
    "      pnpm deploy:local                                         build and start the app",
    "      pm2 start ecosystem.config.cjs --only encore-worker && pm2 save",
    "      pm2 startup                                               start them at boot (once)",
    "  After changing .env.local, build again (the address is built into the app).",
  ];
}

async function stepBuild(c: Ctx): Promise<void> {
  const { deps, o } = c;
  for (const l of runInstructions()) deps.out(l);
  const repoEnv = resolve(deps.repoRoot, ".env.local");
  let build = o.build ?? false;
  if (o.build === null && deps.interactive && !o.yes)
    build = await confirm(deps, "  Build it now (a few minutes)?", true);
  if (build && resolve(o.envFile) !== repoEnv) {
    deps.out(`  Not building: the build reads .env.local, and these values are in ${c.envShown}.`);
    build = false;
  }
  if (build) {
    deps.out("  Running pnpm build ...");
    const r = await deps.run("pnpm", ["build"], { env: childEnv(deps.env, c.fileNames) });
    if (r.code !== 0) throw new Stop("The build failed (see above).");
    deps.out("  Built. Start it with: pnpm start   (and pnpm worker in a second terminal)");
  }
  const url = c.values.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");
  deps.out("");
  deps.out(`Done. On the TV, open ${url}/tv, then scan the QR code with a phone.`);
}

// --- the two entry points ---------------------------------------------------

function newCtx(deps: SetupDeps, o: SetupOptions): Ctx {
  return { deps, o, values: {}, fileNames: [], envShown: displayPath(deps.repoRoot, o.envFile) };
}

export async function runSetup(o: SetupOptions, deps: SetupDeps): Promise<number> {
  const c = newCtx(deps, o);
  if (!deps.interactive && !o.yes) {
    deps.out(
      "Not a terminal: run it in a terminal, or with --yes and the values in the environment (--help).",
    );
    return 2;
  }
  try {
    deps.out("Encore setup. Every step that is already done is skipped; run it again any time.");
    header(deps, 1, "Tools");
    const tools = await stepTools(c, false);
    if (majorOf(deps.nodeVersion) < 24)
      throw new Stop("Install Node 24 or newer, then run this again.");
    header(deps, 2, `Settings (${c.envShown})`);
    await stepEnvFile(c);
    if (!tools.psql)
      throw new Stop("Install the missing tools above (psql, python3), then run this again.");
    header(deps, 3, "Supabase project");
    await stepSupabase(c, false);
    header(deps, 4, "Database migrations");
    await stepMigrations(c);
    header(deps, 5, "Songs");
    await stepSongs(c);
    header(deps, 6, "Admin sign-in");
    await stepAdmin(c);
    header(deps, 7, "Build and start");
    await stepBuild(c);
    return 0;
  } catch (e) {
    if (e instanceof Stop) {
      deps.out("");
      deps.out(`Stopped: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

/** `--check`: what is configured or missing; writes nothing, asks nothing. */
export async function runCheck(o: SetupOptions, deps: SetupDeps): Promise<number> {
  const c = newCtx(deps, o);
  let problems = 0;
  const say = (ok: boolean, line: string) => {
    if (!ok) problems++;
    deps.out(`  ${ok ? "OK     " : "MISSING"} ${line}`);
  };
  deps.out("Encore setup check (changes nothing).");
  header(deps, 1, "Tools");
  const tools = await stepTools(c, true);
  problems += tools.problems;

  header(deps, 2, `Settings (${c.envShown})`);
  if (!existsSync(o.envFile)) {
    say(false, `${c.envShown} doesn't exist. Run pnpm encore:setup.`);
    deps.out("");
    deps.out(`${problems} thing(s) to fix.`);
    return 1;
  }
  const text = readFileSync(o.envFile, "utf8");
  c.values = readEnvValues(text);
  c.fileNames = Object.keys(parseEnv(text));
  const mode = statSync(o.envFile).mode & 0o777;
  say(
    !(mode & 0o077),
    `${c.envShown} readable by you only${mode & 0o077 ? ` (it is mode ${mode.toString(8)}: chmod 600 ${c.envShown})` : ""}`,
  );
  for (const name of REQUIRED) say(Boolean(c.values[name]), name);
  const urlPort = c.values.NEXT_PUBLIC_APP_URL ? checkUrl(c.values.NEXT_PUBLIC_APP_URL)?.port : "";
  if (urlPort) {
    const prod = c.values.ENCORE_PROD_PORT || "4003";
    const start = c.values.ENCORE_PORT || String(DEFAULT_PORT);
    say(
      prod === urlPort && start === urlPort,
      prod === urlPort && start === urlPort
        ? `the app serves NEXT_PUBLIC_APP_URL's port (${urlPort})`
        : `NEXT_PUBLIC_APP_URL says port ${urlPort}, but the app would listen on ${prod} under PM2 (ENCORE_PROD_PORT) and ${start} with pnpm start (ENCORE_PORT): make them the same`,
    );
  }
  deps.out(`  ${c.values.YOUTUBE_API_KEY ? "OK     " : "-      "} YOUTUBE_API_KEY (optional)`);
  const settingsOk = REQUIRED.every((n) => c.values[n]);

  if (settingsOk && tools.psql) {
    header(deps, 3, "Supabase project");
    problems += await stepSupabase(c, true);
    header(deps, 4, "Database migrations");
    let songsSkipped: string | null = null;
    try {
      const { pending } = await dryRun(c);
      say(
        pending.length === 0,
        pending.length
          ? `${pending.length} migration(s) not applied yet`
          : "every migration applied",
      );
      if (pending.length) songsSkipped = "the migrations above aren't applied yet";
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      say(false, e.message);
      songsSkipped = "the database can't be reached (step 4)";
    }
    header(deps, 5, "Songs");
    if (songsSkipped) deps.out(`  -       not checked: ${songsSkipped}`);
    else {
      const songs = await count(c, SONGS_SQL);
      say(Boolean(songs), `${songs ?? "?"} songs in the catalogue`);
      const lists = await count(c, LISTS_SQL);
      say(Boolean(lists), `${lists ?? "?"} song lists`);
    }
  } else
    deps.out(
      `  (Not checking steps 3 to 5, the Supabase project, the migrations and the songs, until ${settingsOk ? "the tools" : "the settings"} above are in place.)`,
    );

  header(deps, 6, "Admin sign-in");
  const t = adminTarget(c);
  say(
    existsSync(t.file),
    existsSync(t.file)
      ? `admin sign-in set (${t.file})`
      : `no admin sign-in yet: pnpm admin:password ${t.args.join(" ")}`,
  );

  header(deps, 7, "Build");
  const buildId = join(deps.repoRoot, ".next", "BUILD_ID");
  if (resolve(o.envFile) !== resolve(deps.repoRoot, ".env.local"))
    deps.out(
      `  -       not checked: the build reads .env.local, and these settings are in ${c.envShown}`,
    );
  else if (!existsSync(buildId)) say(false, "not built yet: pnpm build");
  else if (statSync(buildId).mtimeMs < statSync(o.envFile).mtimeMs)
    say(false, `built before ${c.envShown} last changed: pnpm build again`);
  else say(true, "built (pnpm start serves it)");

  deps.out("");
  deps.out(problems ? `${problems} thing(s) to fix.` : "Everything is in place.");
  return problems ? 1 : 0;
}
