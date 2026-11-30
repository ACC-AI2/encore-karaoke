/**
 * Home Assistant REST, the only route to the lights (no direct Govee or Hue calls).
 *
 *   POST {url}/api/services/<domain>/<service>   Authorization: Bearer <token>
 *   GET  {url}/api/states[/<entity_id>]
 *   GET  {url}/api/                              ("API running.")
 *
 * Every call has a deadline (default 6 s: a Govee cloud light can take a
 * couple of seconds to answer). Failures become HaError with a kind the
 * bridge's health tracker understands. The token never appears in an error.
 */
import type { HaState } from "./snapshot";
import type { Command } from "./types";

export type HaErrorKind =
  | "unauthorized" // 401/403: token missing, wrong or revoked
  | "server" // 5xx
  | "timeout"
  | "network" // refused, reset, DNS
  | "bad_request" // 400: HA refused this call (e.g. a colour the light can't take)
  | "not_found"; // 404

export class HaError extends Error {
  readonly kind: HaErrorKind;
  readonly status?: number;

  constructor(kind: HaErrorKind, message: string, status?: number) {
    super(message);
    this.name = "HaError";
    this.kind = kind;
    this.status = status;
  }
}

/** Kinds that say Home Assistant itself is unwell, not just this one call. */
export const isOutage = (kind: HaErrorKind) =>
  kind === "unauthorized" || kind === "server" || kind === "timeout" || kind === "network";

export interface HaClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** What the bridge needs from Home Assistant. A dry run swaps in a logger. */
export interface HaSink {
  call(cmd: Command): Promise<void>;
}

export interface HaReader {
  getState(entityId: string): Promise<HaState | null>;
  listStates(): Promise<HaState[]>;
}

export type HaClient = HaSink & HaReader & { ping(): Promise<void> };

export function serviceBody(cmd: Command): Record<string, unknown> {
  return { entity_id: cmd.target, ...cmd.data };
}

export function createHaClient(opts: HaClientOptions): HaClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 6000;
  const doFetch = opts.fetch ?? fetch;

  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        signal,
        headers: {
          Authorization: `Bearer ${opts.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new HaError("timeout", `no answer in ${timeoutMs} ms`);
      const cause = (e as { cause?: { code?: string } })?.cause?.code;
      throw new HaError("network", cause ?? (e instanceof Error ? e.message : String(e)));
    }
    let text = "";
    try {
      text = await res.text();
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        throw new HaError("timeout", `no answer in ${timeoutMs} ms`);
      throw new HaError("network", "connection dropped mid-answer");
    }
    if (res.status === 401 || res.status === 403)
      throw new HaError("unauthorized", `HTTP ${res.status}: token refused`, res.status);
    if (res.status === 404) throw new HaError("not_found", `HTTP 404 ${path}`, 404);
    if (res.status >= 500) throw new HaError("server", `HTTP ${res.status}`, res.status);
    if (res.status >= 400)
      throw new HaError("bad_request", `HTTP ${res.status}: ${text.slice(0, 200)}`, res.status);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  return {
    async call(cmd) {
      await request("POST", `/api/services/${cmd.domain}/${cmd.service}`, serviceBody(cmd));
    },
    async getState(entityId) {
      try {
        return (await request("GET", `/api/states/${encodeURIComponent(entityId)}`)) as HaState;
      } catch (e) {
        if (e instanceof HaError && e.kind === "not_found") return null;
        throw e;
      }
    },
    async listStates() {
      const v = await request("GET", "/api/states");
      if (!Array.isArray(v)) throw new HaError("server", "GET /api/states did not return a list");
      return v as HaState[];
    },
    async ping() {
      await request("GET", "/api/");
    },
  };
}

/**
 * Is Home Assistant usable, and when to try again. One log line per change of
 * state (up -> down -> up), never one per failed call.
 *
 *   down          timeouts, refused connections, 5xx: back off 2 s, 4 s, ... 60 s
 *   unauthorized  401/403: back off 5 minutes (a new token needs a restart anyway)
 *
 * While not up, one probe at a time is let through when the backoff runs out.
 */
export class HaHealth {
  state: "unknown" | "up" | "down" | "unauthorized" = "unknown";
  private failures = 0;
  private retryAt = 0;
  private probing = false;

  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.log = log;
  }

  canSend(now: number): boolean {
    if (this.state === "up" || this.state === "unknown") return true;
    return !this.probing && now >= this.retryAt;
  }

  /** Call before sending; returns false when the call must wait. */
  begin(now: number): boolean {
    if (!this.canSend(now)) return false;
    if (this.state === "down" || this.state === "unauthorized") this.probing = true;
    return true;
  }

  /** When a send could next go (for the bridge's timer). */
  nextTry(now: number): number | null {
    if (this.state === "up" || this.state === "unknown") return null;
    return Math.max(now, this.retryAt);
  }

  ok(): void {
    this.probing = false;
    this.failures = 0;
    if (this.state !== "up") {
      if (this.state === "down" || this.state === "unauthorized")
        this.log("Home Assistant is back");
      this.state = "up";
    }
  }

  fail(err: HaError, now: number): void {
    this.probing = false;
    if (!isOutage(err.kind)) {
      // HA answered: it is up, the call was just refused.
      this.ok();
      return;
    }
    this.failures++;
    const next = err.kind === "unauthorized" ? "unauthorized" : "down";
    const wait =
      next === "unauthorized"
        ? 5 * 60_000
        : Math.min(60_000, 2000 * 2 ** Math.min(this.failures - 1, 5));
    this.retryAt = now + wait;
    if (this.state !== next) {
      this.log(
        next === "unauthorized"
          ? `Home Assistant refused the token (${err.message}); lights paused, retrying every 5 min. Check ENCORE_HA_TOKEN.`
          : `Home Assistant unreachable (${err.kind}: ${err.message}); lights paused, retrying with backoff up to 60 s`,
      );
      this.state = next;
    }
  }
}
