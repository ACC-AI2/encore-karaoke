/**
 * Real dependencies for the library media routes (./media-handlers.ts), built once per
 * server process so the ticket limiter and the file cache survive between requests.
 * Server-only: reads the secret key and ENCORE_MEDIA_SECRET.
 *
 * Environment (names in .env.example):
 *   ENCORE_MEDIA_SECRET    signs media tokens; at least 32 characters, or media is off
 *   ENCORE_LIBRARY_DIR     the library folder (default ~/encore-library); read only
 *   ENCORE_LIBRARY_CACHE   extracted zips (default ~/.cache/encore/library)
 *   ENCORE_MEDIA_HOSTS     host:port names media is served on (./media-network.ts)
 *   ENCORE_MEDIA_ALLOW_INTERNET  1/true/yes/on: also serve requests through the public
 *                          tunnel (a trusted screen is still required)
 */
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AttemptLimiter } from "../admin/limiter";
import { isRoomErrorCode } from "../room/supabase-errors";
import { getAdminClient, verifyAccessToken } from "../supabase/admin";
import { libraryRoots } from "./roots";
import { mediaNetworkConfig } from "./media-network";
import { screenTrust } from "./trusted-screens";
import {
  cachedLookup,
  SCREEN_READS_PER_HOUR,
  StreamGuard,
  TICKETS_PER_HOUR,
  type GateAnswer,
  type LibraryFileRef,
  type MediaDeps,
} from "./media-handlers";

const DB_TIMEOUT_MS = 5_000;

async function gate(db: SupabaseClient, userId: string, itemId: string): Promise<GateAnswer> {
  const { data, error } = await db
    .rpc("media_item_for_tv", { p_user: userId, p_item_id: itemId })
    .abortSignal(AbortSignal.timeout(DB_TIMEOUT_MS));
  if (error) {
    if (isRoomErrorCode(error.message)) return { refused: error.message };
    throw new Error(`media_item_for_tv: ${error.message}`);
  }
  if (typeof data !== "string") throw new Error("media_item_for_tv: unexpected answer");
  return { songId: data };
}

async function firstOkFile(db: SupabaseClient, songId: string): Promise<LibraryFileRef | null> {
  const { data, error } = await db
    .from("library_files")
    .select("container, audio_path, cdg_path")
    .eq("video_id", songId)
    .eq("status", "ok")
    // The same lyrics with different audio at two paths: always the first one found.
    .order("created_at")
    .order("id")
    .limit(1)
    .abortSignal(AbortSignal.timeout(DB_TIMEOUT_MS))
    .maybeSingle();
  if (error) throw new Error(`library_files: ${error.message}`);
  if (!data) return null;
  const row = data as { container: unknown; audio_path: unknown; cdg_path: unknown };
  if (
    (row.container !== "pair" && row.container !== "zip") ||
    typeof row.audio_path !== "string" ||
    typeof row.cdg_path !== "string"
  )
    throw new Error("library_files: unexpected row");
  return { container: row.container, audioPath: row.audio_path, cdgPath: row.cdg_path };
}

let deps: MediaDeps | undefined;

export function getMediaDeps(): MediaDeps {
  if (deps) return deps;
  const db = getAdminClient();
  const findFile = db ? cachedLookup((id) => firstOkFile(db, id)) : null;
  deps = {
    secret: process.env.ENCORE_MEDIA_SECRET,
    verifyToken: db ? (token) => verifyAccessToken(db, token) : null,
    mediaItemForTv: db ? (user, item) => gate(db, user, item) : null,
    findFile,
    forgetFile: findFile ? (id) => findFile.forget(id) : undefined,
    screenTrust: db ? (user) => screenTrust(db, user) : null,
    ...libraryRoots(),
    network: mediaNetworkConfig(),
    streams: new StreamGuard({ maxOpen: 32, perToken: 6, idleMs: 30_000 }),
    screenLimiter: new AttemptLimiter({
      perIp: SCREEN_READS_PER_HOUR,
      windowMs: 60 * 60_000,
      global: Number.MAX_SAFE_INTEGER,
      maxKeys: 5000,
    }),
    limiter: new AttemptLimiter({
      perIp: TICKETS_PER_HOUR,
      windowMs: 60 * 60_000,
      global: Number.MAX_SAFE_INTEGER,
      maxKeys: 5000,
    }),
    // One line per failure; never a token (it is a capability) or a key.
    log: (line) => console.error(`[media] ${line}`),
  };
  return deps as MediaDeps;
}
