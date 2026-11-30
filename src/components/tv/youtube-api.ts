/**
 * Minimal loader and types for the YouTube IFrame Player API.
 * https://developers.google.com/youtube/iframe_api_reference
 *
 * Lives in components/tv (the TV is the only player). src/lib/youtube/ is the
 * backend's Data API code and is not used here.
 */

export interface YTPlayer {
  playVideo(): void;
  pauseVideo(): void;
  loadVideoById(options: { videoId: string; startSeconds?: number }): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  destroy(): void;
}

interface YTPlayerOptions {
  videoId: string;
  width?: string | number;
  height?: string | number;
  host?: string;
  playerVars?: Record<string, string | number>;
  events?: {
    onReady?: (e: { target: YTPlayer }) => void;
    onStateChange?: (e: { data: number; target: YTPlayer }) => void;
    onError?: (e: { data: number; target: YTPlayer }) => void;
  };
}

export interface YTNamespace {
  Player: new (el: HTMLElement, options: YTPlayerOptions) => YTPlayer;
  PlayerState: { ENDED: 0; PLAYING: 1; PAUSED: 2; BUFFERING: 3; CUED: 5 };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

/** Player error codes. 100 = removed/private, 101 and 150 = embedding refused. */
export const YT_ERRORS: Record<number, string> = {
  2: "invalid video id",
  5: "HTML5 player error",
  100: "video removed or private",
  101: "embedding not allowed",
  150: "embedding not allowed",
  153: "missing referrer",
};

let loading: Promise<YTNamespace> | null = null;

/** If the script hasn't loaded by then, give up (the next player tries again). */
const API_TIMEOUT_MS = 15_000;

export function loadYouTubeApi(): Promise<YTNamespace> {
  if (typeof window === "undefined") return Promise.reject(new Error("browser only"));
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (loading) return loading;
  loading = new Promise<YTNamespace>((resolve, reject) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      clearTimeout(timer);
      if (window.YT) resolve(window.YT);
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    const timer = setTimeout(() => {
      loading = null;
      script.remove();
      reject(new Error("The YouTube player didn't load in time"));
    }, API_TIMEOUT_MS);
    script.onerror = () => {
      clearTimeout(timer);
      loading = null;
      script.remove();
      reject(new Error("Could not load the YouTube player"));
    };
    document.head.appendChild(script);
  });
  return loading;
}
