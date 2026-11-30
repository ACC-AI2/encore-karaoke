/**
 * The lighting bridge's runtime: follow one room, turn its changes into cues,
 * play them, put the lights back when the night ends.
 *
 *   refresh(now)   read the followed room and decide and play cues; with
 *                  `repick`, first choose the room (./room-pick.ts). Realtime
 *                  events ask for one (coalesced, and never more often than every
 *                  2 s however many events arrive). Once a room is followed only
 *                  its own events count; the others are ignored until the slow
 *                  re-pick (every 60 s, or at once when the followed room ends).
 *                  Polls: the followed room every 5 s, a re-pick every 30 s with
 *                  no room.
 *   tick(now)      timed cues (applause, interstitial, countdown), the engine's
 *                  timeline, retrying the "before" snapshot, re-checking scene and
 *                  group membership every 10 minutes, finishing a restore.
 *   shutdown()     a clean stop mid-party puts the lights back first.
 *
 * Before a party's first command, the bridge reads (./membership.ts) what every
 * scene and group light in the roles file switches, and takes the "before"
 * snapshot (./snapshot.ts). No command goes without both. If Home Assistant is
 * down then, cues wait and the bridge retries; when it answers, the lights take
 * the look the night is in by then.
 *
 * A light that is unavailable (or missing) when the "before" snapshot is taken is
 * left alone for the whole night: with no state to put it back to, the bridge
 * doesn't touch it. It joins the next party, if it is back by then.
 *
 * A saved "before" state older than 24 hours is stale (the household may have
 * changed its lights since): it is deleted, not restored or reused.
 *
 * Nothing here throws out of refresh/tick: a failing database or Home Assistant
 * is logged once per change of state and retried.
 */
import { getTheme } from "@/themes";
import type { Theme } from "@/themes/schema";
import { createCoalescedRunner, type CoalescedRunner } from "@/lib/room/coalesce";
import { decideCues, type Cue, type CueState } from "./cues";
import { LightingEngine } from "./engine";
import { HaError, type HaReader } from "./ha";
import {
  describeChange,
  MEMBERSHIP_EVERY_MS,
  readMembership,
  unverifiedMembership,
  type Membership,
} from "./membership";
import { planCue, planRestore, type PlanContext } from "./plan";
import { isLive, pickRoom, type RoomCandidate, type RoomsMode } from "./room-pick";
import type { RoomSource } from "./room-source";
import type { Roles } from "./roles";
import {
  deleteSaved,
  emptySaved,
  loadSaved,
  toSavedState,
  writeSaved,
  type SavedStates,
} from "./snapshot";
import type { LightingSnapshot } from "./types";

export const SAVED_MAX_AGE_MS = 24 * 3600_000;

export interface BridgeOptions {
  source: RoomSource | null;
  engine: LightingEngine;
  roles: Roles;
  /** For the "before" snapshot and membership. Null in a dry run with no token. */
  reader: HaReader | null;
  noFlash: boolean;
  roomsMode: RoomsMode;
  interstitialMs: number;
  stateFile: string;
  log: (line: string) => void;
  /** Read the followed room this often (default 5 s). */
  pollActiveMs?: number;
  /** Re-pick this often with no room followed (default 30 s). */
  pollIdleMs?: number;
  /** Re-pick this often while a room is followed (default 60 s). */
  repickMs?: number;
  /** At least this long between two refreshes asked for by events (default 2 s). */
  minRefreshGapMs?: number;
  /** Default Date.now; tests pass their virtual clock. */
  clock?: () => number;
}

export class Bridge {
  private followed: RoomCandidate | null = null;
  private cue: CueState | null = null;
  private snap: LightingSnapshot | null = null;
  private saved: SavedStates | null = null;
  /** Membership and the "before" snapshot are in hand for the open party. */
  private ready = false;
  /** Lights being put back; the state file goes once they are. */
  private restoring: string[] | null = null;
  private wakeAt: number | null = null;
  private lastPick = "";
  private sourceUp: boolean | null = null;
  /** A leftover state file still to restore (checked once at start, retried until done). */
  private leftoverDue = true;
  private lastRefresh = -Infinity;
  private lastRepick = -Infinity;
  private repickWanted = true;
  private unwatch: (() => void) | null = null;
  private watching: string | null | undefined = undefined;
  private membership: Membership | null = null;
  private membershipAt = -Infinity;
  /** Lights left alone tonight: unavailable when the "before" snapshot was taken. */
  private leftAlone = new Map<string, string>();
  private saving: Promise<boolean> | null = null;
  private readonly runner: CoalescedRunner;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly o: BridgeOptions;

