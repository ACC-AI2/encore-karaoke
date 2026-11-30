"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ROOM_ACTION_NAMES } from "./action-names";
import { getRoomClient } from "./index";
import {
  RoomError,
  type ConnectionState,
  type Reaction,
  type RoomActions,
  type RoomClient,
  type RoomListener,
  type RoomSnapshot,
  type RoomSubscription,
} from "./types";

export interface UseRoom {
  snapshot: RoomSnapshot | null;
  connection: ConnectionState;
  /** Fatal for the subscription (room ended, not joined, not found, ...). */
  error: RoomError | null;
  /** Stable for the life of the hook; rejects with RoomError("network") before connecting. */
  actions: RoomActions;
  /**
   * Listen to reactions as they arrive (transient; never in a snapshot).
   * Stable for the life of the hook; returns an unsubscribe function. Not
   * replayed: a listener added later only hears later reactions. Hears
   * nothing unless the hook was opened with `{ reactions: true }`.
   */
  subscribeReactions: (listener: ReactionListener) => () => void;
}

export type ReactionListener = (reaction: Reaction) => void;

export interface UseRoomOptions {
  /**
   * Listen to everyone's reactions. Only the TV does: each listening device
   * costs one Realtime message per reaction, so phones and the console never
   * ask (they show their own taps locally). Without it, `client.open` gets a
   * listener with no `onReaction`, and `subscribeReactions` hears nothing.
   */
  reactions?: boolean;
}

/**
 * Subscribe to a room on top of `RoomClient.open`. Always delivers whole
 * snapshots. `client` is injectable for tests.
 */
export function useRoom(
  code: string,
  client?: RoomClient,
  { reactions = false }: UseRoomOptions = {},
): UseRoom {
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [error, setError] = useState<RoomError | null>(null);
  const subscription = useRef<RoomSubscription | null>(null);
  // Reactions fan out to listeners without touching React state: a busy room
  // sends dozens a second, and re-rendering every screen for each would hurt.
  const [listeners] = useState(() => new Set<ReactionListener>());

  useEffect(() => {
    const roomClient = client ?? getRoomClient();
    const listener: RoomListener = {
      onSnapshot: (next) => setSnapshot(next),
      onConnection: (state) => setConnection(state),
      onError: (err) => setError(err),
    };
    // The property's presence is the opt-in: the client opens its reactions
    // channel only when a listener has onReaction.
    if (reactions) {
      listener.onReaction = (reaction) => {
        for (const fn of listeners) {
          try {
            fn(reaction);
          } catch (e) {
            console.error("[encore] reaction listener failed", e);
          }
        }
      };
    }
    const sub = roomClient.open(code, listener);
    subscription.current = sub;
    return () => {
      sub.close();
      subscription.current = null;
      setSnapshot(null);
      setError(null);
      setConnection("connecting");
    };
  }, [code, client, listeners, reactions]);

  const subscribeReactions = useCallback(
    (listener: ReactionListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [listeners],
  );

  // Proxy actions through the ref so callers get one stable object.
  const actions = useMemo(() => {
    const out = {} as Record<keyof RoomActions, (...args: unknown[]) => Promise<void>>;
    for (const name of ROOM_ACTION_NAMES) {
      out[name] = (...args: unknown[]) => {
        const sub = subscription.current;
        if (!sub) return Promise.reject(new RoomError("network", "not connected"));
        return (sub.actions[name] as (...a: unknown[]) => Promise<void>)(...args);
      };
    }
    return out as unknown as RoomActions;
  }, []);

  return { snapshot, connection, error, actions, subscribeReactions };
}
