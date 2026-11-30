/**
 * The safety gate: every command the bridge sends passes through `admit` or
 * `drain` here, and nowhere else. In order:
 *
 *   1. Deny list (the roles file's `deny`, ./entities.ts): never, whatever else is
 *      true. Logged.
 *   2. Roles file: the light and the target (a scene) must be listed with an active
 *      role. Logged once per target.
 *   2b. Membership (./membership.ts): a refused scene or group, a light left alone
 *      tonight (unavailable when the party started), and any scene before its
 *      members have been checked, are refused. Logged once per target and reason.
 *      A scene or group call counts against every light in it for 5 below.
 *   3. No-flash mode (default on): flash frames are dropped whole, and every steady
 *      change gets at least a 1 s transition, so nothing snaps.
 *   4. Flashes: at most 3 a second across all lights (a flash is an `on` frame; the
 *      lights in it flash together). An `on` frame over the limit is dropped with
 *      its `off` frame. steady_only lights never take a flash frame.
 *   5. Per light: at most `max_per_minute` commands in any rolling 60 s (the
 *      cloud-only lights: 10) and, for steady changes, `min_interval_seconds` apart.
 *   6. Global budget: at most 10 commands a second and 200 a minute in all.
 *
 * A command that can't go now: a flash frame's command is dropped (late is
 * wrong). A steady change waits, one per light: a newer one replaces it, so a
 * slow light (a cloud-only one) only ever catches up to the latest look and never
 * works through a backlog. Waiting changes go as soon as their light, the
 * budget and Home Assistant allow (`drain`).
 */
import { DENIED_WHY, isDenied } from "./entities";
import type { Membership } from "./membership";
import type { RoleEntry, Roles } from "./roles";
import type { Command, Frame } from "./types";

export interface GateOptions {
  roles: Roles;
  noFlash: boolean;
  flashesPerSecond?: number;
  globalPerSecond?: number;
  globalPerMinute?: number;
  log?: (line: string) => void;
  /**
   * What scenes and groups switch. Until it is given (here or by setMembership),
   * nothing passes: membership is checked before first use.
   */
  membership?: Membership;
}

export type DropReason =
  | "denied"
  | "unlisted"
  | "refused"
  | "unverified"
  | "no_flash"
  | "flash_rate"
  | "steady_only"
  | "light_busy"
  | "light_rate"
  | "global_rate"
  | "ha_unavailable";

export interface GateContext {
  /** A command for this light is in flight. */
  busy(entity: string): boolean;
  /** Home Assistant can take a call now. */
  haReady: boolean;
}

export interface GateCounters {
  sent: number;
  queued: number;
  replaced: number;
  dropped: Partial<Record<DropReason, number>>;
}

const MINUTE = 60_000;
const SECOND = 1000;

export class SafetyGate {
  readonly flashesPerSecond: number;
  readonly globalPerSecond: number;
  readonly globalPerMinute: number;
  readonly noFlash: boolean;
  readonly counters: GateCounters = { sent: 0, queued: 0, replaced: 0, dropped: {} };

  /** Lights the bridge commands. */
  private readonly entries = new Map<string, RoleEntry>();
  /** Every light whose rate limit is tracked: active ones plus group members. */
  private readonly limits = new Map<string, RoleEntry>();
  private readonly allowed: ReadonlySet<string>;
  private readonly deny: ReadonlySet<string>;
  private members = new Map<string, string[]>();
  private refused = new Map<string, string>();
  private membershipKnown = false;
  private readonly log: (line: string) => void;
  private readonly sentAt = new Map<string, number[]>();
  private readonly lastSteadyAt = new Map<string, number>();
  private globalSent: number[] = [];
  private flashOns: number[] = [];
  private readonly droppedFlashes = new Set<string>();
  private readonly pending = new Map<string, Command>();
  private readonly warned = new Set<string>();

  constructor(opts: GateOptions) {
    for (const e of opts.roles.active) this.entries.set(e.entity, e);
    for (const e of opts.roles.entries)
      if (e.role === "member" || this.entries.has(e.entity)) this.limits.set(e.entity, e);
    this.allowed = opts.roles.allowedTargets;
    this.deny = opts.roles.denied;
    this.noFlash = opts.noFlash;
    this.flashesPerSecond = opts.flashesPerSecond ?? 3;
    this.globalPerSecond = opts.globalPerSecond ?? 10;
    this.globalPerMinute = opts.globalPerMinute ?? 200;
    this.log = opts.log ?? (() => {});
    if (opts.membership) this.setMembership(opts.membership);
  }