  constructor(o: BridgeOptions) {
    this.o = o;
    this.log = o.log;
    this.now = o.clock ?? Date.now;
    this.runner = createCoalescedRunner(() => this.throttledRefresh(), { debounceMs: 150 });
  }

  get engine(): LightingEngine {
    return this.o.engine;
  }

  /** What the bridge is following, for logs and tests. */
  get following(): { roomId: string | null; status: string | null; ready: boolean } {
    return {
      roomId: this.followed?.id ?? null,
      status: this.cue?.status ?? null,
      ready: this.ready,
    };
  }

  private get partyOpen(): boolean {
    return this.cue?.status === "open";
  }

  // -- refresh ----------------------------------------------------------------

  /** Read the followed room; `repick` (default) first chooses the room. */
  async refresh(now: number, opts: { repick?: boolean } = {}): Promise<void> {
    this.lastRefresh = now;
    const source = this.o.source;
    if (!source) return;
    const repick = (opts.repick ?? true) || this.repickWanted || !this.followed;
    let rooms: RoomCandidate[] | null = null;
    if (repick) {
      let pick;
      try {
        const c = await source.candidates(now, this.o.roomsMode);
        rooms = c.rooms;
        pick = pickRoom(rooms, {
          now,
          mode: this.o.roomsMode,
          anyTrustedScreen: c.anyTrustedScreen,
        });
        this.sourceOk();
      } catch (e) {
        return this.sourceFailed(e);
      }
      this.lastRepick = now;
      this.repickWanted = false;
      if (pick.reason !== this.lastPick) {
        this.lastPick = pick.reason;
        this.log(`following: ${pick.reason}`);
      }
      const next = pick.room;
      if ((next?.id ?? null) !== (this.followed?.id ?? null)) {
        // The old room ended (it is no longer live: house lights), or a newer party
        // took over while it is still live (no restore: the lights carry on).
        const old = this.followed;
        const oldLive = old !== null && rooms.some((r) => r.id === old.id && isLive(r, now));
        if (old && this.partyOpen && !oldLive) await this.applySnapshot(null, now);
        this.followed = next;
        this.watch(next?.id ?? null);
      }
    }

    let snap: LightingSnapshot | null = null;
    if (this.followed) {
      try {
        snap = await source.snapshot(this.followed.id, now);
        this.sourceOk();
      } catch (e) {
        return this.sourceFailed(e);
      }
      // The followed room is gone or over: choose again on the next refresh.
      if (!snap || snap.room.status === "ended") this.repickWanted = true;
    }
    await this.applySnapshot(snap, now);
    if (this.repickWanted && !repick) void this.requestRefresh();
  }

  /** Ask for a refresh soon (Realtime events land here). */
  requestRefresh(): Promise<void> {
    return this.runner.request();
  }

  /** Events and polls: never two refreshes within minRefreshGapMs. */
  private async throttledRefresh(): Promise<void> {
    const gap = this.o.minRefreshGapMs ?? 2000;
    const wait = this.lastRefresh + gap - this.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const now = this.now();
    await this.refresh(now, { repick: this.repickDue(now) });
  }

  private repickDue(now: number): boolean {
    if (!this.followed || this.repickWanted) return true;
    return now - this.lastRepick >= (this.o.repickMs ?? 60_000);
  }

  /** Is a poll due? */
  pollDue(now: number): boolean {
    const every = this.followed ? (this.o.pollActiveMs ?? 5000) : (this.o.pollIdleMs ?? 30_000);
    return now - this.lastRefresh >= every;
  }

