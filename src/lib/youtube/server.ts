/**
 * Real dependencies for the YouTube route handlers, built once per server process so the
 * quota guard's pause state (after Google's quotaExceeded) survives between requests.
 * Server-only: reads the secret key and the YouTube key.
 */
import "server-only";
import { getAdminClient, verifyAccessToken } from "../supabase/admin";
import { serverEnv } from "../env.server";
import { createYouTubeClient } from "./api";
import { ROUTE_UNITS_STOP, SEARCH_BUCKET_STOP } from "./budget";
import type { RouteDeps } from "./handlers";
import { SupabaseCatalogueStore } from "./supabase-store";
import { QuotaGuard } from "./sync";

let deps: RouteDeps | undefined;

export function getRouteDeps(): RouteDeps {
  if (deps) return deps;
  const db = getAdminClient();
  const store = db ? new SupabaseCatalogueStore(db) : null;
  const key = serverEnv.YOUTUBE_API_KEY;
  let youtube: RouteDeps["youtube"] = null;
  if (store && key) {
    // Same api_usage counter as the worker and admin, but guest routes stop at a lower day
    // total (6,000 of 9,000) so the worker and admin imports always keep headroom. Live
    // search stops at 90 of Google's 100 a day.
    const guard = new QuotaGuard({
      store,
      budgets: { units: ROUTE_UNITS_STOP, search: SEARCH_BUCKET_STOP },
    });
    youtube = {
      api: createYouTubeClient({
        apiKey: key,
        beforeAttempt: guard.beforeAttempt,
        maxRetries: 1,
        timeoutMs: 8000,
      }),
      guard,
    };
  }
  deps = {
    store,
    verifyToken: db ? (token) => verifyAccessToken(db, token) : null,
    youtube,
    // One line per failure, never a request URL or key (messages are scrubbed in api.ts).
    log: (line) => console.error(`[api/youtube] ${line}`),
  };
  return deps;
}
