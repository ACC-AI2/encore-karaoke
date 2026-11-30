/**
 * Encore lighting bridge (docs/ARCHITECTURE.md "Lighting"). Runs on the computer that
 * serves Encore, under PM2 as `encore-bridge`; plain Node 24, no build step
 * (worker/register.mjs).
 * The logic is in src/lib/lighting/; this is the thin process and CLI around it.
 *
 *   pnpm bridge                              follow the household's party, drive the lights
 *   pnpm bridge --dry-run                    same, but log the Home Assistant calls instead
 *   pnpm bridge --list-entities              list HA's light.* and scene.* (to fill in roles)
 *   pnpm bridge --test-cue <cue> [--theme christmas] [--dry-run]
 *               [--score 4.5] [--colour '#FF7AA2'] [--hold 5] [--no-restore]
 *                                            play one cue on the real lights, hold it, put
 *                                            the lights back. Cues: room_open, singer_up,
 *                                            song_playing, song_ends, idle, countdown (the
 *                                            last 10 s and midnight), midnight, house_lights,
 *                                            restore
 *   pnpm bridge --check                      load every module and exit (no network)
 *
 * Reads .env.local (names in .env.example; see src/lib/lighting/env.ts) and the roles
 * file bridge/lights.json (template: bridge/lights.example.json). Never writes to the
 * database. With no HA token, no roles file or no Supabase secret it logs why once and
 * sleeps (no exit, so PM2 doesn't restart it in a loop) until restarted.
 *
 * SIGTERM/SIGINT mid-party: the lights are put back first (up to 8 s), then exit.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Cue } from "../src/lib/lighting/cues";
import type { BridgeEnv } from "../src/lib/lighting/env";
import type { HaClient } from "../src/lib/lighting/ha";
import type { Roles } from "../src/lib/lighting/roles";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// ENCORE_ENV_FILE points at another file (tests and the dry-run demo use their own).
const ENV_FILE =
  process.env.ENCORE_ENV_FILE ?? fileURLToPath(new URL("../.env.local", import.meta.url));

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

const CUES = [
  "room_open",
  "singer_up",
  "song_playing",
  "song_ends",
  "idle",
  "countdown",
  "midnight",
  "house_lights",
  "restore",
] as const;
type CueName = (typeof CUES)[number];

interface Args {
  check: boolean;
  dryRun: boolean;
  listEntities: boolean;
  testCue: CueName | null;
  theme: string | null;
  score: number | null;
  colour: string | null;
  holdSec: number;
  restore: boolean;
}

const USAGE = `usage: pnpm bridge [--dry-run] | --list-entities | --check | --test-cue <${CUES.join("|")}> [--theme <id>] [--dry-run] [--score 1-5] [--colour <css colour>] [--hold <seconds>] [--no-restore]\n(the flags are explained at the top of bridge/main.ts)`;

/** A wrong argument: the problem and the usage on stderr, exit 64. */
function usage(msg: string): never {
  console.error(`${msg}\n${USAGE}`);
  process.exit(64);
}

function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const a: Args = {
    check: false,
    dryRun: false,
    listEntities: false,
    testCue: null,
    theme: null,
    score: null,
    colour: null,
    holdSec: 5,
    restore: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "--check") a.check = true;
    else if (arg === "--dry-run") a.dryRun = true;
    else if (arg === "--list-entities") a.listEntities = true;
    else if (arg === "--no-restore") a.restore = false;
    else if (arg === "--test-cue") {
      const c = argv[++i];
      if (!CUES.includes(c as CueName)) usage(`--test-cue needs one of: ${CUES.join(", ")}`);
      a.testCue = c as CueName;
    } else if (arg === "--theme") a.theme = argv[++i] ?? usage("--theme needs a theme id");
    else if (arg === "--colour" || arg === "--color")
      a.colour = argv[++i] ?? usage("--colour needs a colour");
    else if (arg === "--score") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 1 || n > 5) usage("--score must be 1-5");
      a.score = n;
    } else if (arg === "--hold") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0 || n > 600) usage("--hold must be 0-600 seconds");
      a.holdSec = n;
    } else usage(`unknown argument: ${arg}`);
  }
  if ([a.listEntities, a.testCue !== null, a.check].filter(Boolean).length > 1)
    usage("pick one of --list-entities, --test-cue and --check");
  if ((a.theme || a.score !== null || a.colour) && !a.testCue)
    usage("--theme, --score and --colour go with --test-cue");
  return a;
}

