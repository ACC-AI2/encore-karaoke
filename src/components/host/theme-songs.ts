"use client";

import { useCallback, useEffect, useState } from "react";
import { getRoomClient } from "@/lib/room";
import type { Song } from "@/lib/room/types";
import type { Theme } from "@/themes";

export interface ThemeSongs {
  /** The songs; null until the first answer (or while retrying). */
  songs: Song[] | null;
  /** The read failed: say "couldn't load" with a retry, not "none". */
  failed: boolean;
  retry: () => void;
}

/**
 * The theme's songs (its curated list, else the config's featured ids: the
 * room client's getSongs). Read only while `enabled` (an ended room refuses
 * reads: not_joined). A failure is kept apart from an empty list, so a screen
 * never says "no carols" when it couldn't ask.
 */
export function useThemeSongs(theme: Theme, enabled: boolean): ThemeSongs {
  const [state, setState] = useState<{ songs: Song[] | null; failed: boolean }>({
    songs: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    getRoomClient()
      .getSongs(theme.featured)
      .then(
        (songs) => !cancelled && setState({ songs, failed: false }),
        (error: unknown) => {
          console.warn("[encore] theme songs didn't load", error);
          if (!cancelled) setState({ songs: null, failed: true });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [theme, enabled, attempt]);
  const retry = useCallback(() => {
    setState({ songs: null, failed: false });
    setAttempt((n) => n + 1);
  }, []);
  return { ...state, retry };
}
