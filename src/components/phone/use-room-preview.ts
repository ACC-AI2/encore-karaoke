"use client";

import { useEffect, useState } from "react";
import { getRoomClient } from "@/lib/room";
import { toRoomError } from "@/lib/room/errors";
import type { RoomError, RoomPreview } from "@/lib/room/types";

export type PreviewState =
  | { kind: "loading" }
  | { kind: "found"; preview: RoomPreview }
  | { kind: "missing" }
  | { kind: "error"; error: RoomError };

/** The room's public face (theme, status, locked) before joining. Wrong codes count as misses. */
export function useRoomPreview(code: string): PreviewState {
  const [state, setState] = useState<PreviewState>({ kind: "loading" });
  useEffect(() => {
    let cancelled = false;
    getRoomClient()
      .peekRoom(code)
      .then((preview) => {
        if (!cancelled) setState(preview ? { kind: "found", preview } : { kind: "missing" });
      })
      .catch((error) => !cancelled && setState({ kind: "error", error: toRoomError(error) }));
    return () => {
      cancelled = true;
    };
  }, [code]);
  return state;
}