async function loadRoles(path: string): Promise<Roles | Error | null> {
  const { parseRolesText } = await import("../src/lib/lighting/roles");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return new Error(`cannot read the roles file: ${(e as Error).message}`);
  }
  try {
    return parseRolesText(text);
  } catch (e) {
    return e as Error;
  }
}

function idle(reason: string, signal: AbortSignal): Promise<void> {
  log(`idle: ${reason}`);
  const timer = setInterval(() => log(`still idle: ${reason}`), 6 * 3600_000);
  return new Promise<void>((resolve) =>
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        log("stopped");
        resolve();
      },
      { once: true },
    ),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  try {
    process.loadEnvFile(ENV_FILE);
  } catch {
    /* no .env.local: defaults and the process environment */
  }

  const { parseBridgeEnv } = await import("../src/lib/lighting/env");
  let env: BridgeEnv;
  try {
    env = parseBridgeEnv(process.env, ROOT);
  } catch (e) {
    const reason = `not configured: ${(e as Error).message}`;
    // The CLI modes report with an exit code; the daemon idles, so PM2 doesn't restart-loop.
    if (args.check || args.listEntities || args.testCue) {
      log(reason);
      process.exit(78);
    }
    return idle(reason, signalOnStop());
  }
  // New Year's midnight is the household's, not the server's (the box runs on UTC).
  process.env.TZ = env.tz;
  const dryRun = args.dryRun || env.dryRun;

  const stop = { signal: signalOnStop() };

  if (args.check) {
    await Promise.all([
      import("../src/lib/lighting/bridge"),
      import("../src/lib/lighting/room-source"),
      import("../src/lib/supabase/admin"),
      import("../src/themes"),
    ]);
    log(
      `check ok: all bridge modules load; HA ${env.haUrl}, token ${env.haToken ? "set" : "not set"}`,
    );
    return;
  }

  const { createHaClient } = await import("../src/lib/lighting/ha");
  const client: HaClient | null = env.haToken
    ? createHaClient({ baseUrl: env.haUrl, token: env.haToken, timeoutMs: env.haTimeoutMs })
    : null;

  if (args.listEntities) {
    if (!client) {
      log("ENCORE_HA_TOKEN is not set: --list-entities needs it");
      process.exit(78);
    }
    const listed = await loadRoles(env.lightsFile);
    if (listed instanceof Error) log(`${listed.message}: its deny list isn't applied below`);
    return listEntities(client, listed && !(listed instanceof Error) ? listed.denied : new Set());
  }

  const roles = await loadRoles(env.lightsFile);

  if (args.testCue) {
    if (!(roles && !(roles instanceof Error))) {
      log(
        roles
          ? roles.message
          : `no roles file at ${env.lightsFile} (copy bridge/lights.example.json)`,
      );
      process.exit(78);
    }
    if (!client && !dryRun) {
      log("ENCORE_HA_TOKEN is not set: --test-cue needs it, or add --dry-run");
      process.exit(78);
    }
    return testCue(args, env, roles, client, dryRun, stop.signal);
  }

  const { publicEnv } = await import("../src/lib/env");
  const { serverEnv } = await import("../src/lib/env.server");
  const supabaseConfigured = Boolean(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL && serverEnv.SUPABASE_SECRET_KEY,
  );
  const { decideStartup } = await import("../src/lib/lighting/startup");
  const start = decideStartup({
    haToken: env.haToken,
    dryRun,
    supabaseConfigured,
    lightsFile: env.lightsFile,
    roles,
  });
  if (!start.run) return idle(start.reason, stop.signal);
  const active = roles as Roles;

  log(
    `encore-bridge: HA ${env.haUrl}${dryRun ? " (DRY RUN: calls are logged, not made)" : ""}; ${active.active.length} light(s) with a role; no-flash ${env.noFlash ? "on" : "off"}; rooms ${env.rooms}; interstitial ${env.interstitialMs / 1000} s; time zone ${env.tz} (local ${new Date().toString().slice(16, 24)})`,
  );

  const { createClient } = await import("@supabase/supabase-js");
  const { createSupabaseRoomSource } = await import("../src/lib/lighting/room-source");
  const { LightingEngine, dryRunSink } = await import("../src/lib/lighting/engine");
  const { Bridge } = await import("../src/lib/lighting/bridge");
  // As src/lib/supabase/admin.ts, plus a deadline on every request: supabase-js has none,
  // and a hung read must not leave the bridge waiting forever.
  const timeoutFetch: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
    });
  const db = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "x-client-info": "encore-bridge" }, fetch: timeoutFetch },
  });
  const engine = new LightingEngine({
    roles: active,
    noFlash: env.noFlash,
    sink: dryRun || !client ? dryRunSink(log) : client,
    log,
  });
  const bridge = new Bridge({
    source: createSupabaseRoomSource(db, log),
    engine,
    roles: active,
    reader: client,
    noFlash: env.noFlash,
    roomsMode: env.rooms,
    interstitialMs: env.interstitialMs,
    stateFile: env.stateFile,
    log,
  });
  await bridge.run(stop.signal);
  await db.removeAllChannels().catch(() => {});
}

