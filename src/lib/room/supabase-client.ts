/**
 * The Supabase RoomClient: every method is one RPC (supabase/README.md, "Who
 * may call what"), live updates are Realtime `postgres_changes` (decision 3).
 *
 * open(code) is snapshot-then-stream:
 *   1. sign in (anonymously, once per device), resolve the code to this
 *      device's room with get_membership (no row: `not_joined`, fatal);
 *   2. fetch room_snapshot and deliver it;
 *   3. subscribe to rooms (id=eq.<room>), queue_items and participants
 *      (room_id=eq.<room>). Realtime checks each change against the
 *      subscriber's RLS, so a device only hears rooms it has joined.
 *   Any event, a (re)subscribe, the tab becoming visible, the browser coming
 *   online, an action of ours, and a slow poll all ask for a refetch. Refetches
 *   are coalesced (one in flight plus one queued; see ./coalesce.ts), so
 *   snapshots arrive in order and bursts cost one fetch.
 *
 * Connection state is derived, never guessed:
 *   offline       navigator.onLine is false
 *   live          channel SUBSCRIBED and the last snapshot fetch succeeded
 *   reconnecting  otherwise, after having been live once
 *   connecting    otherwise, before that
 *
 * A room that has ended is not an error: its final snapshot is delivered (the
 * recap needs it) and the subscription goes quiet. `onError` is only for what
 * this subscription cannot recover from: not joined, removed by the host,
 * room not found, not configured, a contract mismatch.
 *
 * Reactions arrive on a second channel, only when the listener has
 * onReaction: INSERTs on `reactions` (room_id=eq.<room>), parsed and handed
 * over as they come, never a refetch. It is separate from the room channel
 * so that it can fail on its own (one bad binding fails a whole channel join)
 * without the room ever leaving "live". It does not count towards the
 * connection state; it is rebuilt whenever the room channel (re)subscribes.
 *
 * Migrations 0011-0013 are applied everywhere, so every RPC here is required:
 * a missing function is an error like any other. Fields from 0015 that a
 * snapshot may lack until it is applied get safe defaults (./supabase-rows.ts).
 *
 * Removal: the removed device can still read its own participant row (and
 * nothing else of the room), so the UPDATE that removes it arrives on the
 * participants binding; the refetch then gets `removed` from room_snapshot and
 * the subscription fails with it. An action refused with `removed`, and the
 * poll, end it the same way if that event is missed.
 *
 * Everything Supabase-specific is injectable, so the same code runs in the
 * browser (defaults) and in node for the integration tests.
 */
