/**
 * "Add songs": pasted YouTube links, ids or a playlist -> a preview -> saved rows with
 * source = 'manual'. Written against `ImportStore` and the YouTube client so it runs
 * in tests on fakes; the Supabase store is in ./import-store.ts.
 *
 * Costs (units, from the 10,000-a-day pool, all counted through the quota guard):
 * videos.list is 1 unit per 50 ids; a playlist is 1 unit per 50 items listed, plus
 * the videos.list calls for the ones not already in the library. Videos already in
 * the library are never looked up again.
 */
import { randomBytes } from "node:crypto";
import {
  isPlayable,
  MAX_IDS_PER_VIDEOS_CALL,
  MAX_RESULTS_PER_PAGE,
  type YouTubeClient,
  type YtVideo,
} from "../youtube/api";
import { extractVideoId } from "../youtube/oembed";
import { videoRowFromApi, type VideoRow } from "../youtube/sync";
import type { Language } from "../room/types";
import type { ImportCheck, ImportPreview, ImportPreviewRow } from "./types";

export const MAX_IMPORT_LINES = 500;
export const MAX_PLAYLISTS_PER_IMPORT = 5;
/** Items read from one playlist: 10 pages, so at most 20 units per playlist. */
export const MAX_PLAYLIST_ITEMS = 500;
export const MAX_VIDEOS_PER_IMPORT = 1000;

const PLAYLIST_ID = /^(PL|UU|OL|FL|UL|LL)[A-Za-z0-9_-]{10,64}$/;

export interface ParsedImport {
  videoIds: string[];
  playlistIds: string[];
  invalid: string[];
}

/** The playlist id of a /playlist?list=… link or a bare PL… id; null otherwise. */
export function playlistIdFrom(line: string): string | null {
  const s = line.trim();
  if (PLAYLIST_ID.test(s)) return s;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  if (host !== "youtube.com") return null;
  const list = url.searchParams.get("list");
  if (!list || !PLAYLIST_ID.test(list)) return null;
  // A watch link that happens to sit in a playlist is that one video, not the playlist.
  if (url.pathname.replace(/\/+$/, "") !== "/playlist") return null;
  return list;
}

/** One link or id per line (commas and spaces also separate). Order kept, repeats dropped. */
export function parseImportText(text: string): ParsedImport {
  const tokens = text
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, MAX_IMPORT_LINES);
  const videoIds: string[] = [];
  const playlistIds: string[] = [];
  const invalid: string[] = [];
  for (const t of tokens) {
    const pl = playlistIdFrom(t);
    if (pl) {
      if (!playlistIds.includes(pl)) playlistIds.push(pl);
      continue;
    }
    const v = extractVideoId(t);
    if (v) {
      if (!videoIds.includes(v)) videoIds.push(v);
    } else invalid.push(t.slice(0, 200));
  }
  return { videoIds, playlistIds, invalid };
}

export function videoUnits(count: number): number {
  return Math.ceil(count / MAX_IDS_PER_VIDEOS_CALL);
}

/** Worst case for one playlist: every page listed, and every item looked up. */
export function playlistUnitsMax(): number {
  return 2 * Math.ceil(MAX_PLAYLIST_ITEMS / MAX_RESULTS_PER_PAGE);
}

export interface ExistingVideo {
  hidden: boolean;
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  durationSeconds: number | null;
  channelTitle: string | null;
  thumbnailUrl: string | null;
}

export interface ChannelContext {
  title: string | null;
  language: Language | null;
}

export interface ImportStore {
  getExisting(videoIds: string[]): Promise<Map<string, ExistingVideo>>;
  getChannels(channelIds: string[]): Promise<Map<string, ChannelContext>>;
  /** Today's units (Pacific quota day), without spending any. */
  unitsToday(): Promise<number>;
  /** Insert rows that aren't in the library yet; returns the ids actually inserted. */
  insertVideos(rows: (VideoRow & { locked: boolean })[]): Promise<string[]>;
  /** Unstarred channel rows, no sync_state, only where absent. */
  insertChannelsIfAbsent(channels: { channelId: string; title: string | null }[]): Promise<void>;
}

