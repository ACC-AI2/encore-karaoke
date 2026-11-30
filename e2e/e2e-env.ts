import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { ADMIN_PASSWORD } from "./admin-auth";
import { DEV_PORT } from "./home-address";

/**
 * What the e2e tests know about the dev server they drive, in one place:
 *
 * - LOCALHOST: the dev server by name, http://localhost:<ENCORE_PORT> (as the TV is opened:
 *   by name); ORIGIN: E2E_ORIGIN when set, else LOCALHOST (for the specs that can run at
 *   another name); LOOPBACK: the same server at 127.0.0.1, a number address.
 * - env: .env.local (if there is one) under the process environment, which is what the
 *   dev server reads. Never print its values.
 * - Why a spec that needs the admin area or the database is skipped, so a fresh clone
 *   with no .env.local runs everything else and skips these with a reason.
 */
export const LOCALHOST = `http://localhost:${DEV_PORT}`;
export const ORIGIN = process.env.E2E_ORIGIN ?? LOCALHOST;
export const LOOPBACK = `http://127.0.0.1:${DEV_PORT}`;

function envFile(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(join(__dirname, "..", ".env.local"), "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* no .env.local (a fresh clone, CI) */
  }
  return out;
}

export const env: Record<string, string | undefined> = { ...envFile(), ...process.env };

/** The Supabase admin client (service role), or null without the URL and secret key. */
export function adminDb(): SupabaseClient | null {
  return env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SECRET_KEY
    ? createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;
}

/** Why the database specs can't run here, or null. */
export const NO_DATABASE: string | null =
  env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SECRET_KEY
    ? null
    : "needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY in .env.local";

/**
 * Why the admin specs can't sign in here, or null: the admin area is off without
 * ENCORE_ADMIN_SESSION_SECRET, and admin / admin opens only the Account page, so they
 * need the dev server's own password (E2E_ADMIN_PASSWORD or .data/e2e-admin.json).
 */
export const NO_ADMIN: string | null = !env.ENCORE_ADMIN_SESSION_SECRET?.trim()
  ? "the admin area is off: ENCORE_ADMIN_SESSION_SECRET isn't set in .env.local"
  : ADMIN_PASSWORD === "admin"
    ? "needs the dev server's admin password (E2E_ADMIN_PASSWORD, or .data/e2e-admin.json): `pnpm admin:password --dev`"
    : null;
