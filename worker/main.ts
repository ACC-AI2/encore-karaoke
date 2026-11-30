/**
 * Encore catalogue worker (docs/ARCHITECTURE.md decision 6a). Runs on the computer
 * that serves Encore (under PM2 as `encore-worker` with ecosystem.config.cjs); plain
 * Node 24, no build step (see worker/register.mjs). The nightly refresh (04:00) and
 * the re-check night window follow ENCORE_TZ (default the server's time zone).
 *
 *   pnpm worker                          loop: runOnce() every minute (sooner while a sync has more pages)
 *   pnpm worker --once                   one pass, then exit (for the first real sync)
 *   pnpm worker --add-channel <url|@handle|UC…> [--no-star] [--language en|th|id|other]
 *                                        resolve a channel (1 unit), star it, queue its sync
 *   pnpm worker --status                 sync state and today's units; no API calls
 *   pnpm worker --reparse [--dry-run]    re-run the title parser over the stored catalogue,
 *                                        in place; no YouTube calls, locked rows untouched
 *   pnpm worker --scan-library [--dry-run]
 *                                        scan the MP3+CDG library folder once (src/lib/library/);
 *                                        --dry-run writes nothing (no rows, no zip cache), and
 *                                        with no database configured runs against an empty one
 *   pnpm worker --seed-theme-lists [--apply]
 *                                        theme song lists from the real catalogue; prints
 *                                        the picks, writes only with --apply
 *   pnpm worker --prune-library-cache [--dry-run]
 *                                        delete zip extractions no library_files row uses
 *                                        (never automatic; needs the database)
 *   pnpm worker --export-catalogue <file>
 *                                        write the YouTube catalogue (channels and playable,
 *                                        not hidden videos; nothing of this household's) to a
 *                                        portable gzip NDJSON file; reads only
 *   pnpm worker --import-catalogue <file> [--dry-run]
 *                                        load such a file: adds what's missing, never deletes,
 *                                        never touches a locked, hidden or hand-added song;
 *                                        idempotent; needs no YouTube key
 *                                        (src/lib/youtube/catalogue-transfer.ts: format, rules)
 *   pnpm worker --check                  load every module under plain Node and exit (no network)
 *   --interval <seconds>                 loop interval (default 60)
 *
 * Loop and --once hold a cross-process lock for each pass, so the PM2 worker and a manual
 * run never spend units at the same time (the second one logs "skipped" and waits).
 * The loop also ends rooms idle past 12 hours, hourly (admin_sweep_idle_rooms), and,
 * nightly once the sync is idle, re-checks the oldest-checked thirtieth of the YouTube
 * catalogue with videos.list (src/lib/youtube/rolling-recheck.ts, about 20 units).
 * The loop also runs library scans, beside the channel sync and under their own lock (the
 * library_scans row): a stat-only scan every 15 minutes, a requested one ("scan now") on
 * the next tick, and a scan interrupted by a restart resumes where it stopped. Library
 * scans need only the Supabase secret. With no YouTube key (it is optional) the loop runs the
 * library scans and the idle sweep, and says once that channel sync, failure re-checks and
 * the rolling re-check are off. Library settings: src/lib/library/roots.ts.
 * The unit budget is ENCORE_UNITS_BUDGET (src/lib/youtube/budget.ts, default 9,000).
 *
 * Reads .env.local. With no Supabase secret it logs why and idles (no exit, so PM2 doesn't
 * crash-loop) until restarted with keys in place. --once and --add-channel need the
 * YouTube key and exit 78 without it.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { isSongLanguage, SONG_LANGUAGES } from "../src/lib/room/languages";
import type { Language } from "../src/lib/room/types";
import type { SyncAction } from "../src/lib/youtube/sync";

// ENCORE_ENV_FILE points at another file (tests use an empty one).
const ENV_FILE =
  process.env.ENCORE_ENV_FILE ?? fileURLToPath(new URL("../.env.local", import.meta.url));

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

interface Args {
  check: boolean;
  reparse: boolean;
  scanLibrary: boolean;
  pruneCache: boolean;
  seedThemeLists: boolean;
  exportCatalogue: string | null;
  importCatalogue: string | null;
  apply: boolean;
  dryRun: boolean;
  once: boolean;
  status: boolean;
  addChannel: string | null;
  star: boolean;
  language: Language | null;
  intervalSec: number;
}

function parseArgs(argv: string[]): Args {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const a: Args = {
    check: false,
    reparse: false,
    scanLibrary: false,
    pruneCache: false,
    seedThemeLists: false,
    exportCatalogue: null,
    importCatalogue: null,
    apply: false,
    dryRun: false,
    once: false,
    status: false,
    addChannel: null,
    star: true,
    language: null,
    intervalSec: 60,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    else if (arg === "--once") a.once = true;
    else if (arg === "--check") a.check = true;
    else if (arg === "--reparse") a.reparse = true;
    else if (arg === "--scan-library") a.scanLibrary = true;
    else if (arg === "--prune-library-cache") a.pruneCache = true;
    else if (arg === "--seed-theme-lists") a.seedThemeLists = true;
    else if (arg === "--apply") a.apply = true;
    else if (arg === "--dry-run") a.dryRun = true;
    else if (arg === "--status") a.status = true;
    else if (arg === "--no-star") a.star = false;
    else if (arg === "--add-channel") a.addChannel = argv[++i] ?? "";
    else if (arg === "--export-catalogue") a.exportCatalogue = argv[++i] ?? "";
    else if (arg === "--import-catalogue") a.importCatalogue = argv[++i] ?? "";
    else if (arg === "--language") {
      const l = argv[++i];
      if (!isSongLanguage(l)) usage(`--language must be ${SONG_LANGUAGES.join(", ")}`);
      a.language = l;
    } else if (arg === "--interval") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 5) usage("--interval must be a number of seconds >= 5");
      a.intervalSec = n;
    } else usage(`unknown argument: ${arg}`);
  }
  if (a.addChannel === "") usage("--add-channel needs a channel URL, @handle or UC… id");
  if (a.exportCatalogue === "") usage("--export-catalogue needs a file to write");
  if (a.importCatalogue === "") usage("--import-catalogue needs a file to read");
  if (a.exportCatalogue !== null && a.importCatalogue !== null)
    usage("--export-catalogue and --import-catalogue: one at a time");
  if (
    a.dryRun &&
    !a.reparse &&
    !a.scanLibrary &&
    !a.pruneCache &&
    !a.seedThemeLists &&
    a.importCatalogue === null
  )
    usage(
      "--dry-run goes with --reparse, --scan-library, --prune-library-cache, --seed-theme-lists or --import-catalogue",
    );
  if (a.apply && !a.seedThemeLists) usage("--apply goes with --seed-theme-lists");
  if (a.apply && a.dryRun) usage("--apply and --dry-run: pick one");
  return a;
}

const USAGE =
  "usage: pnpm worker [--once | --status | --check | --reparse [--dry-run] | --scan-library [--dry-run] | --prune-library-cache [--dry-run] | --seed-theme-lists [--apply] | --export-catalogue <file> | --import-catalogue <file> [--dry-run] | --add-channel <url> [--no-star] [--language en|th|id|other]] [--interval <s>]\n(the flags are explained at the top of worker/main.ts)";

/** A wrong argument: the problem and the usage on stderr, exit 64. */
function usage(msg: string): never {
  console.error(`${msg}\n${USAGE}`);
  process.exit(64);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

  // Imported after .env.local is loaded: these read process.env when they load.
  const { serverEnv } = await import("../src/lib/env.server");
  const { publicEnv } = await import("../src/lib/env");
  const missing = [
    !publicEnv.NEXT_PUBLIC_SUPABASE_URL && "NEXT_PUBLIC_SUPABASE_URL",
    !serverEnv.SUPABASE_SECRET_KEY && "SUPABASE_SECRET_KEY",
    !serverEnv.YOUTUBE_API_KEY && "YOUTUBE_API_KEY (optional)",
  ].filter((x): x is string => Boolean(x));
  const supabaseOk = Boolean(publicEnv.NEXT_PUBLIC_SUPABASE_URL && serverEnv.SUPABASE_SECRET_KEY);
  const { homeTimeZone, isTimeZone } = await import("../src/lib/time-zone");
  if (process.env.ENCORE_TZ?.trim() && !isTimeZone(process.env.ENCORE_TZ.trim()))
    log(`ENCORE_TZ is not a time zone name; using the server's (${homeTimeZone()})`);
  const { libraryConfig } = await import("../src/lib/library/roots");
  const library = libraryConfig();

  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.once(sig, () => {
      log(`${sig}: finishing the current step, then exiting`);
      stop.abort();
    });

  if (args.check) {
    await Promise.all([
      import("../src/lib/supabase/admin"),
      import("../src/lib/youtube/supabase-store"),
      import("../src/lib/youtube/api"),
      import("../src/lib/youtube/sync"),
      import("../src/lib/youtube/channels"),
      import("../src/lib/youtube/parse-title"),
      import("../src/lib/youtube/reparse"),
      import("../src/lib/youtube/budget"),
      import("../src/lib/library/scan"),
      import("../src/lib/library/runner"),
      import("../src/lib/library/supabase-store"),
      import("../src/lib/youtube/rolling-recheck"),
      import("../src/lib/admin/idle-sweep"),
      import("../src/lib/admin/theme-lists"),
      import("../src/lib/youtube/catalogue-transfer"),
      import("../src/lib/youtube/catalogue-transfer-store"),
    ]);
    log(
      `check ok: all worker modules load; missing config: ${missing.length ? missing.join(", ") : "none"}`,
    );
    return;
  }

  if (args.scanLibrary) return scanLibraryOnce(args.dryRun, supabaseOk, library, stop.signal);
  if (args.pruneCache) return pruneCacheOnce(args.dryRun, supabaseOk, library);
  if (args.seedThemeLists) return seedThemeListsOnce(args.apply, supabaseOk);
  if (args.exportCatalogue !== null) return exportCatalogueOnce(args.exportCatalogue, supabaseOk);
  if (args.importCatalogue !== null)
    return importCatalogueOnce(args.importCatalogue, args.dryRun, supabaseOk);

  const oneShot = args.once || args.addChannel || args.status || args.reparse;
  const supabaseOnly = args.status || args.reparse; // no YouTube calls
  // The loop with no YouTube key (optional) still scans the library and sweeps idle rooms.
  const withoutYouTube = !oneShot && supabaseOk && !serverEnv.YOUTUBE_API_KEY;
  if (missing.length && !withoutYouTube && !(supabaseOnly && supabaseOk)) {
    const needsKey = supabaseOk && (args.once || args.addChannel);
    log(
      `not configured: ${missing.join(", ")} missing in .env.local; ${oneShot ? "exiting" : "idling until restarted with keys"}${needsKey ? " (--once and --add-channel talk to YouTube; everything else works without the key)" : ""}`,
    );
    if (oneShot) process.exit(78);
    const timer = setInterval(() => log(`still idle: ${missing.join(", ")} missing`), 6 * 3600_000);
    await new Promise<void>((resolve) =>
      stop.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    clearInterval(timer);
    return;
  }

  const { createAdminClient } = await import("../src/lib/supabase/admin");
  const { SupabaseCatalogueStore } = await import("../src/lib/youtube/supabase-store");
  const { createYouTubeClient } = await import("../src/lib/youtube/api");
  const { QuotaGuard, SyncEngine, ChannelNotFound } = await import("../src/lib/youtube/sync");
  const { starChannel } = await import("../src/lib/youtube/channels");
  const { DAILY_UNITS_BUDGET } = await import("../src/lib/youtube/budget");

  const db = createAdminClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!);
  const store = new SupabaseCatalogueStore(db);
  const guard = new QuotaGuard({ store, budgets: { units: DAILY_UNITS_BUDGET } });

  if (args.reparse) {
    const { reparseCatalogue } = await import("../src/lib/youtube/reparse");
    log(
      `re-parsing the catalogue${args.dryRun ? " (dry run: nothing is written)" : ""}; no YouTube calls`,
    );
    const r = await reparseCatalogue(store, {
      dryRun: args.dryRun,
      onBatch: (p) =>
        log(`  scanned ${p.scanned}, ${args.dryRun ? "would change" : "changed"} ${p.changed}`),
    });
    for (const s of r.samples)
      log(
        `  ${s.videoId} ${JSON.stringify(s.rawTitle)}\n      before: ${JSON.stringify([s.before.artist, s.before.song, s.before.versionTags])}\n      after:  ${JSON.stringify([s.after.artist, s.after.song, s.after.versionTags])}`,
      );
    log(
      `done: ${r.scanned} unlocked rows scanned, ${r.changed} ${args.dryRun ? "would change" : "changed"}`,
    );
    return;
  }

  if (args.status) {
    const states = await store.listSyncStates();
    for (const s of states)
      log(
        `${s.channelId} ${s.status} seen=${s.videosSeen} token=${s.nextPageToken ? "saved" : "-"} full=${s.lastFullSync ?? "-"} refresh=${s.lastRefresh ?? "-"}${s.lastError ? ` error="${s.lastError}"` : ""}`,
      );
    log(
      `units today: ${await guard.usageToday("units")}/${guard.budgets.units}; searches today: ${await guard.usageToday("search")}`,
    );
    return;
  }

  // The loop's library scans, beside the channel sync (or alone, without a YouTube key).
  const libraryLoop =
    !oneShot && supabaseOk && library.enabled
      ? runLibraryLoop(db, library, stop.signal)
      : Promise.resolve();
  // Hourly: end rooms idle past 12 hours (no YouTube involved).
  const { runIdleSweepLoop } = await import("../src/lib/admin/idle-sweep");
  const sweepLoop = oneShot
    ? Promise.resolve()
    : runIdleSweepLoop({ db, signal: stop.signal, log });
  if (!oneShot && !library.enabled)
    log(`library scans off: no ENCORE_LIBRARY_DIR and no ${library.libraryDir}`);
  if (withoutYouTube) {
    log(
      `channel sync off: no YOUTUBE_API_KEY (optional). Running ${library.enabled ? "library scans and " : ""}the idle-room sweep; channel sync, failure re-checks and the nightly re-check need the key`,
    );
    await Promise.all([libraryLoop, sweepLoop]);
    log(stop.signal.aborted ? "stopped" : "done");
    return;
  }

  const api = createYouTubeClient({
    apiKey: serverEnv.YOUTUBE_API_KEY!,
    beforeAttempt: guard.beforeAttempt,
  });

  if (args.addChannel) {
    try {
      const c = await starChannel(store, api, args.addChannel, {
        starred: args.star,
        ...(args.language ? { language: args.language } : {}),
      });
      log(
        `channel ${c.channelId} "${c.title ?? "?"}" ${c.handle ?? ""} ${c.starred ? "starred" : "not starred"}; sync ${c.sync.status}`,
      );
    } catch (e) {
      if (e instanceof ChannelNotFound) {
        log(`no YouTube channel found for ${JSON.stringify(args.addChannel)}`);
        process.exitCode = 1;
      } else throw e;
    }
    log(`units today: ${guard.lastKnown("units") ?? "?"}`);
    return;
  }

  const holder = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const engine = new SyncEngine({ store, api, guard, signal: stop.signal, lock: { holder } });
  const { rollingRecheck } = await import("../src/lib/youtube/rolling-recheck");
  let failures = 0;
  while (!stop.signal.aborted) {
    let wait = args.intervalSec * 1000;
    try {
      const r = await engine.runOnce();
      for (const a of r.actions) log(describe(a));
      if (r.actions.length) log(`units today: ${r.unitsToday ?? "?"}/${guard.budgets.units}`);
      // Nightly, once the sync has nothing waiting: re-check the oldest-checked songs.
      if (!r.moreWork && !args.once) {
        const rc = await rollingRecheck({ store, api, guard, signal: stop.signal, log });
        if (rc.calls)
          log(
            `rolling re-check: ${rc.checked} song(s) in ${rc.calls} call(s), ${rc.nowUnplayable} now off, ${rc.missingOnce} missing once${rc.reason ? ` (${rc.reason})` : ""}`,
          );
      }
      failures = 0;
      if (r.moreWork) wait = 2000;
    } catch (e) {
      // Store down, network to Supabase gone, or a bug: log one line and back off.
      failures++;
      wait = Math.min(10 * 60_000, 15_000 * 2 ** Math.min(failures - 1, 6));
      log(
        `run failed (${failures} in a row, next try in ${Math.round(wait / 1000)}s): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (args.once) break;
    await sleep(wait, stop.signal);
  }
  await Promise.all([libraryLoop, sweepLoop]);
  log(stop.signal.aborted ? "stopped" : "done");
}

type LibraryCfg = import("../src/lib/library/roots").LibraryConfig;

/** Library scans in the loop: a tick a minute (see libraryTick for what a tick does). */
async function runLibraryLoop(
  db: import("@supabase/supabase-js").SupabaseClient,
  cfg: LibraryCfg,
  signal: AbortSignal,
): Promise<void> {
  const { SupabaseLibraryStore } = await import("../src/lib/library/supabase-store");
  const { libraryTick, describeScan } = await import("../src/lib/library/runner");
  const store = new SupabaseLibraryStore(db);
  log(`library scans on: ${cfg.libraryDir} (cache ${cfg.cacheDir}, names ${cfg.order})`);
  let failures = 0;
  while (!signal.aborted) {
    let wait = 60_000;
    try {
      const r = await libraryTick({ store, ...cfg, signal, log });
      if (r.summary) log(`library ${r.status}: ${describeScan(r.summary)}`);
      else if (r.status === "failed") log("library scan failed (see above)");
      failures = 0;
    } catch (e) {
      failures++;
      wait = Math.min(10 * 60_000, 15_000 * 2 ** Math.min(failures - 1, 6));
      log(
        `library tick failed (${failures} in a row, next try in ${Math.round(wait / 1000)}s): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    await sleep(wait, signal);
  }
}

/** `--scan-library [--dry-run]`: one scan, then exit. */
async function scanLibraryOnce(
  dryRun: boolean,
  supabaseOk: boolean,
  cfg: LibraryCfg,
  signal: AbortSignal,
): Promise<void> {
  const { scanLibrary } = await import("../src/lib/library/scan");
  const { describeScan, libraryTick } = await import("../src/lib/library/runner");
  const { MemoryLibraryStore } = await import("../src/lib/library/store");
  const { artistKey } = await import("../src/lib/library/parse-file-name");
  log(
    `library ${cfg.libraryDir}; cache ${cfg.cacheDir}; names ${cfg.order}${dryRun ? " (dry run: nothing is written)" : ""}`,
  );
  let summary;
  if (!supabaseOk) {
    if (!dryRun) {
      log(
        "not configured: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed to scan for real",
      );
      process.exit(78);
    }
    log("no database configured: a dry run against an empty catalogue");
    summary = await scanLibrary({
      store: new MemoryLibraryStore(artistKey),
      ...cfg,
      dryRun: true,
      signal,
    });
  } else {
    const { createAdminClient } = await import("../src/lib/supabase/admin");
    const { SupabaseLibraryStore } = await import("../src/lib/library/supabase-store");
    const { publicEnv } = await import("../src/lib/env");
    const { serverEnv } = await import("../src/lib/env.server");
    const store = new SupabaseLibraryStore(
      createAdminClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!),
    );
    if (dryRun) summary = await scanLibrary({ store, ...cfg, dryRun: true, signal });
    else {
      await store.requestScan("cli");
      const r = await libraryTick({
        store,
        ...cfg,
        signal,
        log,
        intervalMs: Number.MAX_SAFE_INTEGER,
      });
      if (!r.scan) {
        log("a scan is already running (in encore-worker); it will finish it");
        return;
      }
      if (r.status === "interrupted")
        log("stopped; the worker will resume this scan where it left off");
      summary = r.summary;
    }
  }
  if (!summary) return;
  log(describeScan(summary));
  for (const x of summary.samples)
    log(
      `  ${x.status === "ok" ? "song" : "ERROR"} ${x.videoId} ${JSON.stringify(x.path)} -> artist ${JSON.stringify(x.artist)}, song ${JSON.stringify(x.song)}${x.versionTags.length ? ` [${x.versionTags.join(", ")}]` : ""}, ${x.durationSeconds ?? "?"} s`,
    );
  for (const p of summary.problems.slice(0, 30))
    log(`  ${p.kind} ${JSON.stringify(p.path)}${p.detail ? `: ${p.detail}` : ""}`);
  if (summary.problemCount > 30) log(`  ... and ${summary.problemCount - 30} more`);
}

function describe(a: SyncAction): string {
  switch (a.kind) {
    case "full_sync":
      return `full sync ${a.channelId}: ${a.pages} page(s), ${a.newVideos} new, ${a.unplayable} unplayable${a.done ? ", finished" : ", continuing"}`;
    case "refresh":
      return `refresh ${a.channelId}: ${a.pages} page(s), ${a.newVideos} new`;
    case "recheck":
      return `failure reports: ${a.reports}; asked YouTube about ${a.videos} video(s), ${a.skippedFresh} checked recently or hidden; ${a.nowUnplayable} now unplayable${a.capped ? "; daily re-check cap reached" : ""}`;
    case "quota_paused":
      return `quota: ${a.reason}`;
    case "channel_error":
      return `channel ${a.channelId} failed: ${a.error}`;
    case "transient_error":
      return `YouTube trouble${a.channelId ? ` on ${a.channelId}` : ""}, will retry: ${a.error}`;
    case "bad_key":
      return `YouTube refused the API key (${a.error}); waiting 30 min`;
    case "skipped":
      return `skipped: ${a.reason}`;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}

/**
 * `--seed-theme-lists [--apply]`: the Christmas, New Year and Stage song lists from the
 * best real catalogue match for each theme's featured songs (src/lib/admin/theme-lists.ts).
 * Without --apply it only prints the picks.
 */
async function seedThemeListsOnce(apply: boolean, supabaseOk: boolean): Promise<void> {
  if (!supabaseOk) {
    log("not configured: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed");
    process.exit(78);
  }
  const { serverEnv } = await import("../src/lib/env.server");
  const { publicEnv } = await import("../src/lib/env");
  const { createAdminClient } = await import("../src/lib/supabase/admin");
  const { SupabaseThemeListStore, planThemeLists, applyThemeLists, describePlans } =
    await import("../src/lib/admin/theme-lists");
  const db = createAdminClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!);
  const store = new SupabaseThemeListStore(db);
  const plans = await planThemeLists(store);
  for (const line of describePlans(plans)) log(line);
  if (!apply) {
    log("dry run: nothing written (add --apply to write the lists)");
    return;
  }
  await applyThemeLists(store, plans);
  log(
    `written: ${plans.filter((p) => p.action === "create" || p.action === "update").length} list(s); curated lists left alone: ${plans.filter((p) => p.action === "curated").length}`,
  );
}

/** The catalogue commands' store (service role); exits 78 without the database. */
async function transferStore() {
  const { serverEnv } = await import("../src/lib/env.server");
  const { publicEnv } = await import("../src/lib/env");
  const { createAdminClient } = await import("../src/lib/supabase/admin");
  const { SupabaseCatalogueTransferStore } =
    await import("../src/lib/youtube/catalogue-transfer-store");
  return new SupabaseCatalogueTransferStore(
    createAdminClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!),
  );
}