import type { RealtimeChannel, Session, SupabaseClient } from "@supabase/supabase-js";
import { THEMES } from "../../themes";
import { ensureSession, getBrowserSupabase } from "../supabase/browser";
import { createCoalescedRunner, type CoalescedRunner } from "./coalesce";
import {
  fromApiError,
  fromFetchRejection,
  fromPostgrestError,
  fromRefusal,
  fromThrown,
  type PostgrestLikeError,
} from "./supabase-errors";
import {
  parseCreatedRoom,
  parseJoinResult,
  parseMediaUrls,
  parseParticipantRows,
  parsePeekResult,
  parseReactionRow,
  parseSnapshot,
  parseSong,
  parseSongListRows,
  parseSongRows,
  parseSongs,
} from "./supabase-rows";
import {
  REACTION_EMOJI,
  REPORT_REASONS,
  RoomError,
  type ConnectionState,
  type CreatedRoom,
  type JoinProfile,
  type Participant,
  type RoomActions,
  type RoomClient,
  type RoomListener,
  type RoomPreview,
  type RoomSnapshot,
  type RoomSubscription,
  type SearchOptions,
  type Song,
  type SongList,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Injection points

/** What open() needs from the page: connectivity and visibility. */
export interface RoomEnvironment {
  isOnline(): boolean;
  isVisible(): boolean;
  /** Listen; returns the function that stops listening. */
  on(event: "online" | "offline" | "visible", fn: () => void): () => void;
}

export const browserEnvironment: RoomEnvironment = {
  isOnline: () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
  isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
  on(event, fn) {
    if (typeof window === "undefined") return () => {};
    if (event === "visible") {
      const handler = () => {
        if (document.visibilityState === "visible") fn();
      };
      document.addEventListener("visibilitychange", handler);
      return () => document.removeEventListener("visibilitychange", handler);
    }
    window.addEventListener(event, fn);
    return () => window.removeEventListener(event, fn);
  },
};

export interface SupabaseRoomClientOptions {
  supabase: SupabaseClient;
  /** Resolves this device's session, signing in anonymously the first time. */
  ensureSession: () => Promise<Pick<Session, "access_token">>;
  /** Where /api/* lives. "" (same origin) in the browser; a full URL in node. */
  apiBaseUrl?: string;
  /** fetch for the /api/* routes. */
  fetch?: typeof fetch;
  environment?: RoomEnvironment;
  /** Safety-net snapshot poll for missed events. Default 20 s. */
  pollIntervalMs?: number;
  /** Hold the first refetch of a burst this long. Default 40 ms. */
  debounceMs?: number;
  /** Rebuild a channel that has not been SUBSCRIBED for this long while online. Default 15 s. */
  channelWatchdogMs?: number;
  /** Ask Realtime to confirm the postgres_changes subscription before SUBSCRIBED. Default true. */
  waitForPostgresChanges?: boolean;
  /** Deadline for the /api/* calls (YouTube behind them). Default 25 s. */
  apiTimeoutMs?: number;
  /** Diagnostics (never shown to people). Default: console.warn. */
  log?: (line: string) => void;
}

type RpcResponse = { data: unknown; error: PostgrestLikeError | null; status: number };

type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;
/** POST to one of our /api/* routes with this device's token; rejects with RoomError. */
type CallApi = (path: string, body: unknown, timeoutMs?: number) => Promise<unknown>;

/** The TV is waiting on a media ticket: give up sooner than a YouTube search would. */
const MEDIA_TICKET_TIMEOUT_MS = 10_000;

const QUEUE_SPECIALS = ["everyone", "closing_carol", "midnight"] as const;

/** The theme whose `featured` list is exactly these ids, if any. */
function themeFeaturing(videoIds: string[]): string | null {
  const t = THEMES.find(
    (x) => x.featured.length === videoIds.length && x.featured.every((id, i) => id === videoIds[i]),
  );
  return t?.id ?? null;
}

// ---------------------------------------------------------------------------

export function createSupabaseRoomClient(options?: SupabaseRoomClientOptions): RoomClient {
  // Default wiring is resolved lazily, so a missing env becomes a rejected
  // promise (RoomError "not_configured") rather than a throw at import time.
  let resolved: SupabaseRoomClientOptions | null = options ?? null;
  const deps = async (): Promise<SupabaseRoomClientOptions> => {
    resolved ??= { supabase: getBrowserSupabase(), ensureSession };
    return resolved;
  };
  const log = (line: string) => (options?.log ?? ((l: string) => console.warn(l)))(line);

  /** Signed in, then one RPC. Rejects with RoomError. */
  async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
    const d = await deps();
    await d.ensureSession();
    let res: RpcResponse;
    try {
      res = (await d.supabase.rpc(fn, args)) as RpcResponse;
    } catch (e) {
      throw fromFetchRejection(e);
    }
    if (res.error) {
      const err = fromPostgrestError(res.error, res.status);
      if (err.code === "unknown") log(`[room] ${fn}: ${err.message}`);
      throw err;
    }
    return res.data;
  }

  /** Reads are safe to repeat: one retry after a network failure. */
  async function rpcRead(fn: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      return await rpc(fn, args);
    } catch (e) {
      if (e instanceof RoomError && e.code === "network") {
        await sleep(400);
        return rpc(fn, args);
      }
      throw e;
    }
  }

  /**
   * The room this device last joined, claimed or opened. get_song_lists needs
   * a room (its theme orders the lists); without one the server uses the
   * device's most recently active live room.
   */
  let lastRoomId: string | null = null;
  const noteRoom = (roomId: string) => {
    lastRoomId = roomId;
  };

  async function joinLike(fn: string, args: Record<string, unknown>): Promise<Participant> {
    const result = parseJoinResult(await rpc(fn, args));
    if (!result.ok) throw fromRefusal(result.error);
    noteRoom(result.participant.roomId);
    return result.participant;
  }

  /** Raises `removed` (from the server) when the host removed this device from that room. */
  async function getMembership(code: string): Promise<Participant | null> {
    const rows = parseParticipantRows(await rpcRead("get_membership", { p_code: code }));
    return rows[0] ?? null;
  }

  async function callApi(path: string, body: unknown, timeoutMs?: number): Promise<unknown> {
    const d = await deps();
    const session = await d.ensureSession();
    const doFetch = d.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? d.apiTimeoutMs ?? 25_000);
    let res: Response;
    try {
      res = await doFetch(`${d.apiBaseUrl ?? ""}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        cache: "no-store",
      });
    } catch (e) {
      throw fromFetchRejection(e);
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) throw fromApiError(res.status, json);
    return json;
  }

  const client: RoomClient = {
    async createRoom(themeId: string): Promise<CreatedRoom> {
      const row = parseCreatedRoom(await rpc("create_room", { p_theme_id: themeId }));
      return { code: row.code, hostKey: row.host_key };
    },

    async joinRoom(code: string, profile: JoinProfile): Promise<void> {
      await joinLike("join_room", {
        p_code: code,
        p_display_name: profile.displayName,
        p_avatar: profile.avatar,
        p_colour: profile.colour,
      });
    },

    async claimHost(code: string, hostKey: string, profile: JoinProfile): Promise<void> {
      await joinLike("claim_host", {
        p_code: code,
        p_host_key: hostKey,
        p_display_name: profile.displayName,
        p_avatar: profile.avatar,
        p_colour: profile.colour,
      });
    },

    async claimTv(code: string, hostKey: string): Promise<void> {
      await joinLike("claim_tv", { p_code: code, p_host_key: hostKey });
    },

    getMembership,

    async peekRoom(code: string): Promise<RoomPreview | null> {
      const result = parsePeekResult(await rpc("peek_room", { p_code: code }));
      if (!result.ok) throw fromRefusal(result.error);
      return result.room;
    },

    /**
     * When the ids are a theme's `featured` list (the add panel and the carol round
     * ask for exactly that), the curator's published list for the theme wins: the
     * admin keeps it in step with the real catalogue. No such list, an empty one, or
     * an error reading it: the theme's own ids, as before.
     */
    async getSongs(videoIds: string[]): Promise<Song[]> {
      if (videoIds.length === 0) return [];
      const theme = themeFeaturing(videoIds);
      if (theme) {
        try {
          const lists = parseSongListRows(
            await rpcRead("get_song_lists", { p_room_id: lastRoomId }),
          );
          const list = lists.find((l) => l.themeId === theme && l.songCount > 0);
          if (list) {
            const songs = parseSongRows(await rpcRead("get_song_list", { p_list_id: list.id }));
            if (songs.length > 0) return songs;
          }
        } catch (e) {
          // The room has ended (or this device left it): get_songs would be refused too.
          if (e instanceof RoomError && (e.code === "not_joined" || e.code === "room_ended"))
            throw e;
          log(`[room] theme list for ${theme}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return parseSongRows(await rpcRead("get_songs", { p_video_ids: videoIds }));
    },

    async getSongLists(): Promise<SongList[]> {
      return parseSongListRows(await rpcRead("get_song_lists", { p_room_id: lastRoomId }));
    },

    async getSongList(listId: string): Promise<Song[]> {
      // Not a list id at all (a client bug or a stale link): nothing to show.
      if (!UUID.test(listId)) return [];
      return parseSongRows(await rpcRead("get_song_list", { p_list_id: listId }));
    },

    async searchCatalogue(query: string, opts?: SearchOptions): Promise<Song[]> {
      return parseSongRows(
        await rpcRead("search_catalogue", {
          p_query: query,
          p_language: opts?.language ?? "any",
          p_limit: opts?.limit ?? 30,
        }),
      );
    },

    async searchYouTube(query: string, opts?: SearchOptions): Promise<Song[]> {
      const body: Record<string, unknown> = { query, language: opts?.language ?? "any" };
      if (opts?.limit !== undefined) body.limit = Math.max(1, Math.min(50, Math.floor(opts.limit)));
      return parseSongs(await callApi("/api/search/youtube", body));
    },

    async resolveLink(urlOrId: string): Promise<Song> {
      return parseSong(await callApi("/api/songs/resolve", { input: urlOrId }));
    },

    open(code: string, listener: RoomListener): RoomSubscription {
      const stream = new RoomStream(
        code,
        listener,
        deps,
        rpc,
        getMembership,
        log,
        noteRoom,
        callApi,
      );
      stream.start();
      return { actions: stream.actions, close: () => stream.close() };
    },
  };
  return client;
}