  /** Commands of `frame` to send now. Steady ones that must wait are kept (latest wins). */
  admit(frame: Frame, now: number, ctx: GateContext): Command[] {
    this.prune(now);
    const out: Command[] = [];
    if (frame.flash) {
      if (this.noFlash) return this.dropAll(frame, "no_flash");
      if (frame.flash.phase === "on") {
        if (this.flashOns.length >= this.flashesPerSecond) {
          this.droppedFlashes.add(frame.flash.id);
          return this.dropAll(frame, "flash_rate");
        }
      } else if (this.droppedFlashes.has(frame.flash.id)) {
        this.droppedFlashes.delete(frame.flash.id);
        return this.dropAll(frame, "flash_rate");
      }
      let any = false;
      const { id, phase } = frame.flash;
      for (const cmd of frame.commands) {
        const hit = this.check(cmd);
        if (!hit) continue;
        const entry = hit[0];
        const key = `${id}|${cmd.entity}`;
        if (phase === "off" && this.droppedFlashes.delete(key)) {
          this.drop("flash_rate");
          continue;
        }
        if (entry.steadyOnly) {
          this.drop("steady_only");
          continue;
        }
        const why = this.blocked(hit, now, ctx, false);
        if (why) {
          // This light didn't flash up, so it doesn't come down either.
          if (phase === "on") this.droppedFlashes.add(key);
          this.drop(why);
          continue;
        }
        // A flash supersedes a change still waiting for this light; the frame
        // after the flash (its settle) says where the light ends up.
        this.pending.delete(cmd.entity);
        this.record(hit, now, false);
        out.push(cmd);
        any = true;
      }
      if (phase === "on" && any) this.flashOns.push(now);
      return out;
    }

    for (const raw of frame.commands) {
      const hit = this.check(raw);
      if (!hit) continue;
      const cmd = this.soften(raw);
      if (this.pending.has(cmd.entity)) {
        this.pending.delete(cmd.entity);
        this.counters.replaced++;
      }
      if (this.blocked(hit, now, ctx, true)) {
        this.pending.set(cmd.entity, cmd);
        this.counters.queued++;
        continue;
      }
      this.record(hit, now, true);
      out.push(cmd);
    }
    return out;
  }

  /** Waiting steady changes that may go now. */
  drain(now: number, ctx: GateContext): Command[] {
    if (this.pending.size === 0) return [];
    this.prune(now);
    const out: Command[] = [];
    for (const [entity, cmd] of [...this.pending]) {
      // Checked again: the membership may have changed while it waited.
      const hit = this.check(cmd);
      if (!hit) {
        this.pending.delete(entity);
        continue;
      }
      if (this.blocked(hit, now, ctx, true)) continue;
      this.pending.delete(entity);
      this.record(hit, now, true);
      out.push(cmd);
    }
    return out;
  }