/** `--export-catalogue <file>`: the portable catalogue file. Reads only. */
async function exportCatalogueOnce(file: string, supabaseOk: boolean): Promise<void> {
  if (!supabaseOk) {
    log("not configured: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed");
    process.exit(78);
  }
  const { resolve } = await import("node:path");
  const { stat } = await import("node:fs/promises");
  const { exportCatalogue } = await import("../src/lib/youtube/catalogue-transfer");
  const target = resolve(file);
  log(`exporting the catalogue to ${target} (reads only; no YouTube calls)`);
  let last = 0;
  const r = await exportCatalogue(await transferStore(), target, {
    onPage: ({ videos }) => {
      if (videos - last >= 10_000) log(`  ${(last = videos)} videos`);
    },
  });
  const c = r.header.counts;
  for (const ch of r.channels)
    log(
      `  channel ${ch.channelId} ${JSON.stringify(ch.title ?? "?")} ${ch.language ?? "-"}${ch.starred ? " starred" : ""}: ${ch.videos} videos; sync ${ch.sync?.status ?? "none"}`,
    );
  for (const s of r.skipped.slice(0, 20)) log(`  left out ${s.videoId}: ${s.problem}`);
  if (r.skipped.length > 20) log(`  ... and ${r.skipped.length - 20} more left out`);
  log(
    `done: ${c.channels} channels, ${c.videos} videos (${Object.entries(c.videosByLanguage)
      .map(([k, n]) => `${k} ${n}`)
      .join(
        ", ",
      )})${r.skipped.length ? `; ${r.skipped.length} left out` : ""}; ${(await stat(target)).size} bytes`,
  );
}

