/**
 * The admin area's YouTube client: the shared Data API client behind the same quota
 * guard and `api_usage` counter as the worker and the routes, with the shared
 * daily budget (sync.ts DEFAULT_BUDGETS.units: ENCORE_UNITS_BUDGET, default 9,000).
 * Built once per server process. Server-only.
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { serverEnv } from "../env.server";
import { createYouTubeClient, type YouTubeClient } from "../youtube/api";
import { SupabaseCatalogueStore } from "../youtube/supabase-store";
import { DEFAULT_BUDGETS, QuotaGuard } from "../youtube/sync";
import { AdminActionError } from "./action";

export const ADMIN_UNITS_BUDGET = DEFAULT_BUDGETS.units;

let cached: { db: SupabaseClient; api: YouTubeClient; guard: QuotaGuard } | null = null;

export function adminYouTube(db: SupabaseClient): { api: YouTubeClient; guard: QuotaGuard } {
  if (cached && cached.db === db) return cached;
  const key = serverEnv.YOUTUBE_API_KEY;
  if (!key)
    throw new AdminActionError(
      "This needs a YouTube API key (optional): set YOUTUBE_API_KEY in .env.local and restart Encore.",
    );
  const guard = new QuotaGuard({
    store: new SupabaseCatalogueStore(db),
    budgets: { units: ADMIN_UNITS_BUDGET, search: 0 }, // the admin area never searches
  });
  const api = createYouTubeClient({
    apiKey: key,
    beforeAttempt: guard.beforeAttempt,
    maxRetries: 1,
    timeoutMs: 10_000,
  });
  cached = { db, api, guard };
  return cached;
}
