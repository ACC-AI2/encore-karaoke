/**
 * Star a channel and queue its sync. Only the worker CLI calls this
 * (`pnpm worker --add-channel <url>`, on the server with the secret key). There is no HTTP
 * route for it in phase 1: any anonymous device can create a room and be its `tv`, so a
 * room role is not real authority, and starring spends quota and changes everyone's
 * catalogue. It returns as a route in phase 2, behind household members.
 */
import type { YouTubeClient } from "./api";
import { resolveChannel, type CatalogueStore, type SyncStatus } from "./sync";
import type { Language } from "../room/types";

export interface StarredChannel {
  channelId: string;
  title: string | null;
  handle: string | null;
  thumbnailUrl: string | null;
  starred: boolean;
  sync: { status: SyncStatus; videosSeen: number };
}

export async function starChannel(
  store: CatalogueStore,
  api: YouTubeClient,
  input: string,
  opts: { language?: Language | null; starred?: boolean } = {},
): Promise<StarredChannel> {
  const c = await resolveChannel(api, input); // 1 unit; throws ChannelNotFound
  const starred = opts.starred ?? true;
  await store.upsertChannel({
    channelId: c.channelId,
    ...(c.title ? { title: c.title } : {}),
    ...(c.handle ? { handle: c.handle } : {}),
    ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
    ...(opts.language !== undefined ? { language: opts.language } : {}),
    starred,
  });
  let state = await store.ensureSyncState(c.channelId, c.uploadsPlaylistId);
  if (state.status === "error") {
    // Adding it again retries a failed sync, resuming from its saved page.
    await store.updateSyncState(c.channelId, { status: "pending", lastError: null });
    state = { ...state, status: "pending", lastError: null };
  }
  return {
    channelId: c.channelId,
    title: c.title,
    handle: c.handle,
    thumbnailUrl: c.thumbnailUrl,
    starred,
    sync: { status: state.status, videosSeen: state.videosSeen },
  };
}
