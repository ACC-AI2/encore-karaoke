/**
 * Trusted screens (trusted_tv_devices, migration 14): the browsers the household allowed
 * to play its own karaoke files. A screen is its anonymous Supabase user; the admin
 * allows it from that screen's own browser, where the user id comes from verifying the
 * session's access token on the server, never from the client. Service-role client only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export interface TrustedScreen {
  userId: string;
  label: string;
  createdAt: string;
  createdBy: string;
  /** Set when the admin took the permission away (the row is kept). */
  revokedAt: string | null;
  updatedAt: string;
}

const TIMEOUT_MS = 10_000;
type Row = Record<string, unknown>;

const screenFromDb = (r: Row): TrustedScreen => ({
  userId: String(r.user_id),
  label: String(r.label),
  createdAt: String(r.created_at),
  createdBy: String(r.created_by),
  revokedAt: typeof r.revoked_at === "string" ? r.revoked_at : null,
  updatedAt: String(r.updated_at),
});

function check<T>(op: string, r: { data: T; error: { message: string; code?: string } | null }): T {
  if (r.error) {
    const e = new Error(`trusted_tv_devices ${op}: ${r.error.message}`) as Error & {
      code?: string;
    };
    e.code = r.error.code;
    throw e;
  }
  return r.data;
}

/** Labels: trimmed, spaces collapsed, 1-60 characters, no control characters. */
export function cleanLabel(raw: string): string | null {
  const label = (raw ?? "").replace(/\s+/g, " ").trim();
  if (label.length < 1 || label.length > 60 || /\p{Cc}/u.test(label)) return null;
  return label;
}

export async function screenTrust(
  db: SupabaseClient,
  userId: string,
): Promise<{ trusted: boolean; label: string | null }> {
  const data = check(
    "read",
    await db
      .from("trusted_tv_devices")
      .select("label, revoked_at")
      .eq("user_id", userId)
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS))
      .maybeSingle(),
  ) as Row | null;
  if (!data || data.revoked_at) return { trusted: false, label: null };
  return { trusted: true, label: String(data.label) };
}

/** Allow (or allow again) a screen. */
export async function trustScreen(
  db: SupabaseClient,
  userId: string,
  label: string,
  by = "admin",
): Promise<TrustedScreen> {
  const rows = check(
    "upsert",
    await db
      .from("trusted_tv_devices")
      .upsert(
        { user_id: userId, label, created_by: by, revoked_at: null },
        { onConflict: "user_id" },
      )
      .select("*")
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS)),
  ) as Row[];
  return screenFromDb(rows[0]);
}

/** Every screen ever allowed, the allowed ones first, newest first. */
export async function listScreens(db: SupabaseClient): Promise<TrustedScreen[]> {
  const rows = check(
    "list",
    await db
      .from("trusted_tv_devices")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200)
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS)),
  ) as Row[];
  return rows
    .map(screenFromDb)
    .sort((a, b) => Number(a.revokedAt !== null) - Number(b.revokedAt !== null));
}

/** Take a screen's permission away; false if it wasn't allowed. */
export async function revokeScreen(db: SupabaseClient, userId: string): Promise<boolean> {
  const rows = check(
    "revoke",
    await db
      .from("trusted_tv_devices")
      .update({ revoked_at: new Date().toISOString() })
      .eq("user_id", userId)
      .is("revoked_at", null)
      .select("user_id")
      .abortSignal(AbortSignal.timeout(TIMEOUT_MS)),
  ) as Row[];
  return rows.length > 0;
}