  private watch(roomId: string | null): void {
    if (!this.o.source || this.watching === roomId) return;
    this.unwatch?.();
    this.watching = roomId;
    // With a room followed, the source only reports that room's changes.
    this.unwatch = this.o.source.watch(roomId, () => void this.requestRefresh());
  }

  private sourceOk(): void {
    if (this.sourceUp === false) this.log("database reachable again");
    this.sourceUp = true;
  }

  private sourceFailed(e: unknown): void {
    if (this.sourceUp !== false)
      this.log(
        `database unreachable (${e instanceof Error ? e.message : String(e)}); lights hold, retrying`,
      );
    this.sourceUp = false;
  }

  // -- membership ---------------------------------------------------------------

  /** Read what scenes and groups switch; tell the gate. False if HA couldn't be read. */
  private async checkMembership(now: number): Promise<boolean> {
    const reader = this.o.reader;
    let next: Membership;
    if (!reader) next = unverifiedMembership(this.o.roles);
    else {
      const health = this.engine.health;
      if (!health.begin(now)) return false;
      try {
        next = await readMembership(reader, this.o.roles);
        health.ok();
      } catch (e) {
        health.fail(e instanceof HaError ? e : new HaError("network", String(e)), now);
        return false;
      }
    }
    for (const line of describeChange(this.membership, next)) this.log(line);
    this.membership = next;
    this.membershipAt = now;
    this.applyRefusals();
    return true;
  }

  private applyRefusals(): void {
    if (this.membership) this.engine.gate.setMembership(this.membership, this.leftAlone);
  }

  private async ensureMembership(now: number): Promise<boolean> {
    if (this.membership && now - this.membershipAt < MEMBERSHIP_EVERY_MS) return true;
    return this.checkMembership(now);
  }

  // -- cues -------------------------------------------------------------------

  private theme(): Theme {
    return getTheme(this.snap?.room.themeId ?? this.cue?.themeId ?? null);
  }

  private async applySnapshot(snap: LightingSnapshot | null, now: number): Promise<void> {
    if (snap) this.snap = snap;
    const theme = getTheme(snap?.room.themeId ?? this.cue?.themeId ?? null);
    const d = decideCues(this.cue, snap, theme, now, { interstitialMs: this.o.interstitialMs });
    this.cue = d.state;
    if (!snap) this.snap = null;
    this.wakeAt = d.wakeAt;
    for (const c of d.cues) await this.play(c, theme, now);
  }

  private ctx(theme: Theme): PlanContext {
    const gate = this.engine.gate;
    return {
      theme,
      roles: this.o.roles,
      noFlash: this.o.noFlash,
      saved: this.saved,
      usable: (t) => gate.usable(t),
    };
  }

  private async play(cue: Cue, theme: Theme, now: number): Promise<void> {
    if (cue.kind === "house_lights") {
      this.ready = false;
      const frames = planCue(cue, this.ctx(theme));
      this.log(
        `cue house_lights: the night is over; ${this.saved ? "restoring the lights" : "house lights"}`,
      );
      this.engine.play(frames, now);
      this.restoring = this.o.roles.active.map((e) => e.entity);
      return;
    }
    if (!this.ready && !(await this.ensureReady(now))) return; // retried from tick
    this.restoring = null; // a new party: keep the "before" it started with
    if (cue.kind === "song_playing")
      // The backlight changes only between songs: a change still waiting for its rate
      // limit must not land mid-song.
      for (const e of this.o.roles.active)
        if (e.role === "backlight") this.engine.gate.clearPending(e.entity);
    const frames = planCue(cue, this.ctx(theme));
    this.log(`cue ${describe(cue)}: ${frames.length} frame(s)`);
    this.engine.play(frames, now);
  }

  /** Membership and the "before" snapshot for this party (one attempt at a time). */
  private ensureReady(now: number): Promise<boolean> {
    this.saving ??= this.takeReady(now).finally(() => (this.saving = null));
    return this.saving;
  }