async function listEntities(client: HaClient, deny: ReadonlySet<string>): Promise<void> {
  const { DENIED_WHY, isDenied: deniedIn } = await import("../src/lib/lighting/entities");
  const isDenied = (id: string) => deniedIn(id, deny);
  const states = await client.listStates();
  const pick = (domain: string) =>
    states
      .filter((s) => s.entity_id.startsWith(`${domain}.`))
      .sort((a, b) => a.entity_id.localeCompare(b.entity_id));
  const membersOf = (a: Record<string, unknown>) =>
    Array.isArray(a.entity_id)
      ? a.entity_id.filter((m): m is string => typeof m === "string")
      : null;
  console.log("Lights (entity id, name, state, colour modes, effects):");
  for (const s of pick("light")) {
    const a = s.attributes;
    const modes = Array.isArray(a.supported_color_modes) ? a.supported_color_modes.join("/") : "-";
    const effects = Array.isArray(a.effect_list) ? `${a.effect_list.length} effects` : "no effects";
    console.log(
      `  ${s.entity_id.padEnd(36)} ${String(a.friendly_name ?? "").padEnd(28)} ${s.state.padEnd(11)} ${modes}; ${effects}${isDenied(s.entity_id) ? `   ${DENIED_WHY}: never commanded` : ""}`,
    );
    const members = membersOf(a);
    if (members?.length)
      console.log(
        `      group of ${members.length}: ${members.join(", ")}${members.some(isDenied) ? "   includes a denied light: can't be used" : " (list each as role member to use the group)"}`,
      );
  }
  console.log("\nScenes:");
  for (const s of pick("scene")) {
    const members = membersOf(s.attributes);
    const note = !members?.length
      ? "   lists no lights: can't be used (what it switches can't be checked)"
      : members.some(isDenied)
        ? "   includes a denied light: can't be used"
        : `   switches ${members.join(", ")}`;
    console.log(`  ${s.entity_id.padEnd(36)} ${String(s.attributes.friendly_name ?? "")}${note}`);
  }
}

