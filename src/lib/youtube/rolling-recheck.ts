/**
 * The rolling re-check: every night, look at the YouTube songs checked longest
 * ago, about a thirtieth of the catalogue, so each one is seen roughly once a
 * month. A video YouTube no longer returns (removed, private) or that is no
 * longer embeddable is set `embeddable = false`, so it leaves search and the
 * song lists before a TV ever tries it. A video still fine just has its
 * `last_checked` moved on.
 *
 * Cost: videos.list, 50 ids per call at 1 unit. At 30,000 songs that is 1,000 a
 * night, 20 units, inside the worker's daily units budget (each call goes
 * through the QuotaGuard like every other), and capped at `maxUnitsPerNight`.
 *
 * Rules:
 *   - YouTube videos only: never a library (`file:`) id, which means nothing to
 *     YouTube and would come back "not found".
 *   - Only songs that are playable now (a song already off stays off until a
 *     sync or a curator says otherwise) and not hidden by a curator.
 *   - Locked rows (a curator edited the parsed fields) are checked too; only
 *     `embeddable`, `last_checked` and `recheck_missing_since` are written, which
 *     the curation guard leaves alone, so the curator's fields never change.
 *   - Left out of a successful answer: missing. A video is turned off only when it
 *     is missing on two checks running (the first sets recheck_missing_since, and
 *     those videos come first the next night); found again clears it. An answer
 *     that leaves out more than half of a batch of 10 or more looks like YouTube
 *     having a bad moment, not 25 deleted songs: nothing in that batch is
 *     written, once, and the night stops. Found but not embeddable (or private,
 *     or live): off at once, as YouTube said so.
 *   - Once per Pacific quota day, in the night window (ENCORE_TZ), however
 *     many worker processes run: each call takes one slot of an app-wide daily
 *     counter (consume_user_quota, COUNTER_IDS.rollingRecheck) first.
 */
import { isLibraryId } from "../room/ids";
import { homeTimeZone } from "../time-zone";
import { MAX_IDS_PER_VIDEOS_CALL, isPlayable, type YouTubeClient } from "./api";
import { asQuotaStop, COUNTER_IDS, QuotaStop, type CatalogueStore, type QuotaGuard } from "./sync";

export interface RecheckRow {
  videoId: string;
  lastChecked: string | null;
  /** Left out of videos.list on the last check (catalogue_videos.recheck_missing_since). */
  missingSince: string | null;
}

export interface RecheckUpdate {
  videoId: string;
  embeddable: boolean;
  lastChecked: string;
  missingSince: string | null;
}

export interface RollingRecheckStore extends Pick<CatalogueStore, "consumeUserQuota"> {
  /** YouTube songs (not library), playable, not hidden. */
  countRecheckable(): Promise<number>;
  /**
   * The same set: those missing on the last check first, then `last_checked`
   * oldest first (never checked first), then video id.
   */
  listOldestChecked(limit: number): Promise<RecheckRow[]>;
  /** Write the outcome (embeddable, last_checked, recheck_missing_since). */
  setRecheckResults(updates: RecheckUpdate[]): Promise<void>;
}