  private async takeReady(now: number): Promise<boolean> {
    // Before the first use: what every scene and group switches, read fresh.
    if (!(await this.checkMembership(now))) return false;
    this.leftoverDue = false; // a party is on: a leftover state is its "before" (below)
    const roomId = this.followed?.id ?? null;
    if (!this.saved) {
      const left = await this.loadFresh(now);
      if (left) {
        // Lights were never put back after an earlier run: that is still the real "before".
        this.saved = left.roomId === roomId ? left : { ...left, roomId };
        if (left.roomId !== roomId) await this.persist();
        this.log(
          `using the light state saved ${left.takenAt} (${Object.keys(left.states).length} light(s))`,
        );
      }
    }
    if (!this.saved) {
      const taken = await this.capture(roomId, now);
      if (!taken) return false;
      this.saved = taken;
      if (this.o.reader) await this.persist(); // nothing to keep from a token-less dry run
    }
    this.leaveAloneUnsaved();
    this.ready = true;
    return true;
  }

  /** Lights with no "before" state sit the night out (only when one could be read). */
  private leaveAloneUnsaved(): void {
    const next = new Map<string, string>();
    if (this.o.reader && this.saved)
      for (const e of this.o.roles.active)
        if (!this.saved.states[e.entity])
          next.set(e.entity, "it was unavailable when the party started; left alone tonight");
    for (const [id, why] of next)
      if (!this.leftAlone.has(id)) this.log(`leaving ${id} alone tonight: ${why.split(";")[0]}`);
    this.leftAlone = next;
    this.applyRefusals();
  }

  /** The state file, unless it is missing, broken, empty or over 24 hours old. */
  private async loadFresh(now: number): Promise<SavedStates | null> {
    const left = await loadSaved(this.o.stateFile, this.log);
    if (!left) return null;
    const age = now - Date.parse(left.takenAt);
    if (!(age <= SAVED_MAX_AGE_MS) || Object.keys(left.states).length === 0) {
      this.log(
        Object.keys(left.states).length === 0
          ? `the saved light state in ${this.o.stateFile} is empty; deleting it`
          : `the saved light state from ${left.takenAt} is over 24 hours old; deleting it, not restoring it`,
      );
      await deleteSaved(this.o.stateFile).catch(() => {});
      return null;
    }
    return left;
  }

  private async capture(roomId: string | null, now: number): Promise<SavedStates | null> {
    const reader = this.o.reader;
    const saved = emptySaved(roomId, now);
    if (!reader) {
      this.log("no Home Assistant token (dry run): no 'before' snapshot, nothing will be restored");
      return saved;
    }
    const health = this.engine.health;
    if (!health.begin(now)) return null;
    try {
      for (const e of this.o.roles.active) {
        const s = await reader.getState(e.entity);
        const st = s && toSavedState(s);
        if (st) saved.states[e.entity] = st;
      }
      health.ok();
    } catch (e) {
      health.fail(e instanceof HaError ? e : new HaError("network", String(e)), now);
      return null;
    }
    this.log(
      `saved the lights' state before the party (${Object.keys(saved.states).length} light(s))`,
    );
    return saved;
  }

  private async persist(): Promise<void> {
    if (!this.saved) return;
    try {
      await writeSaved(this.o.stateFile, this.saved);
    } catch (e) {
      this.log(
        `could not write ${this.o.stateFile} (${(e as Error).message}); a restart won't know the 'before'`,
      );
    }
  }

  /** With no open party: lights an earlier run never put back (if under 24 hours old). */
  private async restoreLeftover(now: number): Promise<void> {
    const left = await this.loadFresh(now);
    if (!left) {
      this.leftoverDue = false;
      return;
    }
    if (!(await this.ensureMembership(now))) return; // HA down: tick tries again
    this.leftoverDue = false;
    this.saved = left;
    this.log(
      `lights from an earlier party were never restored (saved ${left.takenAt}); restoring them`,
    );
    this.engine.play(planRestore(this.ctx(this.theme())), now);
    this.restoring = this.o.roles.active.map((e) => e.entity);
  }

  // -- tick ---------------------------------------------------------------------