// ---------------------------------------------------------------------------
// open(): one room subscription

class RoomStream {
  private closed = false;
  private settled = false; // ended or failed: nothing more will change
  private roomId: string | null = null;
  private roomReady: Promise<string>;
  private markReady!: (id: string) => void;
  private markFailed!: (e: RoomError) => void;

  private d: SupabaseRoomClientOptions | null = null;
  private env: RoomEnvironment = browserEnvironment;
  private state: ConnectionState = "connecting";
  private everLive = false;
  private channelUp = false;
  private fetchOk = false;
  private lastKey = "";

  private channel: RealtimeChannel | null = null;
  private channelGen = 0;
  /** The reactions channel (see the header); null when not wanted, not built yet, or turned off. */
  private reactionChannel: RealtimeChannel | null = null;
  private reactionGen = 0;
  private reactionsUp = false;
  private seenReactions = new Set<string>();
  private resubscribeAttempt = 0;
  private fetchAttempt = 0;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private unlisten: (() => void)[] = [];
  private refresher: CoalescedRunner | null = null;

  readonly actions: RoomActions;

  constructor(
    private readonly code: string,
    private readonly listener: RoomListener,
    private readonly deps: () => Promise<SupabaseRoomClientOptions>,
    private readonly rpc: Rpc,
    private readonly membership: (code: string) => Promise<Participant | null>,
    private readonly log: (line: string) => void,
    private readonly noteRoom: (roomId: string) => void = () => {},
    private readonly callApi: CallApi = () =>
      Promise.reject(new RoomError("not_configured", "no /api client")),
  ) {
    this.roomReady = new Promise<string>((resolve, reject) => {
      this.markReady = resolve;
      this.markFailed = reject;
    });
    // Actions awaiting a room that never resolves must not raise unhandled rejections.
    this.roomReady.catch(() => {});
    this.actions = this.buildActions();
  }

