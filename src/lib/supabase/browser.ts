/**
 * The browser's Supabase client (publishable key; RLS and the RPCs' own checks
 * are what protect data) and the device's anonymous session.
 *
 * Decision 1 (docs/ARCHITECTURE.md): every device signs in anonymously once;
 * `auth.uid()` is the device identity. The session lives in localStorage under
 * one key, so a refresh, a new tab or a dropped connection keeps the same
 * identity, and auth-js refreshes the token in the background.
 *
 * Only the room client (src/lib/room/supabase-client.ts) imports this. UI code
 * never talks to Supabase directly.
 */
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { publicEnv } from "../env";
import { fromAuthError } from "../room/supabase-errors";
import { RoomError } from "../room/types";

/** Every Supabase HTTP call (PostgREST, Auth) gives up after this long. */
export const REQUEST_TIMEOUT_MS = 15_000;

const STORAGE_KEY = "encore-auth";

/**
 * fetch with a deadline. Built on AbortController + setTimeout rather than
 * AbortSignal.timeout/any, which older TV browsers lack. A caller's own signal
 * still aborts the request.
 */
export function fetchWithTimeout(
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  base: typeof fetch = (...args) => fetch(...args),
): typeof fetch {
  return (input, init) => {
    const controller = new AbortController();
    const outer = init?.signal;
    const onAbort = () => controller.abort(outer?.reason);
    if (outer) {
      if (outer.aborted) controller.abort(outer.reason);
      else outer.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(new DOMException("request timed out", "TimeoutError")),
      timeoutMs,
    );
    return base(input, { ...init, signal: controller.signal }).finally(() => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    });
  };
}

export interface EncoreClientOptions {
  /** Keep the session in storage (browser: localStorage). Tests pass false. */
  persistSession?: boolean;
  autoRefreshToken?: boolean;
  /** Defaults to localStorage in a browser (auth-js falls back to memory when it is unusable). */
  storage?: {
    getItem(key: string): string | null | Promise<string | null>;
    setItem(key: string, value: string): void | Promise<void>;
    removeItem(key: string): void | Promise<void>;
  };
  timeoutMs?: number;
}

/** Builds a Supabase client configured the way Encore's devices use it. Also used by the integration tests. */
export function createEncoreSupabaseClient(
  url: string,
  publishableKey: string,
  options: EncoreClientOptions = {},
): SupabaseClient {
  return createClient(url, publishableKey, {
    auth: {
      persistSession: options.persistSession ?? true,
      autoRefreshToken: options.autoRefreshToken ?? true,
      detectSessionInUrl: false,
      storageKey: STORAGE_KEY,
      ...(options.storage ? { storage: options.storage } : {}),
    },
    global: { fetch: fetchWithTimeout(options.timeoutMs) },
  });
}

let browserClient: SupabaseClient | null = null;

/** The one browser client. Rejects (throws) with RoomError("not_configured") when the env is missing. */
export function getBrowserSupabase(): SupabaseClient {
  if (browserClient) return browserClient;
  const url = publicEnv.NEXT_PUBLIC_SUPABASE_URL;
  const key = publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    throw new RoomError(
      "not_configured",
      "NEXT_PUBLIC_SUPABASE_URL or _PUBLISHABLE_KEY is not set",
    );
  }
  browserClient = createEncoreSupabaseClient(url, key);
  return browserClient;
}

/**
 * Returns `ensureSession()` for a client: the stored session if there is one
 * (auth-js refreshes it when expired), otherwise one anonymous sign-in.
 * Concurrent calls share one attempt, so a page that opens a room and runs a
 * search at once signs in once, not twice. A failed attempt is not cached:
 * the next call tries again.
 *
 * Rejects with RoomError: `not_configured` when the project has anonymous
 * sign-ins turned off, `network` when Auth can't be reached, else `unknown`.
 */
export function createSessionKeeper(supabase: SupabaseClient): () => Promise<Session> {
  let pending: Promise<Session> | null = null;
  const attempt = async (): Promise<Session> => {
    const current = await supabase.auth.getSession();
    if (current.error) throw fromAuthError(current.error);
    if (current.data.session) return current.data.session;
    const signedIn = await supabase.auth.signInAnonymously();
    if (signedIn.error || !signedIn.data.session) throw fromAuthError(signedIn.error);
    return signedIn.data.session;
  };
  return () => {
    pending ??= attempt()
      .catch((e: unknown) => {
        throw e instanceof RoomError ? e : fromAuthError(e as { message: string });
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

let browserKeeper: (() => Promise<Session>) | null = null;

/** The browser device's session: signs in anonymously the first time on this device. */
export function ensureSession(): Promise<Session> {
  try {
    browserKeeper ??= createSessionKeeper(getBrowserSupabase());
  } catch (e) {
    return Promise.reject(e);
  }
  return browserKeeper();
}
