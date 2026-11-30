/**
 * Server-only Supabase client with the secret key (service_role: bypasses RLS).
 * Used by the YouTube route handlers and the catalogue worker; never import it from
 * client code (`server-only` fails the build if you do). The worker runs plain Node
 * with `--conditions=react-server`, which makes `server-only` a no-op there.
 */
import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { publicEnv } from "../env";
import { serverEnv } from "../env.server";

let cached: SupabaseClient | null | undefined;

/** The admin client, or null when the URL or secret key isn't configured. */
export function getAdminClient(): SupabaseClient | null {
  if (cached !== undefined) return cached;
  const url = publicEnv.NEXT_PUBLIC_SUPABASE_URL;
  const key = serverEnv.SUPABASE_SECRET_KEY;
  cached = url && key ? createAdminClient(url, key) : null;
  return cached;
}

export function createAdminClient(url: string, secretKey: string): SupabaseClient {
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "x-client-info": "encore-server" } },
  });
}

/**
 * Verify a user's access token; returns the user id or null.
 *
 * `auth.getClaims` checks the signature locally against the project's published JWKS
 * (fetched once, then cached) and rejects expired tokens, so a request costs no Auth
 * round trip. The project signs with an asymmetric key (ES256, with a `kid`; checked
 * 2026-11-28); for a symmetric (HS256) token getClaims falls back to a getUser() call,
 * so it stays correct if the signing key ever changes. Trade-off: a token from a session
 * that was signed out stays valid until it expires (at most 1 hour by default). The
 * routes also check live-room membership in the database on every call.
 */
export async function verifyAccessToken(
  client: SupabaseClient,
  token: string,
): Promise<string | null> {
  const { data, error } = await client.auth.getClaims(token);
  if (error || !data?.claims) return null;
  const { sub, role } = data.claims as { sub?: unknown; role?: unknown };
  if (typeof sub !== "string" || !sub || role !== "authenticated") return null;
  return sub;
}