/** `--import-catalogue <file> [--dry-run]`: load a catalogue file. No YouTube key needed. */
async function importCatalogueOnce(
  file: string,
  dryRun: boolean,
  supabaseOk: boolean,
): Promise<void> {
  if (!supabaseOk) {
    log("not configured: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY are needed");
    process.exit(78);
  }
  const { CatalogueFormatError, describeImport, importCatalogue, readCatalogueLines } =
    await import("../src/lib/youtube/catalogue-transfer");
  log(`importing ${file}${dryRun ? " (dry run: nothing is written)" : ""}; no YouTube calls`);
  let last = 0;
  try {
    const r = await importCatalogue(readCatalogueLines(file), await transferStore(), {
      dryRun,
      onBatch: ({ lines }) => {
        if (lines - last >= 10_000) log(`  ${(last = lines)} lines`);
      },
    });
    for (const line of describeImport(r)) log(line);
    if (!dryRun && r.counts.videos.added + r.counts.videos.updated > 0)
      log("next: pnpm worker --seed-theme-lists --apply (theme song lists from the new catalogue)");
    if (r.badLines) process.exitCode = 2;
  } catch (e) {
    if (e instanceof CatalogueFormatError) {
      log(`not imported: ${e.message}`);
      process.exit(65);
    }
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "EACCES") {
      log(`can't read ${file}: ${code}`);
      process.exit(66);
    }
    if (code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR") {
      log(
        `stopped: ${file} is not valid gzip or is cut short (${code}); rows before this point are written, and a re-run continues safely`,
      );
      process.exit(65);
    }
    throw e;
  }
}