export class ImportRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRefused";
  }
}

export async function checkImport(
  store: ImportStore,
  text: string,
  unitsBudget: number,
): Promise<ImportCheck> {
  const parsed = parseImportText(text);
  const existing = await store.getExisting(parsed.videoIds);
  const fresh = parsed.videoIds.filter((id) => !existing.has(id));
  return {
    ...parsed,
    alreadyInLibrary: parsed.videoIds.length - fresh.length,
    videoUnits: videoUnits(fresh.length),
    playlistUnitsMax: parsed.playlistIds.length * playlistUnitsMax(),
    unitsToday: await store.unitsToday(),
    unitsBudget,
    maxPlaylistItems: MAX_PLAYLIST_ITEMS,
  };
}

/** What a preview remembers on the server, so saving can't be fed made-up metadata. */
export interface PendingImport {
  createdAt: number;
  rows: Map<string, VideoRow>;
  channelTitles: Map<string, string | null>;
}

export interface PreviewDeps {
  store: ImportStore;
  api: YouTubeClient;
  unitsBudget: number;
  now?: () => Date;
}

export async function previewImport(
  deps: PreviewDeps,
  text: string,
): Promise<{ preview: Omit<ImportPreview, "token">; pending: PendingImport }> {
  const { store, api } = deps;
  const now = deps.now ?? (() => new Date());
  const parsed = parseImportText(text);
  if (parsed.playlistIds.length > MAX_PLAYLISTS_PER_IMPORT)
    throw new ImportRefused(`At most ${MAX_PLAYLISTS_PER_IMPORT} playlists per import.`);
  if (!parsed.videoIds.length && !parsed.playlistIds.length)
    throw new ImportRefused(
      "Nothing to look up: paste YouTube links, video ids or a playlist link.",
    );

  // Refuse up front if the worst case could pass today's budget.
  const firstExisting = await store.getExisting(parsed.videoIds);
  const worst =
    videoUnits(parsed.videoIds.filter((id) => !firstExisting.has(id)).length) +
    parsed.playlistIds.length * playlistUnitsMax();
  const used = await store.unitsToday();
  if (used + worst > deps.unitsBudget)
    throw new ImportRefused(
      `This import could cost up to ${worst} units and ${used} of today's ${deps.unitsBudget} are used. Try fewer links, or after the reset at midnight Pacific time.`,
    );

  let spent = 0;
  let playlistTruncated = false;
  const ids = [...parsed.videoIds];
  for (const pl of parsed.playlistIds) {
    let token: string | null = null;
    let listed = 0;
    do {
      const r = await api.playlistItemsList(pl, token);
      spent += r.cost.units;
      for (const it of r.data.items) if (!ids.includes(it.videoId)) ids.push(it.videoId);
      listed += r.data.items.length;
      token = r.data.nextPageToken;
    } while (token && listed < MAX_PLAYLIST_ITEMS);
    if (token) playlistTruncated = true;
  }
  if (ids.length > MAX_VIDEOS_PER_IMPORT)
    throw new ImportRefused(`At most ${MAX_VIDEOS_PER_IMPORT} videos per import.`);

  const existing = await store.getExisting(ids);
  const toLookUp = ids.filter((id) => !existing.has(id));
  const found = new Map<string, YtVideo>();
  for (let i = 0; i < toLookUp.length; i += MAX_IDS_PER_VIDEOS_CALL) {
    const r = await api.videosList(toLookUp.slice(i, i + MAX_IDS_PER_VIDEOS_CALL));
    spent += r.cost.units;
    for (const v of r.data) found.set(v.videoId, v);
  }
  const channels = await store.getChannels(
    [...found.values()].map((v) => v.channelId).filter((c): c is string => Boolean(c)),
  );

  const rows: ImportPreviewRow[] = [];
  const pending: PendingImport = {
    createdAt: now().getTime(),
    rows: new Map(),
    channelTitles: new Map(),
  };
  for (const id of ids) {
    const e = existing.get(id);
    if (e) {
      rows.push({
        videoId: id,
        status: e.hidden ? "exists_hidden" : "exists",
        rawTitle: e.rawTitle,
        channelTitle: e.channelTitle,
        durationSeconds: e.durationSeconds,
        artist: e.artist,
        song: e.song,
        versionTags: e.versionTags,
        thumbnailUrl: e.thumbnailUrl,
      });
      continue;
    }
    const v = found.get(id);
    if (!v) {
      rows.push({
        videoId: id,
        status: "unavailable",
        rawTitle: null,
        channelTitle: null,
        durationSeconds: null,
        artist: null,
        song: null,
        versionTags: [],
        thumbnailUrl: null,
      });
      continue;
    }
    const row = videoRowFromApi(v, {
      source: "manual",
      now: now(),
      channel: v.channelId ? (channels.get(v.channelId) ?? null) : null,
    });
    const live = v.liveBroadcastContent === "live" || v.liveBroadcastContent === "upcoming";
    const status = live
      ? "live"
      : !v.embeddable
        ? "not_embeddable"
        : !isPlayable(v)
          ? "unavailable"
          : "new";
    rows.push({
      videoId: id,
      status,
      rawTitle: v.title,
      channelTitle: v.channelTitle,
      durationSeconds: v.durationSeconds,
      artist: row.artist,
      song: row.song,
      versionTags: row.versionTags,
      thumbnailUrl: v.thumbnailUrl,
    });
    if (status === "new") {
      pending.rows.set(id, row);
      if (row.channelId) pending.channelTitles.set(row.channelId, v.channelTitle);
    }
  }
  return { preview: { rows, unitsSpent: spent, playlistTruncated }, pending };
}