  async tick(now: number): Promise<number | null> {
    const health = this.engine.health;
    // HA was down when the party opened: try again, then take the night's look.
    if (this.partyOpen && !this.ready && health.canSend(now) && this.snap) {
      if (await this.ensureReady(now)) {
        this.cue = null; // as after a restart: the steady look for now
        await this.applySnapshot(this.snap, now);
      }
    }
    if (
      this.leftoverDue &&
      !this.partyOpen &&
      !this.restoring &&
      this.lastRefresh > -Infinity &&
      health.canSend(now)
    )
      await this.restoreLeftover(now);
    // Scenes and groups can change in Home Assistant at any time.
    if (
      this.membership &&
      this.o.reader &&
      now - this.membershipAt >= MEMBERSHIP_EVERY_MS &&
      health.canSend(now)
    )
      await this.checkMembership(now);
    if (this.wakeAt !== null && now >= this.wakeAt && this.snap)
      await this.applySnapshot(this.snap, now);
    const next = this.engine.tick(now);

    if (
      this.restoring &&
      this.engine.settledFor(this.restoring) &&
      health.state !== "down" &&
      health.state !== "unauthorized"
    ) {
      this.restoring = null;
      if (!this.partyOpen) {
        this.saved = null;
        this.leftAlone = new Map();
        this.applyRefusals();
        await deleteSaved(this.o.stateFile).catch(() => {});
        this.log("lights restored");
      }
    }
    const waits = [next, this.wakeAt].filter((t): t is number => t !== null && t > now);
    if (this.partyOpen && !this.ready) waits.push(health.nextTry(now) ?? now + 2000);
    if (this.membership && this.o.reader) waits.push(this.membershipAt + MEMBERSHIP_EVERY_MS);
    const future = waits.filter((t) => t > now);
    return future.length ? Math.min(...future) : null;
  }

  // -- run / stop ---------------------------------------------------------------

  /** The process loop: poll, tick, sleep. Resolves after `signal` aborts and shutdown. */
  async run(signal: AbortSignal): Promise<void> {
    this.watch(null);
    await this.checkMembership(this.now()); // at startup; logs any refusal
    await this.refresh(this.now());
    while (!signal.aborted) {
      const now = this.now();
      // Not awaited: a slow database must never hold up the lights' timeline.
      if (this.pollDue(now)) void this.requestRefresh();
      const next = await this.tick(this.now());
      // 50 ms while frames are playing (flashes are 250 ms apart), else up to 1 s.
      const busy = !this.engine.quiet;
      const wait = Math.max(10, Math.min(busy ? 50 : 1000, (next ?? Infinity) - this.now()));
      await sleep(wait, signal);
    }
    await this.shutdown(8000);
  }

  /** Stop: put the lights back if a party is on (within `deadlineMs`), stop listening. */
  async shutdown(deadlineMs: number): Promise<void> {
    this.runner.cancel();
    this.unwatch?.();
    this.unwatch = null;
    const started = Date.now(); // real time: the deadline is PM2's kill_timeout
    if ((this.partyOpen && this.ready && this.saved) || this.restoring) {
      if (!this.restoring) {
        this.log("stopping: putting the lights back");
        this.engine.play(planRestore(this.ctx(this.theme())), this.now());
        this.restoring = this.o.roles.active.map((e) => e.entity);
      }
      while (Date.now() - started < deadlineMs) {
        this.engine.tick(this.now());
        if (this.engine.settledFor(this.restoring)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await this.engine.idle();
      const ok = this.engine.settledFor(this.restoring) && this.engine.health.state === "up";
      if (ok) {
        await deleteSaved(this.o.stateFile).catch(() => {});
        this.log("stopped; lights restored");
      } else
        this.log(
          `stopped before every light was restored (rate limit or Home Assistant down); the next start restores them from ${this.o.stateFile}`,
        );
      return;
    }
    this.log("stopped");
  }
}

function describe(cue: Cue): string {
  switch (cue.kind) {
    case "singer_up":
      return `singer_up (${cue.singerName}${cue.singerColour ? `, ${cue.singerColour}` : ""})`;
    case "song_ends":
      return `song_ends (score ${cue.score ?? "none"} from ${cue.ratingCount})`;
    case "countdown":
      return `countdown ${cue.secondsLeft}`;
    case "resume":
      return `resume ${cue.look}`;
    default:
      return cue.kind;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}
