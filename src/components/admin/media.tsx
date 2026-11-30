/**
 * Admin rows hold YouTube videos and the household's own MP3+CDG files
 * (`file:` ids, src/lib/room/ids.ts). These keep the YouTube-only bits
 * (thumbnails, watch links, "embedding") off file rows in every view.
 */
import { isLibraryId } from "@/lib/room/ids";

/** What a file row says where a channel would be. */
export const FILE_SOURCE_LABEL = "My karaoke files";

/** The YouTube watch page, or null for a library file (it has none). */
export function youTubeUrl(videoId: string): string | null {
  return isLibraryId(videoId)
    ? null
    : `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/** The thumbnail to show: YouTube's medium size for a video, nothing for a file. */
export function thumbFor(videoId: string, thumbnailUrl: string | null): string | null {
  if (isLibraryId(videoId) || !thumbnailUrl) return null;
  return thumbnailUrl.replace("hqdefault", "mqdefault");
}

/** A row's thumbnail cell: the video's picture, a disc for a file, or an empty box. */
export function AdminThumb({
  videoId,
  thumbnailUrl,
}: {
  videoId: string;
  thumbnailUrl: string | null;
}) {
  if (isLibraryId(videoId)) {
    return (
      <span className="ad-thumb ad-thumb-file" data-testid="ad-file-thumb" title="A karaoke file">
        <svg viewBox="0 0 64 36" aria-hidden="true" focusable="false">
          <circle cx="32" cy="18" r="12" fill="none" stroke="currentColor" strokeWidth="2" />
          <circle cx="32" cy="18" r="3" fill="currentColor" />
        </svg>
      </span>
    );
  }
  const src = thumbFor(videoId, thumbnailUrl);
  return src ? (
    // eslint-disable-next-line @next/next/no-img-element -- YouTube thumbnails; next/image needs remote config outside this area
    <img className="ad-thumb" src={src} alt="" loading="lazy" />
  ) : (
    <span className="ad-thumb" />
  );
}

/**
 * "Playable" or why not. For a video, `embeddable` false means YouTube refuses
 * the embed; for a file it means the scanner can't find it any more.
 */
export function PlayableMark({ videoId, embeddable }: { videoId: string; embeddable: boolean }) {
  if (embeddable) return <span className="ad-mark ad-mark-ok">Playable</span>;
  return isLibraryId(videoId) ? (
    <span className="ad-mark ad-mark-bad" title="The scanner can't find this file any more">
      File missing
    </span>
  ) : (
    <span className="ad-mark ad-mark-bad" title="YouTube won't let Encore embed it">
      Can&apos;t play
    </span>
  );
}

/** Just the "not playable" mark, for views that only flag problems. */
export function UnplayableMark({ videoId }: { videoId: string }) {
  return <PlayableMark videoId={videoId} embeddable={false} />;
}