export interface SaveItem {
  videoId: string;
  artist: string | null;
  song: string;
}

/** Save chosen rows of a preview. Only rows the preview found addable can be saved. */
export async function saveImport(
  store: ImportStore,
  pending: PendingImport,
  items: SaveItem[],
): Promise<{ added: string[]; skipped: string[] }> {
  const rows: (VideoRow & { locked: boolean })[] = [];
  const skipped: string[] = [];
  for (const it of items) {
    const base = pending.rows.get(it.videoId);
    if (!base) {
      skipped.push(it.videoId);
      continue;
    }
    const artist = it.artist?.trim() || null;
    const song = it.song.trim() || base.song;
    const edited = artist !== base.artist || song !== base.song;
    rows.push({ ...base, artist, song, locked: edited });
  }
  const channelIds = [...new Set(rows.map((r) => r.channelId).filter((c): c is string => !!c))];
  if (channelIds.length)
    await store.insertChannelsIfAbsent(
      channelIds.map((channelId) => ({
        channelId,
        title: pending.channelTitles.get(channelId) ?? null,
      })),
    );
  const added = rows.length ? await store.insertVideos(rows) : [];
  for (const r of rows) if (!added.includes(r.videoId)) skipped.push(r.videoId);
  return { added, skipped };
}

// ---------------------------------------------------------------------------
// Pending previews, kept in this server process for 30 minutes.

const TTL_MS = 30 * 60_000;
const MAX_PENDING = 20;

const g = globalThis as unknown as { __encoreAdminImports?: Map<string, PendingImport> };
const pendingImports: Map<string, PendingImport> = (g.__encoreAdminImports ??= new Map());

export function rememberImport(p: PendingImport, now = Date.now()): string {
  for (const [k, v] of pendingImports) if (now - v.createdAt > TTL_MS) pendingImports.delete(k);
  while (pendingImports.size >= MAX_PENDING) {
    const oldest = pendingImports.keys().next().value;
    if (oldest === undefined) break;
    pendingImports.delete(oldest);
  }
  const token = randomBytes(16).toString("base64url");
  pendingImports.set(token, p);
  return token;
}

export function recallImport(token: string, now = Date.now()): PendingImport | null {
  const p = pendingImports.get(token);
  if (!p || now - p.createdAt > TTL_MS) return null;
  return p;
}

export function forgetImport(token: string): void {
  pendingImports.delete(token);
}