/** `--prune-library-cache [--dry-run]`: delete zip extractions nothing references. */
async function pruneCacheOnce(
  dryRun: boolean,
  supabaseOk: boolean,
  cfg: LibraryCfg,
): Promise<void> {
  if (!supabaseOk) {
    log("not configured: pruning needs the database to know which extractions are in use");
    process.exit(78);
  }
  const { createAdminClient } = await import("../src/lib/supabase/admin");
  const { SupabaseLibraryStore } = await import("../src/lib/library/supabase-store");
  const { pruneLibraryCache } = await import("../src/lib/library/prune");
  const { publicEnv } = await import("../src/lib/env");
  const { serverEnv } = await import("../src/lib/env.server");
  const store = new SupabaseLibraryStore(
    createAdminClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL!, serverEnv.SUPABASE_SECRET_KEY!),
  );
  const r = await pruneLibraryCache({ store, ...cfg, dryRun });
  for (const name of r.removed) log(`  ${dryRun ? "would remove" : "removed"} ${name}`);
  log(
    `cache ${cfg.cacheDir}: ${r.removed.length} unused extraction(s) ${dryRun ? "would be" : ""} removed (${(r.bytes / 1048576).toFixed(1)} MiB), ${r.kept} kept${r.ignored.length ? `, ${r.ignored.length} other name(s) left alone` : ""}`,
  );
}

main().catch((e) => {
  log(`fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