  /**
   * A steady change that was sent but failed because Home Assistant was down:
   * wait again, unless something newer is already waiting for that light.
   */
  retry(cmd: Command): void {
    if (!this.entries.has(cmd.entity) || this.pending.has(cmd.entity)) return;
    this.pending.set(cmd.entity, cmd);
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  pendingFor(entity: string): Command | undefined {
    return this.pending.get(entity);
  }

  /** Forget waiting changes (one light, or all). */
  clearPending(entity?: string): void {
    if (entity) this.pending.delete(entity);
    else this.pending.clear();
  }

  /** The earliest time a waiting change could go, ignoring HA and in-flight calls. */
  nextDue(now: number): number | null {
    if (this.pending.size === 0) return null;
    let best = Infinity;
    for (const cmd of this.pending.values()) {
      let t = now;
      for (const e of this.affected(cmd)) {
        const last = this.lastSteadyAt.get(e.entity);
        if (last !== undefined) t = Math.max(t, last + e.minIntervalMs);
        const sent = this.sentAt.get(e.entity) ?? [];
        if (sent.length >= e.maxPerMinute)
          t = Math.max(t, sent[sent.length - e.maxPerMinute] + MINUTE);
      }
      if (this.globalSent.length >= this.globalPerMinute)
        t = Math.max(t, this.globalSent[this.globalSent.length - this.globalPerMinute] + MINUTE);
      const lastSecond = this.globalSent.filter((x) => x > now - SECOND);
      if (lastSecond.length >= this.globalPerSecond) t = Math.max(t, lastSecond[0] + SECOND);
      best = Math.min(best, t);
    }
    return Number.isFinite(best) ? best : null;
  }

  /**
   * What scenes and groups switch, what is refused (./membership.ts), plus lights
   * left alone tonight. Until the first call, everything is refused (unchecked).
   */
  setMembership(m: Membership, alsoRefused: ReadonlyMap<string, string> = new Map()): void {
    this.members = new Map(m.members);
    this.refused = new Map([...m.refused, ...alsoRefused]);
    this.membershipKnown = true;
    for (const [entity, cmd] of [...this.pending])
      if (this.refused.has(cmd.target) || this.refused.has(entity)) this.pending.delete(entity);
  }

  /** Every light a command switches: its own, plus a scene's or group's members. */
  affectedEntities(cmd: Command): string[] {
    return [...new Set([cmd.entity, ...(this.members.get(cmd.target) ?? [])])];
  }

  /** Would a command to this target pass the deny list, roles file and membership? */
  usable(target: string): boolean {
    if (this.denied(target) || !this.allowed.has(target) || this.refused.has(target)) return false;
    if (!this.membershipKnown) return false;
    return (this.members.get(target) ?? []).every((m) => !this.denied(m) && this.limits.has(m));
  }

  // -- internals --------------------------------------------------------------

  private denied(entity: string): boolean {
    return isDenied(entity, this.deny);
  }

  /**
   * Deny list, roles file, membership. Returns every light the command switches
   * (its own entry first), or null (dropped).
   */
  private check(cmd: Command): RoleEntry[] | null {
    const touched = this.affectedEntities(cmd);
    if (this.denied(cmd.target) || touched.some((e) => this.denied(e))) {
      this.drop("denied");
      this.log(`REFUSED a command for ${cmd.target}: ${DENIED_WHY}`);
      return null;
    }
    const entry = this.entries.get(cmd.entity);
    if (!entry || !this.allowed.has(cmd.target) || !this.allowed.has(cmd.entity)) {
      this.drop("unlisted");
      this.warnOnce(
        `unlisted:${cmd.target}`,
        `refused a command for ${cmd.target}: not in the roles file`,
      );
      return null;
    }
    const why = this.refused.get(cmd.target) ?? this.refused.get(cmd.entity);
    if (why) {
      this.drop("refused");
      this.warnOnce(`refused:${cmd.target}:${why}`, `refused a command for ${cmd.target}: ${why}`);
      return null;
    }
    if (!this.membershipKnown) {
      this.drop("unverified");
      this.warnOnce(
        `unverified:${cmd.target}`,
        `refused ${cmd.target}: what it switches hasn't been checked yet`,
      );
      return null;
    }
    const out = [entry];
    for (const m of touched.slice(1)) {
      const e = this.limits.get(m);
      if (!e) {
        this.drop("unlisted");
        this.warnOnce(
          `member:${cmd.target}:${m}`,
          `refused ${cmd.target}: it switches ${m}, not in the roles file`,
        );
        return null;
      }
      out.push(e);
    }
    return out;
  }

  /** The lights a command switches, for limits (no logging, nothing dropped). */
  private affected(cmd: Command): RoleEntry[] {
    return this.affectedEntities(cmd)
      .map((id) => this.limits.get(id))
      .filter((e): e is RoleEntry => !!e);
  }

  private warnOnce(key: string, line: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.log(line);
  }

  /** No-flash: steady changes never snap. */
  private soften(cmd: Command): Command {
    if (!this.noFlash || cmd.domain !== "light") return cmd;
    const t = cmd.data.transition ?? 0;
    return t >= 1 ? cmd : { ...cmd, data: { ...cmd.data, transition: 1 } };
  }

  private blocked(
    hit: readonly RoleEntry[],
    now: number,
    ctx: GateContext,
    steady: boolean,
  ): DropReason | null {
    if (!ctx.haReady) return "ha_unavailable";
    for (const e of hit) {
      if (ctx.busy(e.entity)) return "light_busy";
      if (steady) {
        const last = this.lastSteadyAt.get(e.entity);
        if (last !== undefined && now - last < e.minIntervalMs) return "light_rate";
      }
      if ((this.sentAt.get(e.entity)?.length ?? 0) >= e.maxPerMinute) return "light_rate";
    }
    if (this.globalSent.length >= this.globalPerMinute) return "global_rate";
    if (this.globalSent.filter((t) => t > now - SECOND).length >= this.globalPerSecond)
      return "global_rate";
    return null;
  }

  /** One call: every light it switches takes it against its own limit; the budget once. */
  private record(hit: readonly RoleEntry[], now: number, steady: boolean): void {
    for (const e of hit) {
      const list = this.sentAt.get(e.entity) ?? [];
      list.push(now);
      this.sentAt.set(e.entity, list);
      if (steady) this.lastSteadyAt.set(e.entity, now);
    }
    this.globalSent.push(now);
    this.counters.sent++;
  }

  private prune(now: number): void {
    for (const [k, list] of this.sentAt) {
      const kept = list.filter((t) => t > now - MINUTE);
      if (kept.length) this.sentAt.set(k, kept);
      else this.sentAt.delete(k);
    }
    this.globalSent = this.globalSent.filter((t) => t > now - MINUTE);
    this.flashOns = this.flashOns.filter((t) => t > now - SECOND);
    // Off frames of cancelled cues never arrive to clear their keys.
    if (this.droppedFlashes.size > 500) this.droppedFlashes.clear();
  }

  private dropAll(frame: Frame, why: DropReason): Command[] {
    for (const cmd of frame.commands) {
      // The deny list and roles file still get their say (and their log line).
      if (this.check(cmd)) this.drop(why);
    }
    return [];
  }

  private drop(why: DropReason): void {
    this.counters.dropped[why] = (this.counters.dropped[why] ?? 0) + 1;
  }
}