  start() {
    void this.boot();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopLive();
    for (const off of this.unlisten.splice(0)) off();
    this.markFailed(new RoomError("network", "subscription closed"));
  }

  // -- lifecycle --------------------------------------------------------------

  private async boot() {
    try {
      this.d = await this.deps();
    } catch (e) {
      return this.fail(fromThrown(e));
    }
    if (this.closed) return;
    this.env = this.d.environment ?? browserEnvironment;
    this.refresher = createCoalescedRunner(() => this.fetchSnapshot(), {
      debounceMs: this.d.debounceMs ?? 40,
    });
    this.unlisten.push(
      this.env.on("online", () => this.onOnline()),
      this.env.on("offline", () => this.updateState()),
      this.env.on("visible", () => this.refresh()),
    );
    this.updateState();

    // Resolve the code to our room. Network trouble here is retried, not fatal.
    for (let attempt = 0; !this.closed; attempt++) {
      try {
        await this.d.ensureSession();
        const me = await this.membership(this.code);
        if (this.closed) return;
        if (!me) return this.fail(new RoomError("not_joined"));
        this.roomId = me.roomId;
        this.noteRoom(me.roomId);
        this.markReady(me.roomId);
        break;
      } catch (e) {
        const err = fromThrown(e);
        if (err.code !== "network") return this.fail(err);
        await this.sleep(backoff(attempt));
      }
    }
    if (this.closed) return;

    void this.refresh();
    this.subscribe();
    const pollMs = this.d.pollIntervalMs ?? 20_000;
    if (pollMs > 0) {
      this.poll = setInterval(() => {
        if (this.env.isOnline() && this.env.isVisible()) void this.refresh();
      }, pollMs);
    }
  }