export interface RollingRecheckOptions {
  store: RollingRecheckStore;
  api: Pick<YouTubeClient, "videosList">;
  guard: QuotaGuard;
  now?: () => Date;
  /** The share of the catalogue per night: 1/nights. Default 30. */
  nights?: number;
  /** Most videos.list calls a night. Default 40. */
  maxUnitsPerNight?: number;
  /** The night window, local hours [from, to). Default 2-8 in the household's zone (ENCORE_TZ). */
  window?: { from: number; to: number; timeZone: string };
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface RollingRecheckResult {
  ran: boolean;
  /** Why it didn't run, or stopped early. */
  reason?: "outside_window" | "done_today" | "empty" | "quota" | "aborted" | "anomaly";
  calls: number;
  checked: number;
  nowUnplayable: number;
  /** Missing for the first time: marked, still on. */
  missingOnce: number;
}

/** A batch at least this big that comes back more than half empty is not believed. */
export const ANOMALY_MIN_BATCH = 10;

export const ROLLING_RECHECK_NIGHTS = 30;
export const ROLLING_RECHECK_MAX_UNITS = 40;

export function localHour(at: Date, timeZone: string): number {
  const h = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", hourCycle: "h23" })
    .formatToParts(at)
    .find((p) => p.type === "hour")?.value;
  return Number(h ?? 0);
}

/** How many videos.list calls tonight for a catalogue of `total`. */
export function callsTonight(total: number, nights: number, maxUnits: number): number {
  if (total <= 0) return 0;
  return Math.min(maxUnits, Math.ceil(Math.ceil(total / nights) / MAX_IDS_PER_VIDEOS_CALL));
}

export async function rollingRecheck(o: RollingRecheckOptions): Promise<RollingRecheckResult> {
  const now = o.now ?? (() => new Date());
  const win = o.window ?? { from: 2, to: 8, timeZone: homeTimeZone() };
  const out: RollingRecheckResult = {
    ran: false,
    calls: 0,
    checked: 0,
    nowUnplayable: 0,
    missingOnce: 0,
  };
  const hour = localHour(now(), win.timeZone);
  if (hour < win.from || hour >= win.to) return { ...out, reason: "outside_window" };
  if (o.guard.pausedFor("units")) return { ...out, reason: "quota" };

  const total = await o.store.countRecheckable();
  const limit = callsTonight(
    total,
    o.nights ?? ROLLING_RECHECK_NIGHTS,
    o.maxUnitsPerNight ?? ROLLING_RECHECK_MAX_UNITS,
  );
  if (limit === 0) return { ...out, reason: "empty" };

  for (;;) {
    if (o.signal?.aborted) return { ...out, reason: "aborted" };
    // One slot per call, app-wide and per Pacific day: a restart or a second worker
    // carries on from where tonight got to instead of starting again.
    const slot = await o.store.consumeUserQuota(COUNTER_IDS.rollingRecheck, "resolve", limit);
    if (slot === null) return { ...out, reason: out.ran ? undefined : "done_today" };
    out.ran = true;
    const rows = (await o.store.listOldestChecked(MAX_IDS_PER_VIDEOS_CALL)).filter(
      (r) => !isLibraryId(r.videoId), // the store leaves them out; this is the backstop
    );
    const batch = rows.map((r) => r.videoId);
    if (batch.length === 0) return out;
    let found: Map<string, Parameters<typeof isPlayable>[0]>;
    try {
      found = new Map((await o.api.videosList(batch)).data.map((v) => [v.videoId, v]));
    } catch (raw) {
      const e = asQuotaStop(raw, o.guard);
      if (e instanceof QuotaStop) return { ...out, reason: "quota" };
      throw e;
    }
    out.calls++;
    const missing = batch.filter((id) => !found.has(id)).length;
    if (batch.length >= ANOMALY_MIN_BATCH && missing * 2 > batch.length) {
      o.log?.(
        `rolling re-check: videos.list left out ${missing} of ${batch.length}; not believed, nothing written tonight`,
      );
      return { ...out, reason: "anomaly" };
    }
    const at = now().toISOString();
    const updates: RecheckUpdate[] = rows.map((r) => {
      const v = found.get(r.videoId);
      if (v)
        return {
          videoId: r.videoId,
          embeddable: isPlayable(v),
          lastChecked: at,
          missingSince: null,
        };
      // Missing twice running: off (and the marker cleared, so a video put back on
      // later needs two misses again). Missing once: marked, still on.
      if (r.missingSince)
        return { videoId: r.videoId, embeddable: false, lastChecked: at, missingSince: null };
      return { videoId: r.videoId, embeddable: true, lastChecked: at, missingSince: at };
    });
    await o.store.setRecheckResults(updates);
    out.checked += batch.length;
    out.nowUnplayable += updates.filter((u) => !u.embeddable).length;
    out.missingOnce += updates.filter((u) => u.missingSince).length;
    if (slot >= limit) return out;
  }
}
