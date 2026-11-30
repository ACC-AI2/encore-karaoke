/**
 * Re-run the title parser over the stored catalogue, in place, spending no quota
 * (`pnpm worker --reparse [--dry-run]`). Re-parsing is free by design (decision 6b): the
 * raw title is always stored.
 *
 * - Locked rows (a curator's hand edit) are never read or written; the database's
 *   curation trigger protects them as well.
 * - Library (MP3+CDG) songs are skipped: the scanner parses their file names
 *   (src/lib/library/parse-file-name.ts), which this parser would undo.
 * - Only rows whose artist, song or version tags change are written.
 * - Language is filled in only where it is empty: the sync set it with the video's audio
 *   language, which isn't stored, so re-deriving it from the title alone could undo a
 *   better answer (e.g. a KaraFun Spanish song tagged "other").
 */
import { isLibraryId } from "../room/ids";
import { parseTitle } from "./parse-title";
import type { ChannelRow } from "./sync";
import type { Language } from "../room/types";

export interface ReparseRow {
  videoId: string;
  channelId: string | null;
  rawTitle: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language | null;
}

export interface ParsedUpdate {
  videoId: string;
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language | null;
}

export interface ReparseStore {
  listChannels(): Promise<ChannelRow[]>;
  /** Unlocked rows with video_id > afterVideoId, ordered by video_id. */
  listForReparse(afterVideoId: string | null, limit: number): Promise<ReparseRow[]>;
  updateParsed(updates: ParsedUpdate[]): Promise<void>;
}

export interface ReparseResult {
  scanned: number;
  changed: number;
  samples: { videoId: string; rawTitle: string; before: ParsedUpdate; after: ParsedUpdate }[];
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The new parse of one stored row, or null when nothing would change. */
export function reparseRow(
  row: ReparseRow,
  channel: Pick<ChannelRow, "title" | "language"> | undefined,
): ParsedUpdate | null {
  const p = parseTitle(row.rawTitle, {
    channelId: row.channelId,
    channelTitle: channel?.title ?? null,
    channelLanguage: channel?.language ?? null,
  });
  const next: ParsedUpdate = {
    videoId: row.videoId,
    artist: p.artist,
    song: p.song,
    versionTags: p.versionTags,
    language: row.language ?? p.language,
  };
  const unchanged =
    next.artist === row.artist &&
    next.song === row.song &&
    same(next.versionTags, row.versionTags) &&
    next.language === row.language;
  return unchanged ? null : next;
}

export async function reparseCatalogue(
  store: ReparseStore,
  opts: {
    dryRun?: boolean;
    batchSize?: number;
    sampleSize?: number;
    onBatch?: (r: ReparseResult) => void;
  } = {},
): Promise<ReparseResult> {
  const batchSize = opts.batchSize ?? 1000;
  const sampleSize = opts.sampleSize ?? 20;
  const channels = new Map((await store.listChannels()).map((c) => [c.channelId, c]));
  const result: ReparseResult = { scanned: 0, changed: 0, samples: [] };
  let after: string | null = null;
  for (;;) {
    const rows = await store.listForReparse(after, batchSize);
    if (rows.length === 0) break;
    const updates: ParsedUpdate[] = [];
    for (const r of rows) {
      if (isLibraryId(r.videoId)) continue; // the store leaves them out; this is the backstop
      const u = reparseRow(r, r.channelId ? channels.get(r.channelId) : undefined);
      if (!u) continue;
      updates.push(u);
      if (result.samples.length < sampleSize)
        result.samples.push({
          videoId: r.videoId,
          rawTitle: r.rawTitle,
          before: {
            videoId: r.videoId,
            artist: r.artist,
            song: r.song,
            versionTags: r.versionTags,
            language: r.language,
          },
          after: u,
        });
    }
    if (updates.length && !opts.dryRun) await store.updateParsed(updates);
    result.scanned += rows.length;
    result.changed += updates.length;
    opts.onBatch?.(result);
    after = rows[rows.length - 1].videoId;
    if (rows.length < batchSize) break;
  }
  return result;
}
