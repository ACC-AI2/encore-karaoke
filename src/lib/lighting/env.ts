/**
 * The bridge's settings, from the environment (.env.local; names in
 * .env.example). Validated here; a bad value names the variable, never its value.
 *
 *   ENCORE_HA_URL                       default http://127.0.0.1:8123
 *   ENCORE_HA_TOKEN                     long-lived token of a dedicated, non-admin HA user
 *   ENCORE_HA_TIMEOUT_MS                per call, default 6000
 *   ENCORE_LIGHTS_FILE                  roles file, default bridge/lights.json
 *   ENCORE_LIGHTS_STATE_FILE            the "before" snapshot, default bridge/state.json
 *   ENCORE_LIGHTS_NO_FLASH              default on; 0/false/off allows flashes (max 3 a second)
 *   ENCORE_LIGHTS_DRY_RUN               1: log the calls instead of making them
 *   ENCORE_LIGHTS_ROOMS                 trusted (default; "auto" means the same) | any (testing
 *                                       only: a stranger's room could drive the lights)
 *   ENCORE_LIGHTS_INTERSTITIAL_SECONDS  the TV's interstitial, default 8
 *   ENCORE_TZ                           the household's time zone for New Year's
 *                                       midnight (the TV's clock), default the server's
 */
import { resolve } from "node:path";
import { z } from "zod";
import type { RoomsMode } from "./room-pick";
import { isTimeZone, systemTimeZone } from "../time-zone";

const blank = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const flag = (fallback: boolean) =>
  z.preprocess(
    blank,
    z
      .enum(["1", "0", "true", "false", "on", "off", "yes", "no"], {
        message: "use 1/0, true/false, on/off or yes/no",
      })
      .optional()
      .transform((v) => (v === undefined ? fallback : ["1", "true", "on", "yes"].includes(v))),
  );

const schema = z.object({
  ENCORE_HA_URL: z.preprocess(
    blank,
    z
      .url({ protocol: /^https?$/ })
      .default("http://127.0.0.1:8123")
      .transform((u) => u.replace(/\/+$/, "")),
  ),
  ENCORE_HA_TOKEN: z.preprocess(blank, z.string().trim().min(20).optional()),
  ENCORE_HA_TIMEOUT_MS: z.preprocess(
    blank,
    z.coerce.number().int().min(500).max(30_000).default(6000),
  ),
  ENCORE_LIGHTS_FILE: z.preprocess(blank, z.string().optional()),
  ENCORE_LIGHTS_STATE_FILE: z.preprocess(blank, z.string().optional()),
  ENCORE_LIGHTS_NO_FLASH: flag(true),
  ENCORE_LIGHTS_DRY_RUN: flag(false),
  ENCORE_LIGHTS_ROOMS: z.preprocess(
    (v) => (blank(v) === "auto" ? "trusted" : blank(v)),
    z.enum(["trusted", "any"]).default("trusted"),
  ),
  ENCORE_LIGHTS_INTERSTITIAL_SECONDS: z.preprocess(
    blank,
    z.coerce.number().min(0).max(120).default(8),
  ),
  ENCORE_TZ: z.preprocess(
    blank,
    z
      .string()
      .default(() => systemTimeZone())
      .refine(isTimeZone, "not a time zone"),
  ),
});

export interface BridgeEnv {
  haUrl: string;
  haToken: string | null;
  haTimeoutMs: number;
  lightsFile: string;
  stateFile: string;
  noFlash: boolean;
  dryRun: boolean;
  rooms: RoomsMode;
  interstitialMs: number;
  tz: string;
}

/** Relative file paths are resolved against `rootDir` (the repo). */
export function parseBridgeEnv(
  source: Record<string, string | undefined>,
  rootDir: string,
): BridgeEnv {
  const r = schema.safeParse(source);
  if (!r.success) {
    const names = [...new Set(r.error.issues.map((i) => i.path.join(".")))];
    throw new Error(
      `Invalid bridge environment variable(s): ${names.join(", ")}. See .env.example.`,
    );
  }
  const e = r.data;
  return {
    haUrl: e.ENCORE_HA_URL,
    haToken: e.ENCORE_HA_TOKEN ?? null,
    haTimeoutMs: e.ENCORE_HA_TIMEOUT_MS,
    lightsFile: resolve(rootDir, e.ENCORE_LIGHTS_FILE ?? "bridge/lights.json"),
    stateFile: resolve(rootDir, e.ENCORE_LIGHTS_STATE_FILE ?? "bridge/state.json"),
    noFlash: e.ENCORE_LIGHTS_NO_FLASH,
    dryRun: e.ENCORE_LIGHTS_DRY_RUN,
    rooms: e.ENCORE_LIGHTS_ROOMS,
    interstitialMs: Math.round(e.ENCORE_LIGHTS_INTERSTITIAL_SECONDS * 1000),
    tz: e.ENCORE_TZ,
  };
}
