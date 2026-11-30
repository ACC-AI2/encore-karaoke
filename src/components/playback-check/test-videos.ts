/**
 * Videos for the playback check: karaoke tracks from large, monetised karaoke
 * channels, the kind a party actually plays, so a browser without Premium
 * would usually be shown an ad on them. "Usually": YouTube decides per play,
 * so a single video without an ad proves little, and the check says so.
 *
 * All five confirmed embeddable through YouTube's keyless oEmbed endpoint on
 * 2026-11-28 (they are also in the mock catalogue, which was checked in a
 * real IFrame player the same day).
 */
export interface TestVideo {
  videoId: string;
  label: string;
}

export const TEST_VIDEOS: readonly TestVideo[] = [
  { videoId: "H9jyacXmVTQ", label: "Journey – Don’t Stop Believin’ (Stingray Karaoke)" },
  { videoId: "CgVhqLL1duA", label: "Neil Diamond – Sweet Caroline (Party Tyme Karaoke)" },
  { videoId: "yvEcMrstp80", label: "Queen – Bohemian Rhapsody (Zoom Karaoke)" },
  { videoId: "tClP0J3fpWA", label: "Gloria Gaynor – I Will Survive (Stingray Karaoke)" },
  { videoId: "i5SWOQlFtUI", label: "The Killers – Mr. Brightside (Party Tyme Karaoke)" },
];

/** The next video in the list after `videoId`, wrapping round. */
export function nextTestVideo(videoId: string | null): TestVideo {
  const i = TEST_VIDEOS.findIndex((v) => v.videoId === videoId);
  return TEST_VIDEOS[(i + 1) % TEST_VIDEOS.length];
}
