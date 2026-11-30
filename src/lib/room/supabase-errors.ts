/**
 * Supabase failures -> RoomError, for the Supabase room client.
 *
 * Three sources:
 *   - PostgREST errors from an RPC: the SQL raises with MESSAGE exactly a
 *     RoomErrorCode (supabase/README.md, "Who may call what").
 *   - `{ ok: false, error }` result documents from the code-taking RPCs
 *     (join_room, claim_host, claim_tv, peek_room), which return instead of
 *     raising so the rate limiter's miss record commits.
 *   - Supabase Auth errors from the anonymous sign-in.
 *
 * Anything unrecognised becomes `unknown`, keeping the original text in the
 * error's message for logs. The UI never shows `message` (errors.ts maps the
 * code to its own words), so nothing from the server reaches the screen.
 */
import { RoomError, type RoomErrorCode } from "./types";

const ROOM_ERROR_CODES = [
  "not_configured",
  "room_not_found",
  "room_ended",
  "room_locked",
  "room_full",
  "queue_full",
  "not_joined",
  "removed",
  "not_allowed",
  "bad_host_key",
  "too_many_attempts",
  "too_many_rooms",
  "invalid_name",
  "invalid_profile",
  "song_not_found",
  "not_embeddable",
  "media_unavailable",
  "tv_not_trusted",
  "already_queued",
  "too_fast",
  "rating_closed",
  "too_many_reports",
  "quota_exhausted",
  "youtube_unavailable",
  "network",
  "unknown",
] as const satisfies readonly RoomErrorCode[];

// Compile-time check that the list above names every RoomErrorCode.
type MissingCode = Exclude<RoomErrorCode, (typeof ROOM_ERROR_CODES)[number]>;
const exhaustive: [MissingCode] extends [never] ? true : MissingCode = true;
void exhaustive;

const CODE_SET: ReadonlySet<string> = new Set(ROOM_ERROR_CODES);

export function isRoomErrorCode(value: unknown): value is RoomErrorCode {
  return typeof value === "string" && CODE_SET.has(value);
}

/** The error half of a postgrest-js response. */
export interface PostgrestLikeError {
  message: string;
  code?: string | null;
  details?: string | null;
  hint?: string | null;
}

/** HTTP statuses that mean "the server or the path to it is having trouble", not "you asked wrongly". */
const UNREACHABLE_STATUSES = new Set([0, 408, 502, 503, 504, 520, 521, 522, 523, 524]);

/** postgrest-js turns a rejected fetch into `{ message: "<Name>: <message>", code: "", status: 0 }`. */
const FETCH_FAILURE = /^(FetchError|TypeError|AbortError|TimeoutError|NetworkError)\b/;

/**
 * A PostgREST error -> RoomError.
 *
 * `status` is the HTTP status postgrest-js reports (0 when the request never
 * got an answer). Pass it when you have it: it is what tells a dropped
 * connection from a server-side error.
 */
export function fromPostgrestError(error: PostgrestLikeError, status?: number): RoomError {
  const message = error.message ?? "";
  if (isRoomErrorCode(message)) {
    return new RoomError(message, error.details ? `${message}: ${error.details}` : message);
  }
  if ((status !== undefined && UNREACHABLE_STATUSES.has(status)) || FETCH_FAILURE.test(message)) {
    return new RoomError("network", message || `HTTP ${status}`);
  }
  // 42501: permission denied. Only reachable with no session (anon may execute
  // no RPC) or a missing grant; either way this device may not do it.
  if (error.code === "42501") return new RoomError("not_allowed", message);
  const tag = error.code ? ` [${error.code}]` : "";
  return new RoomError("unknown", `${message}${tag}`);
}

/** A `{ ok: false, error }` document from join_room, claim_host, claim_tv or peek_room. */
export function fromRefusal(error: unknown): RoomError {
  if (isRoomErrorCode(error)) return new RoomError(error);
  return new RoomError("unknown", `unexpected refusal: ${String(error)}`);
}

/** The error half of an auth-js response. */
export interface AuthLikeError {
  name?: string;
  message: string;
  status?: number;
  code?: string;
}

/** A Supabase Auth failure (sign-in, session refresh) -> RoomError. */
export function fromAuthError(error: AuthLikeError | null | undefined): RoomError {
  if (!error) return new RoomError("unknown", "sign-in returned no session");
  if (error.code === "anonymous_provider_disabled") {
    return new RoomError(
      "not_configured",
      "Anonymous sign-ins are disabled in the Supabase project (Authentication > Sign In / Providers)",
    );
  }
  // auth-js: AuthRetryableFetchError when fetch rejects or a 5xx/gateway status comes back.
  if (
    error.name === "AuthRetryableFetchError" ||
    (error.status !== undefined && UNREACHABLE_STATUSES.has(error.status)) ||
    FETCH_FAILURE.test(error.message ?? "")
  ) {
    return new RoomError("network", error.message);
  }
  const tag = error.code ? ` [${error.code}]` : "";
  return new RoomError("unknown", `auth: ${error.message}${tag}`);
}

/** A rejected `fetch()` (offline, DNS, reset, our timeout) -> RoomError("network"). */
export function fromFetchRejection(error: unknown): RoomError {
  if (error instanceof RoomError) return error;
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return new RoomError("network", text);
}

/** Anything else thrown (most likely a bug) -> RoomError("unknown"). RoomErrors pass through. */
export function fromThrown(error: unknown): RoomError {
  if (error instanceof RoomError) return error;
  return new RoomError("unknown", error instanceof Error ? error.message : String(error));
}

/** The `{ error: { code, message } }` body of a failed /api/* call -> RoomError. */
export function fromApiError(status: number, body: unknown): RoomError {
  const err =
    typeof body === "object" && body !== null && "error" in body
      ? (body as { error: unknown }).error
      : null;
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code: unknown }).code
      : null;
  const message =
    typeof err === "object" && err !== null && "message" in err
      ? String((err as { message: unknown }).message)
      : `HTTP ${status}`;
  if (isRoomErrorCode(code)) return new RoomError(code, message);
  if (UNREACHABLE_STATUSES.has(status)) return new RoomError("network", message);
  return new RoomError("unknown", `HTTP ${status}: ${message}`);
}
