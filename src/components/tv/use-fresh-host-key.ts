"use client";

import { useEffect, useRef } from "react";
import { loadHostKey, saveHostKey } from "@/lib/room/device";
import type { RoomActions, RoomSnapshot } from "@/lib/room/types";

/**
 * The TV re-reads the host key (getHostKey, TV only) whenever the room says it
 * changed (Room.hostKeyRotatedAt, set by a rotation or a demotion from any
 * device), and when this browser has no key at all (storage was cleared).
 * Once per change; a failure tries again on the next snapshot after 5 s.
 */
export function useFreshHostKey(
  code: string,
  snapshot: RoomSnapshot | null,
  hostKey: string | null,
  actions: Pick<RoomActions, "getHostKey">,
) {
  const isTv = snapshot?.me.role === "tv" && snapshot.room.status !== "ended";
  const rotatedAt = snapshot?.room.hostKeyRotatedAt ?? null;
  // Nothing to fetch for a room whose key never changed and is here already.
  const want = isTv && (rotatedAt !== null || hostKey === null) ? `${rotatedAt}|${!hostKey}` : null;
  const done = useRef<string | null>(null);
  const failedAt = useRef(0);
  useEffect(() => {
    if (!want || done.current === want || Date.now() - failedAt.current < 5000) return;
    done.current = want;
    // Not cancelled on re-render: a fresh key is worth saving whenever it lands.
    actions
      .getHostKey()
      .then(({ hostKey: fresh }) => {
        if (fresh && fresh !== loadHostKey(code)) saveHostKey(code, fresh);
      })
      .catch((e) => {
        console.warn("[encore] couldn't read the new host key", e);
        failedAt.current = Date.now();
        done.current = null;
      });
    // A later snapshot retries after a failure.
  }, [want, code, actions, snapshot]);
}
