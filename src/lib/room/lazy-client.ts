/**
 * A RoomClient that loads its real implementation on first use, so the
 * Supabase code is a separate chunk that a mock-backed page never runs.
 * (`next dev` still fetches the chunk eagerly; it is not evaluated.)
 * `getRoomClient()` must return synchronously; this keeps that while the
 * import happens behind the first call.
 */
import { ROOM_ACTION_NAMES } from "./action-names";
import { toRoomError } from "./errors";
import {
  RoomError,
  type RoomActions,
  type RoomClient,
  type RoomListener,
  type RoomSubscription,
} from "./types";

type AnyFn = (...args: unknown[]) => Promise<unknown>;

export function createLazyRoomClient(load: () => Promise<RoomClient>): RoomClient {
  let loading: Promise<RoomClient> | null = null;
  const get = () => {
    loading ??= load().catch((e: unknown) => {
      loading = null; // a failed chunk load (offline) can be retried
      throw e instanceof RoomError ? e : new RoomError("network", String(e));
    });
    return loading;
  };
  const method =
    <K extends Exclude<keyof RoomClient, "open">>(name: K) =>
    (...args: unknown[]) =>
      get().then((c) => (c[name] as unknown as AnyFn)(...args));

  return {
    createRoom: method("createRoom") as RoomClient["createRoom"],
    joinRoom: method("joinRoom") as RoomClient["joinRoom"],
    claimHost: method("claimHost") as RoomClient["claimHost"],
    claimTv: method("claimTv") as RoomClient["claimTv"],
    getMembership: method("getMembership") as RoomClient["getMembership"],
    peekRoom: method("peekRoom") as RoomClient["peekRoom"],
    getSongs: method("getSongs") as RoomClient["getSongs"],
    getSongLists: method("getSongLists") as RoomClient["getSongLists"],
    getSongList: method("getSongList") as RoomClient["getSongList"],
    searchCatalogue: method("searchCatalogue") as RoomClient["searchCatalogue"],
    searchYouTube: method("searchYouTube") as RoomClient["searchYouTube"],
    resolveLink: method("resolveLink") as RoomClient["resolveLink"],
    open(code: string, listener: RoomListener): RoomSubscription {
      let closed = false;
      let inner: RoomSubscription | null = null;
      const ready = get().then(
        (c) => {
          if (!closed) inner = c.open(code, listener);
          return inner;
        },
        (e: unknown) => {
          if (!closed) listener.onError(toRoomError(e));
          return null;
        },
      );
      const actions = {} as Record<keyof RoomActions, AnyFn>;
      for (const name of ROOM_ACTION_NAMES) {
        actions[name] = (...args) =>
          ready.then((sub) =>
            sub
              ? (sub.actions[name] as unknown as AnyFn)(...args)
              : Promise.reject(new RoomError("network", "not connected")),
          );
      }
      return {
        actions: actions as unknown as RoomActions,
        close() {
          closed = true;
          inner?.close();
        },
      };
    },
  };
}
