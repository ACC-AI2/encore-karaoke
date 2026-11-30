/**
 * Plays planned frames on time, through the safety gate, to Home Assistant.
 *
 * Time is passed in (`tick(now)`), so tests drive a virtual clock and the
 * bridge drives the real one. Sends are not awaited by `tick`: a slow Home
 * Assistant delays only the light it is slow for (one call per light in
 * flight; the gate holds or drops the rest), never the timeline.
 *
 * Failures: an outage (timeout, refused, 5xx, 401) goes to HaHealth, which
 * pauses sending and logs once; a steady change that failed waits to be
 * retried (latest wins). A call HA refused (400) is dropped with one log line
 * per light. Nothing here throws to the caller.
 */
import { SafetyGate, type GateOptions } from "./gate";
import { HaError, HaHealth, isOutage, serviceBody, type HaSink } from "./ha";
import type { Command, Frame, PlannedFrame } from "./types";

export interface EngineOptions extends Omit<GateOptions, "log"> {
  sink: HaSink;
  log: (line: string) => void;
  health?: HaHealth;
  /** The clock a failed call is timed by (tests pass their virtual one). */
  clock?: () => number;
}

export interface SentRecord {
  at: number;
  cmd: Command;
  label: string;
  /** Set for a flash frame's command. */
  flash?: "on" | "off";
}

export class LightingEngine {
  readonly gate: SafetyGate;
  readonly health: HaHealth;
  /** Every command handed to the sink (tests and the dry run read it). */
  readonly sent: SentRecord[] = [];
  private timeline: Frame[] = [];
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly refusedOnce = new Set<string>();
  private readonly sink: HaSink;
  private readonly log: (line: string) => void;
  private readonly clock: () => number;

  constructor(opts: EngineOptions) {
    this.log = opts.log;
    this.clock = opts.clock ?? Date.now;
    this.sink = opts.sink;
    this.health = opts.health ?? new HaHealth(opts.log);
    this.gate = new SafetyGate({ ...opts, log: opts.log });
  }

  /**
   * Start a cue now: frames still waiting from the previous cue are cancelled
   * (a new cue always wins), then the new frames are scheduled.
   */
  play(frames: readonly PlannedFrame[], now: number): void {
    this.timeline = frames
      .map(({ offsetMs, ...f }) => ({ ...f, at: now + Math.max(0, offsetMs) }))
      .sort((a, b) => a.at - b.at);
    this.tick(now);
  }

  /** Send what is due. Returns when to call again (null: nothing scheduled or waiting). */
  tick(now: number): number | null {
    const ctx = {
      busy: (entity: string) => this.inflight.has(entity),
      haReady: this.health.canSend(now),
    };
    // Waiting steady changes first: they are older than anything due now.
    for (const cmd of this.gate.drain(now, ctx)) this.start(cmd, now, "catch-up");
    while (this.timeline.length && this.timeline[0].at <= now) {
      const frame = this.timeline.shift()!;
      ctx.haReady = this.health.canSend(now);
      for (const cmd of this.gate.admit(frame, now, ctx))
        this.start(cmd, now, frame.label, frame.flash?.phase);
    }
    const next = [
      this.timeline[0]?.at,
      this.gate.nextDue(now),
      this.gate.hasPending() ? this.health.nextTry(now) : null,
    ].filter((t): t is number => typeof t === "number");
    if (this.gate.hasPending() && this.inflight.size) next.push(now + 100);
    return next.length ? Math.max(now + 10, Math.min(...next)) : null;
  }

  /** Nothing scheduled, waiting or in flight. */
  get quiet(): boolean {
    return this.timeline.length === 0 && !this.gate.hasPending() && this.inflight.size === 0;
  }

  /** Is anything for these lights still waiting or in flight? */
  settledFor(entities: readonly string[]): boolean {
    return entities.every((e) => !this.inflight.has(e) && !this.gate.pendingFor(e));
  }

  /** Resolves when every call in flight has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
  }

  /** Cancel everything scheduled and waiting (calls in flight finish). */
  cancelAll(): void {
    this.timeline = [];
    this.gate.clearPending();
  }

  private start(cmd: Command, now: number, label: string, flash?: "on" | "off"): void {
    const steady = !flash;
    if (!this.health.begin(now)) {
      // HA's probe slot is taken: a steady change waits, a flash is dropped.
      if (steady) this.gate.retry(cmd);
      return;
    }
    // A scene or group call keeps every light in it busy until it answers.
    const touched = this.gate.affectedEntities(cmd);
    this.sent.push({ at: now, cmd, label, ...(flash ? { flash } : {}) });
    if (this.sent.length > 2000) this.sent.splice(0, 1000); // a long-running process
    const p = this.sink
      .call(cmd)
      .then(
        () => this.health.ok(),
        (e: unknown) => {
          const err = e instanceof HaError ? e : new HaError("network", String(e));
          this.health.fail(err, this.clock());
          if (isOutage(err.kind)) {
            if (steady) this.gate.retry(cmd);
          } else if (!this.refusedOnce.has(cmd.target)) {
            this.refusedOnce.add(cmd.target);
            this.log(
              `Home Assistant refused ${cmd.domain}.${cmd.service} ${JSON.stringify(serviceBody(cmd))}: ${err.message}`,
            );
          }
        },
      )
      .finally(() => {
        for (const e of touched) if (this.inflight.get(e) === p) this.inflight.delete(e);
      });
    for (const e of touched) this.inflight.set(e, p);
  }
}

/** The dry run's sink: logs each call it would make. */
export function dryRunSink(log: (line: string) => void): HaSink {
  return {
    async call(cmd) {
      log(
        `dry run: would POST /api/services/${cmd.domain}/${cmd.service} ${JSON.stringify(serviceBody(cmd))}`,
      );
    },
  };
}
