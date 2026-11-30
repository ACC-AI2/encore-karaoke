/**
 * In-memory limiter for admin sign-in attempts. One Next server process on the server,
 * so memory is enough; a restart forgets, which is acceptable for one owner.
 *
 * - Per address: `perIp` failed attempts in `windowMs`, then that address is refused
 *   until the oldest failure leaves the window.
 * - Global: `global` failures in the window from requests that use it (those through
 *   the public tunnel, see ./origin.ts), then every such request is refused. Direct
 *   LAN/Tailscale requests neither count toward it nor are refused by it, so a flood
 *   from the internet can't lock the owner out at home.
 * Callers use reserve(): it checks and counts the attempt in one synchronous step,
 * BEFORE the (slow, awaited) password check, so a burst of concurrent attempts can't all
 * pass the check before any of them is counted. A reservation that turns out right is
 * released; a wrong one stays as a failure. Refused attempts aren't counted, and the
 * password isn't even compared while refused.
 */

export interface LimiterOptions {
  perIp?: number;
  global?: number;
  windowMs?: number;
  /** Most IPs tracked at once; the stalest are dropped past this. */
  maxKeys?: number;
  now?: () => number;
}

export type LimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

export type Reservation =
  { allowed: true; release(): void } | { allowed: false; retryAfterMs: number };

export class AttemptLimiter {
  readonly perIp: number;
  readonly global: number;
  readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly byIp = new Map<string, number[]>();
  private all: number[] = [];

  constructor(opts: LimiterOptions = {}) {
    this.perIp = opts.perIp ?? 5;
    this.global = opts.global ?? 30;
    this.windowMs = opts.windowMs ?? 15 * 60_000;
    this.maxKeys = opts.maxKeys ?? 1000;
    this.now = opts.now ?? Date.now;
  }

  private prune(list: number[], t: number): number[] {
    const from = t - this.windowMs;
    let i = 0;
    while (i < list.length && list[i] <= from) i++;
    return i ? list.slice(i) : list;
  }

  check(ip: string, opts: { global: boolean }): LimitDecision {
    const t = this.now();
    this.all = this.prune(this.all, t);
    const mine = this.prune(this.byIp.get(ip) ?? [], t);
    if (mine.length) this.byIp.set(ip, mine);
    else this.byIp.delete(ip);
    if (mine.length >= this.perIp)
      return { allowed: false, retryAfterMs: mine[0] + this.windowMs - t };
    if (opts.global && this.all.length >= this.global)
      return { allowed: false, retryAfterMs: this.all[0] + this.windowMs - t };
    return { allowed: true };
  }

  fail(ip: string, opts: { global: boolean }): void {
    const t = this.now();
    if (opts.global) this.all = [...this.prune(this.all, t), t];
    const mine = [...this.prune(this.byIp.get(ip) ?? [], t), t];
    this.byIp.delete(ip);
    this.byIp.set(ip, mine); // re-insert: Map order is staleness order
    while (this.byIp.size > this.maxKeys) {
      const oldest = this.byIp.keys().next().value;
      if (oldest === undefined) break;
      this.byIp.delete(oldest);
    }
  }

  /**
   * Check and, if allowed, count this attempt now (as a failure, until released). All in one
   * synchronous step: nothing can run between the check and the count.
   */
  reserve(ip: string, opts: { global: boolean }): Reservation {
    const gate = this.check(ip, opts);
    if (!gate.allowed) return gate;
    this.fail(ip, opts);
    const t = this.byIp.get(ip)!.at(-1)!;
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        const mine = this.byIp.get(ip);
        const i = mine?.lastIndexOf(t) ?? -1;
        if (mine && i >= 0) {
          mine.splice(i, 1);
          if (!mine.length) this.byIp.delete(ip);
        }
        if (opts.global) {
          const j = this.all.lastIndexOf(t);
          if (j >= 0) this.all = [...this.all.slice(0, j), ...this.all.slice(j + 1)];
        }
      },
    };
  }

  /** Forget this key's failures (the caller's own bucket only). */
  succeed(ip: string): void {
    this.byIp.delete(ip);
  }
}