  /** Fatal for this subscription. */
  private fail(error: RoomError) {
    if (this.closed || this.settled) return;
    this.settled = true;
    this.stopLive();
    this.markFailed(error);
    this.listener.onError(error);
  }

  /** Stop the channel, the poll and the timers (on close, failure, or a final snapshot). */
  private stopLive() {
    this.refresher?.cancel();
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.clearWatchdog();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.dropChannel();
  }

  // -- snapshot ---------------------------------------------------------------

  private refresh(): Promise<void> {
    if (this.closed || this.settled || !this.roomId || !this.refresher) return Promise.resolve();
    return this.refresher.request();
  }

  private async fetchSnapshot() {
    if (this.closed || this.settled || !this.roomId) return;
    let snapshot: RoomSnapshot;
    try {
      snapshot = parseSnapshot(await this.rpc("room_snapshot", { p_room_id: this.roomId }));
    } catch (e) {
      if (this.closed || this.settled) return;
      const err = fromThrown(e);
      if (err.code === "not_joined" || err.code === "room_not_found" || err.code === "removed")
        return this.fail(err);
      if (err.message.startsWith("unexpected room_snapshot shape")) return this.fail(err);
      this.fetchOk = false;
      this.updateState();
      if (err.code !== "network") this.log(`[room] snapshot: ${err.code}: ${err.message}`);
      // Retry with backoff while online; coming online retries at once.
      const wait = backoff(this.fetchAttempt++);
      this.later(wait, () => {
        if (this.env.isOnline()) void this.refresh();
      });
      return;
    }
    if (this.closed || this.settled) return;
    this.fetchAttempt = 0;
    this.fetchOk = true;
    this.updateState();
    const key = JSON.stringify(snapshot);
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.listener.onSnapshot(snapshot);
    }
    if (snapshot.room.status === "ended") {
      // Final. Nothing in an ended room changes, so stop listening; the
      // connection state stays where it is (the data is complete).
      this.settled = true;
      this.stopLive();
    }
  }

  // -- realtime ---------------------------------------------------------------

  private subscribe() {
    if (this.closed || this.settled || !this.roomId || !this.d) return;
    this.dropChannel();
    const gen = ++this.channelGen;
    const { supabase } = this.d;
    const room = this.roomId;
    const onChange = () => {
      if (gen === this.channelGen) void this.refresh();
    };
    // A unique topic per subscription: supabase.channel() hands back an
    // existing channel with the same topic, which would tangle React strict
    // mode's mount-unmount-mount.
    const topic = `encore:room:${room}:${gen}:${Math.random().toString(36).slice(2, 10)}`;
    const wait = this.d.waitForPostgresChanges ?? true;
    const channel = supabase
      .channel(topic, wait ? { config: { postgres_changes_options: { wait: true } } } : undefined)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "rooms", filter: `id=eq.${room}` },
        onChange,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "queue_items", filter: `room_id=eq.${room}` },
        onChange,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "participants", filter: `room_id=eq.${room}` },
        onChange,
      );
    this.channel = channel;
    this.armWatchdog();

    // Make sure the socket carries this device's token, not the publishable key.
    void Promise.resolve(supabase.realtime.setAuth())
      .catch(() => {})
      .then(() => {
        if (gen !== this.channelGen || this.closed) return;
        channel.subscribe((status, err) => {
          if (gen !== this.channelGen || this.closed || this.settled) return;
          if (status === "SUBSCRIBED") {
            this.channelUp = true;
            this.resubscribeAttempt = 0;
            this.clearWatchdog();
            this.updateState();
            void this.refresh(); // catch up on anything missed while not subscribed
            if (!this.reactionsUp) this.subscribeReactions();
            return;
          }
          this.channelUp = false;
          this.updateState();
          if (status === "CLOSED") {
            // Closed under us (not by dropChannel: that bumps the generation).
            // realtime-js does not rejoin a closed channel, so build a new one.
            this.later(backoff(this.resubscribeAttempt++), () => this.subscribe());
          } else {
            // CHANNEL_ERROR / TIMED_OUT: realtime-js retries the join itself;
            // the watchdog rebuilds the channel if that doesn't work.
            if (err && status === "CHANNEL_ERROR") this.log(`[room] channel: ${err.message}`);
            this.armWatchdog();
          }
        });
      });
  }

  private dropChannel() {
    this.channelGen++;
    this.channelUp = false;
    const ch = this.channel;
    this.channel = null;
    if (ch && this.d) void this.d.supabase.removeChannel(ch).catch(() => {});
    this.dropReactionChannel();
  }

  /**
   * INSERTs on reactions for this room, straight to onReaction. Only when the
   * listener wants them. If the join fails before it ever worked (no table
   * yet, or the network), it is dropped (one warning per client) and tried
   * again the next time the room channel subscribes.
   */
  private subscribeReactions() {
    if (this.closed || this.settled || !this.roomId || !this.d || !this.listener.onReaction) return;
    this.dropReactionChannel();
    const gen = ++this.reactionGen;
    const room = this.roomId;
    const onInsert = (payload: { new?: unknown }) => {
      if (gen !== this.reactionGen || this.closed || this.settled) return;
      const reaction = parseReactionRow(payload?.new);
      if (!reaction || this.seenReactions.has(reaction.id)) return;
      this.seenReactions.add(reaction.id);
      if (this.seenReactions.size > 500) {
        this.seenReactions.delete(this.seenReactions.values().next().value!);
      }
      this.listener.onReaction?.(reaction);
    };
    const wait = this.d.waitForPostgresChanges ?? true;
    const topic = `encore:reactions:${room}:${gen}:${Math.random().toString(36).slice(2, 10)}`;
    const channel = this.d.supabase
      .channel(topic, wait ? { config: { postgres_changes_options: { wait: true } } } : undefined)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "reactions", filter: `room_id=eq.${room}` },
        onInsert,
      );
    this.reactionChannel = channel;
    let everUp = false;
    channel.subscribe((status, err) => {
      if (gen !== this.reactionGen || this.closed || this.settled) return;
      if (status === "SUBSCRIBED") {
        everUp = true;
        this.reactionsUp = true;
        return;
      }
      this.reactionsUp = false;
      if (status === "CLOSED") {
        // Closed under us: the next room-channel SUBSCRIBED rebuilds it.
        this.reactionChannel = null;
        return;
      }
      if (!everUp) {
        // Never joined: most likely no reactions table yet. Stop realtime-js
        // retrying this join; reactions stay off until the room resubscribes.
        this.log(
          `[room] reactions channel didn't join${err ? ` (${err.message})` : ""}; off until the room resubscribes`,
        );
        this.dropReactionChannel();
      }
      // Joined once, then trouble: realtime-js rejoins it with the socket.
    });
  }

  private dropReactionChannel() {
    this.reactionGen++;
    this.reactionsUp = false;
    const ch = this.reactionChannel;
    this.reactionChannel = null;
    if (ch && this.d) void this.d.supabase.removeChannel(ch).catch(() => {});
  }

  private armWatchdog() {
    if (this.watchdog || !this.d) return;
    const ms = this.d.channelWatchdogMs ?? 15_000;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.closed || this.settled || this.channelUp) return;
      if (this.env.isOnline()) this.subscribe();
      else this.armWatchdog();
    }, ms);
  }

  private clearWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private onOnline() {
    this.updateState();
    void this.refresh();
    if (!this.channelUp && this.roomId) this.subscribe();
  }

  // -- state ------------------------------------------------------------------

  private updateState() {
    if (this.closed || this.settled) return;
    const next: ConnectionState = !this.env.isOnline()
      ? "offline"
      : this.channelUp && this.fetchOk
        ? "live"
        : this.everLive
          ? "reconnecting"
          : "connecting";
    if (next === "live") this.everLive = true;
    if (next === this.state) return;
    this.state = next;
    this.listener.onConnection(next);
  }

  // -- actions ----------------------------------------------------------------

  private buildActions(): RoomActions {
    /** One RPC on this room; resolves with what it returned. */
    const call = async (
      fn: string,
      args: (room: string) => Record<string, unknown>,
      refresh = true,
    ): Promise<unknown> => {
      const room = this.roomId ?? (await this.roomReady);
      let data: unknown;
      try {
        data = await this.rpc(fn, args(room));
      } catch (e) {
        // Removed by the host while we were looking away: the subscription is over too.
        if (e instanceof RoomError && e.code === "removed") this.fail(e);
        throw e;
      }
      // Don't wait for Realtime to show our own change (a reaction or a report doesn't show).
      if (refresh) void this.refresh();
      return data;
    };
    const act = async (fn: string, args: (room: string) => Record<string, unknown>) => {
      await call(fn, args);
    };
    return {
      addToQueue: async (videoId, options) => {
        const singer = options?.singerParticipantId;
        if (singer !== undefined && (typeof singer !== "string" || !UUID.test(singer))) {
          throw new RoomError("not_allowed", "not a participant id");
        }
        const special = options?.special;
        if (special !== undefined && !(QUEUE_SPECIALS as readonly unknown[]).includes(special)) {
          throw new RoomError("unknown", "not a special song kind");
        }
        const data = await call("add_to_queue", (r) => {
          const args: Record<string, unknown> = { p_room_id: r, p_video_id: videoId };
          // Only when given, so a plain add is the two-argument call it always was.
          if (options?.singerName !== undefined) args.p_singer_name = options.singerName;
          if (singer !== undefined) args.p_singer_participant_id = singer;
          if (special !== undefined) args.p_special = special;
          return args;
        });
        // add_to_queue returns the new queue_items row (an array of one through PostgREST).
        const row = (Array.isArray(data) ? data[0] : data) as { id?: unknown } | null | undefined;
        const itemId = row?.id;
        if (typeof itemId !== "string" || !UUID.test(itemId)) {
          throw new RoomError("unknown", "add_to_queue returned no item id");
        }
        return { itemId };
      },
      removeFromQueue: (itemId) => act("remove_queue_item", () => ({ p_item_id: itemId })),
      moveInQueue: (itemId, beforeItemId) =>
        act("move_queue_item", () => ({ p_item_id: itemId, p_before_item_id: beforeItemId })),
      setPlayback: (state) => act("set_playback", (r) => ({ p_room_id: r, p_state: state })),
      restartSong: () => act("restart_song", (r) => ({ p_room_id: r })),
      skipSong: (expectedItemId) =>
        act("skip_song", (r) => ({ p_room_id: r, p_expected_item_id: expectedItemId ?? null })),
      setLocked: (locked) => act("set_locked", (r) => ({ p_room_id: r, p_locked: locked })),
      setTheme: (themeId) => act("set_theme", (r) => ({ p_room_id: r, p_theme_id: themeId })),
      openRoom: () => act("open_room", (r) => ({ p_room_id: r })),
      endRoom: () => act("end_room", (r) => ({ p_room_id: r })),
      reportSong: async (videoId, reason, note) => {
        if (!(REPORT_REASONS as readonly string[]).includes(reason)) {
          throw new RoomError("unknown", "not a report reason");
        }
        if (note !== undefined && typeof note !== "string") {
          throw new RoomError("unknown", "note must be text");
        }
        await call(
          "report_song",
          (r) => {
            const args: Record<string, unknown> = {
              p_room_id: r,
              p_video_id: videoId,
              p_reason: reason,
            };
            if (note !== undefined) args.p_note = note;
            return args;
          },
          false,
        );
      },
      react: async (emoji) => {
        if (!(REACTION_EMOJI as readonly string[]).includes(emoji)) {
          throw new RoomError("unknown", "not a reaction emoji");
        }
        await call("send_reaction", (r) => ({ p_room_id: r, p_emoji: emoji }), false);
      },
      rateSong: async (itemId, score) => {
        if (!Number.isInteger(score) || score < 1 || score > 5) {
          throw new RoomError("unknown", "score must be 1 to 5");
        }
        if (!UUID.test(itemId)) throw new RoomError("rating_closed", "not a queue item id");
        await act("rate_song", () => ({ p_item_id: itemId, p_score: score }));
      },
      removeParticipant: (participantId) =>
        act("remove_participant", (r) => ({ p_room_id: r, p_participant_id: participantId })),
      rotateHostKey: async () => {
        const data = await call("rotate_host_key", (r) => ({ p_room_id: r }), false);
        if (typeof data !== "string" || !/^[0-9a-f]{32,128}$/.test(data)) {
          throw new RoomError("unknown", "rotate_host_key returned no key");
        }
        return { hostKey: data };
      },
      demoteHost: async (participantId) => {
        if (typeof participantId !== "string" || !UUID.test(participantId)) {
          throw new RoomError("not_allowed", "not a participant id");
        }
        await act("demote_host", (r) => ({ p_room_id: r, p_participant_id: participantId }));
      },
      getHostKey: async () => {
        const data = await call("get_host_key", (r) => ({ p_room_id: r }), false);
        if (typeof data !== "string" || !/^[0-9a-f]{32,128}$/.test(data)) {
          throw new RoomError("unknown", "get_host_key returned no key");
        }
        return { hostKey: data };
      },
      // p_allow_midnight_song (0016) is sent only when true, so a call that
      // doesn't need it works on a database from before 0016 too.
      advanceQueue: (expectedItemId, outcome, options) =>
        act("advance_queue", (r) => ({
          p_room_id: r,
          p_expected_item_id: expectedItemId,
          p_outcome: outcome,
          ...(options?.allowMidnightSong === true ? { p_allow_midnight_song: true } : {}),
        })),
      /**
       * POST /api/media/ticket {roomId, itemId} -> {audioUrl, cdgUrl, expiresAt}.
       * The route decides who may (the room's TV, the item playing now). Asking
       * again is harmless, so a dropped connection is retried once.
       */
      getMedia: async (itemId) => {
        if (typeof itemId !== "string" || !UUID.test(itemId)) {
          throw new RoomError("song_not_found", "not a queue item id");
        }
        const roomId = this.roomId ?? (await this.roomReady);
        const ask = () =>
          this.callApi("/api/media/ticket", { roomId, itemId }, MEDIA_TICKET_TIMEOUT_MS);
        try {
          let answer: unknown;
          try {
            answer = await ask();
          } catch (e) {
            if (!(e instanceof RoomError && e.code === "network") || this.closed) throw e;
            await sleep(400);
            answer = await ask();
          }
          return parseMediaUrls(answer);
        } catch (e) {
          if (e instanceof RoomError && e.code === "removed") this.fail(e);
          throw e;
        }
      },
    };
  }

  // -- timers -----------------------------------------------------------------

  private later(ms: number, fn: () => void) {
    if (this.closed || this.settled) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed && !this.settled) fn();
    }, ms);
    this.timers.add(t);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.closed) return resolve();
      const t = setTimeout(() => {
        this.timers.delete(t);
        resolve();
      }, ms);
      this.timers.add(t);
    });
  }
}

/** 1 s, 2 s, 4 s ... capped at 15 s, with a little jitter so phones don't retry in lockstep. */
function backoff(attempt: number): number {
  const base = Math.min(15_000, 1_000 * 2 ** Math.min(attempt, 4));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
