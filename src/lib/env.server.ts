/**
 * Server-only environment. Importing this from a client component fails the
 * build (via `server-only`), so secrets can't leak into the browser bundle.
 * Public values: import from `./env`.
 */
import "server-only";
import { z } from "zod";
import { formatEnvError, isSupabaseConfigured, optionalString } from "./env";

const serverSchema = z.object({
  SUPABASE_SECRET_KEY: optionalString,
  YOUTUBE_API_KEY: optionalString,
});

export type ServerEnv = z.infer<typeof serverSchema>;

export function parseServerEnv(source: Record<string, string | undefined>): ServerEnv {
  const result = serverSchema.safeParse(source);
  if (!result.success) throw formatEnvError(result.error, "server");
  return result.data;
}

export const serverEnv: ServerEnv = parseServerEnv({
  SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
  YOUTUBE_API_KEY: process.env.YOUTUBE_API_KEY,
});

/** Supabase URL + publishable key + secret key are all set. */
export const isSupabaseAdminConfigured: boolean =
  isSupabaseConfigured && Boolean(serverEnv.SUPABASE_SECRET_KEY);

/** YouTube Data API key is set (search is optional; callers decide the fallback). */
export const isYouTubeConfigured: boolean = Boolean(serverEnv.YOUTUBE_API_KEY);