async function testCue(
  args: Args,
  env: BridgeEnv,
  roles: Roles,
  client: HaClient | null,
  dryRun: boolean,
  signal: AbortSignal,
): Promise<void> {
  const { THEMES, getTheme } = await import("../src/themes");
  const { LightingEngine, dryRunSink } = await import("../src/lib/lighting/engine");
  const { planCue, planRestore } = await import("../src/lib/lighting/plan");
  const { emptySaved, toSavedState } = await import("../src/lib/lighting/snapshot");
  const { describeChange, readMembership, unverifiedMembership } =
    await import("../src/lib/lighting/membership");
  const themeId = args.theme ?? "classic";
  if (!THEMES.some((t) => t.id === themeId))
    usage(`unknown theme ${themeId}; one of ${THEMES.map((t) => t.id).join(", ")}`);
  const theme = getTheme(themeId);

  // What scenes and groups switch, and the "before": read-only, even in a dry run.
  const membership = client ? await readMembership(client, roles) : unverifiedMembership(roles);
  for (const line of describeChange(null, membership)) log(line);
  const saved = emptySaved(null, Date.now());
  const leftAlone = new Map<string, string>();
  if (client)
    for (const e of roles.active) {
      const s = await client.getState(e.entity);
      const st = s && toSavedState(s);
      if (st) saved.states[e.entity] = st;
      else {
        leftAlone.set(e.entity, "not in Home Assistant or unavailable");
        log(`leaving ${e.entity} alone: not in Home Assistant or unavailable`);
      }
    }

  const engine = new LightingEngine({
    roles,
    noFlash: env.noFlash,
    sink: dryRun || !client ? dryRunSink(log) : loggingSink(client),
    log,
  });
  engine.gate.setMembership(membership, leftAlone);
  const ctx = {
    theme,
    roles,
    noFlash: env.noFlash,
    saved: client ? saved : null,
    usable: (t: string) => engine.gate.usable(t),
  };
  const runUntilQuiet = async (maxMs: number) => {
    const until = Date.now() + maxMs;
    while (Date.now() < until && !signal.aborted) {
      engine.tick(Date.now());
      if (engine.quiet) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await engine.idle();
  };

  log(
    `test cue ${args.testCue} with theme ${theme.id}; no-flash ${env.noFlash ? "on" : "off"}${dryRun ? "; DRY RUN" : ""}`,
  );
  const cues: { cue: Cue; at: number }[] = [];
  const colour = args.colour ?? theme.colours[1];
  switch (args.testCue) {
    case "restore":
      break;
    case "countdown":
      for (let s = 10; s >= 1; s--)
        cues.push({
          cue: { kind: "countdown", secondsLeft: s, first: s === 10 },
          at: (10 - s) * 1000,
        });
      cues.push({ cue: { kind: "midnight" }, at: 10_000 });
      break;
    case "singer_up":
      cues.push({
        cue: { kind: "singer_up", itemId: "test", singerName: "Test", singerColour: colour },
        at: 0,
      });
      break;
    case "song_playing":
      cues.push({ cue: { kind: "song_playing", itemId: "test" }, at: 0 });
      break;
    case "song_ends":
      cues.push({
        cue: { kind: "song_ends", itemId: "test", score: args.score ?? 4.5, ratingCount: 5 },
        at: 0,
      });
      break;
    case "house_lights":
      cues.push({ cue: { kind: "house_lights", restore: false }, at: 0 });
      break;
    default:
      cues.push({ cue: { kind: args.testCue! } as Cue, at: 0 });
  }
  const t0 = Date.now();
  for (const c of cues) {
    while (Date.now() < t0 + c.at && !signal.aborted) {
      engine.tick(Date.now());
      await new Promise((r) => setTimeout(r, 50));
    }
    if (signal.aborted) break;
    engine.play(planCue(c.cue, ctx), Date.now());
  }
  await runUntilQuiet(30_000);

  const restore = args.restore || args.testCue === "restore";
  if (restore && args.testCue !== "restore" && args.holdSec > 0 && !signal.aborted) {
    log(`holding for ${args.holdSec} s, then putting the lights back (Ctrl-C to do it now)`);
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, args.holdSec * 1000);
      signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
    });
  }
  if (restore) {
    const frames = planRestore(ctx);
    if (!frames.length) log("nothing to restore (no 'before' snapshot without a token)");
    engine.play(frames, Date.now());
    // A cloud-only backlight may need up to a minute of its budget back.
    const until = Date.now() + 75_000;
    while (Date.now() < until) {
      engine.tick(Date.now());
      if (engine.quiet) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await engine.idle();
    log(engine.quiet ? "lights put back" : "gave up waiting to put every light back (rate limit)");
  }
  const c = engine.gate.counters;
  log(
    `done: ${engine.sent.length} call(s)${dryRun ? " logged" : " sent"}; held back ${c.queued}, replaced ${c.replaced}, dropped ${JSON.stringify(c.dropped)}`,
  );
}

/** The test cue says what it sends, so whoever runs it can match it to what the lights do. */
function loggingSink(client: HaClient): HaClient {
  return {
    ...client,
    async call(cmd) {
      log(
        `POST /api/services/${cmd.domain}/${cmd.service} ${JSON.stringify({ entity_id: cmd.target, ...cmd.data })}`,
      );
      await client.call(cmd);
    },
  };
}

/** SIGTERM/SIGINT abort this (one controller for the whole process). */
let stopController: AbortController | null = null;
function signalOnStop(): AbortSignal {
  if (!stopController) {
    const c = new AbortController();
    stopController = c;
    for (const sig of ["SIGTERM", "SIGINT"] as const)
      process.once(sig, () => {
        log(`${sig}: stopping`);
        c.abort();
      });
  }
  return stopController.signal;
}

const cliMode = process.argv.slice(2).some((a) => a !== "--dry-run" && a !== "--");

main().catch(async (e) => {
  const msg = `fatal: ${e instanceof Error ? e.message : String(e)}`;
  if (cliMode) {
    log(msg);
    process.exit(1);
  }
  // The daemon: one line, then sleep. An exit would have PM2 restart it into the same
  // failure again and again.
  await idle(`${msg}; fix it and restart encore-bridge`, signalOnStop());
});
