/**
 * The one place that decides which RoomClient the UI talks to.
 *
 *   NEXT_PUBLIC_ROOM_CLIENT=mock  -> always the in-browser mock (checked first)
 *   Supabase not configured       -> the mock in development; "unconfigured" in
 *                                    production (every call fails with
 *                                    not_configured and the party pages say so),
 *                                    because a silent mock there would leave every
 *                                    device in a room of its own
 *   otherwise                     -> the Supabase client (backend's ./supabase-client)
 *
 * Swapping in the real client changes only `createSupabaseRoomClient` below.
 */
import { isSupabaseConfigured } from "@/lib/env";
import { ROOM_ACTION_NAMES } from "./action-names";
import { createLazyRoomClient } from "./lazy-client";
import { createMockRoomClient } from "./mock-client";
import { RoomError, type RoomClient, type RoomSubscription } from "./types";

export * from "./types";

// Literal reference so Next inlines it into the client bundle.
const ROOM_CLIENT_FLAG = process.env.NEXT_PUBLIC_ROOM_CLIENT;

export type RoomClientKind = "mock" | "supabase" | "unconfigured";

export function roomClientKind(
  flag: string | undefined = ROOM_CLIENT_FLAG,
  supabaseConfigured: boolean = isSupabaseConfigured,
  production: boolean = process.env.NODE_ENV === "production",
): RoomClientKind {
  if (flag?.trim().toLowerCase() === "mock") return "mock";
  if (!supabaseConfigured) return production ? "unconfigured" : "mock";
  return "supabase";
}

/** Every call fails with not_configured: production without Supabase settings. */
function createUnconfiguredRoomClient(): RoomClient {
  const fail = () => Promise.reject(new RoomError("not_configured"));
  return {
    createRoom: fail,
    joinRoom: fail,
    claimHost: fail,
    claimTv: fail,
    getMembership: fail,
    peekRoom: fail,
    getSongs: fail,
    getSongLists: fail,
    getSongList: fail,
    searchCatalogue: fail,
    searchYouTube: fail,
    resolveLink: fail,
    open(_code, listener) {
      const timer = setTimeout(() => listener.onError(new RoomError("not_configured")), 0);
      const actions = Object.fromEntries(
        ROOM_ACTION_NAMES.map((name) => [name, fail]),
      ) as unknown as RoomSubscription["actions"];
      return { actions, close: () => clearTimeout(timer) };
    },
  };
}

/* -----------------------------------------------------------------------------
 * SEAM for the backend: the Supabase client (./supabase-client.ts), behind a
 * dynamic import that runs on first use, so a mock-backed page never runs it.
 * --------------------------------------------------------------------------- */
function createSupabaseRoomClient(): RoomClient {
  return createLazyRoomClient(() =>
    import("./supabase-client").then((m) => m.createSupabaseRoomClient()),
  );
}

/**
 * Test seam: localStorage "encore:mock:identity" = "browser" gives the mock one
 * identity for all tabs, like the real client. Default: one per tab.
 */
function mockIdentity(): "tab" | "browser" {
  try {
    return localStorage.getItem("encore:mock:identity") === "browser" ? "browser" : "tab";
  } catch {
    return "tab";
  }
}

let client: RoomClient | null = null;

/** Browser only. One client per tab. */
export function getRoomClient(): RoomClient {
  if (client) return client;
  const kind = roomClientKind();
  if (kind === "unconfigured") {
    client = createUnconfiguredRoomClient();
  } else if (kind === "mock") {
    const mock = createMockRoomClient({ latencyMs: 120, identity: mockIdentity() });
    if (typeof window !== "undefined") {
      (window as unknown as { __encoreMock?: unknown }).__encoreMock = {
        deviceId: mock.deviceId,
        setConnection: mock.setConnection,
      };
    }
    client = mock;
  } else {
    client = createSupabaseRoomClient();
  }
  return client;
}
