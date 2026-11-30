/**
 * Where the bridge reads rooms from. Read only: the bridge never writes to the
 * database (if the bridge is down the party still works, and it must
 * never be able to break one).
 *
 * The Supabase source uses the server's secret key (service role) and reads the
 * tables directly: the room_snapshot RPC is built for a joined device. Changes
 * come from Realtime postgres_changes: with no room followed, on every `rooms`
 * row (a party may be starting); once one is chosen, on that room's `rooms` row,
 * `queue_items` and `participants` only (a slow poll re-picks).
 * Each event only asks the bridge to refetch (as the app's room client does), so
 * a missed event costs nothing but latency, and the bridge also polls. A channel
 * that closes or errors is rebuilt with backoff; the log says so once per change
 * of state.
 */
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { isLive, LIVE_WINDOW_MS, type RoomCandidate, type RoomsMode } from "./room-pick";
import type { LightingSnapshot } from "./types";

export interface RoomSource {
  /** Live rooms the lights may follow (`trusted`: only rooms whose TV is a trusted screen). */
  candidates(
    now: number,
    mode: RoomsMode,
  ): Promise<{ rooms: RoomCandidate[]; anyTrustedScreen: boolean }>;
  snapshot(roomId: string, now: number): Promise<LightingSnapshot | null>;
  /**
   * Call `onChange` on changes that matter: with a followed room, that room and its
   * queue and people only; with none, any room (a party may be starting).
   */
  watch(roomId: string | null, onChange: () => void): () => void;
}

const ts = z.string().transform((s, ctx) => {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) ctx.addIssue({ code: "custom", message: "not a timestamp" });
  return t;
});
const numeric = z.preprocess(
  (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v),
  z.number().nullable(),
);

const roomRow = z.object({
  id: z.string(),
  code: z.string(),
  theme_id: z.string(),
  status: z.enum(["lobby", "open", "ended"]),
  created_at: ts,
  opened_at: ts.nullable(),
  last_activity_at: ts,
});
const fullRoomRow = roomRow.extend({
  current_item_id: z.string().nullable(),
  playback: z.enum(["idle", "playing", "paused"]),
});
const tvRow = z.object({ room_id: z.string(), user_id: z.string() });
const trustedRow = z.object({ user_id: z.string() });
const participantRow = z.object({
  id: z.string(),
  display_name: z.string(),
  colour: z.string(),
  role: z.enum(["tv", "host", "guest"]),
});
const itemRow = z.object({
  id: z.string(),
  status: z.enum(["queued", "playing", "done", "skipped", "failed", "removed"]),
  participant_id: z.string(),
  singer_name: z.string(),
  started_at: ts.nullable(),
  crowd_score: numeric.optional().default(null),
  rating_count: z.number().int().optional().default(0),
  // Migration 0015; absent before it is applied.
  singer_participant_id: z.string().nullable().optional().default(null),
  special: z.enum(["everyone", "closing_carol", "midnight"]).nullable().optional().default(null),
});

const ITEM_COLUMNS =
  "id, status, participant_id, singer_name, started_at, crowd_score, rating_count";
const PARTY_COLUMNS = `${ITEM_COLUMNS}, singer_participant_id, special`;
/** After finding the 0015 columns missing, look again this much later. */
const COLUMNS_RETRY_MS = 30 * 60_000;

function rows<S extends z.ZodType>(schema: S, data: unknown, what: string): z.output<S>[] {
  const r = z.array(schema).safeParse(data ?? []);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`unexpected ${what} rows: ${i?.path.join(".")}: ${i?.message}`);
  }
  return r.data;
}

type PgError = { code?: string; message: string } | null;

function check(error: PgError, what: string): void {
  if (error) throw new Error(`${what}: ${error.message}${error.code ? ` (${error.code})` : ""}`);
}

/** A selected column isn't there (a migration not applied yet). */
const isMissingColumn = (e: PgError) =>
  !!e &&
  (e.code === "42703" || e.code === "PGRST204" || /column .* does not exist/i.test(e.message));

/** The table isn't there (a migration not applied yet). */
const isMissingTable = (e: PgError) =>
  !!e &&
  (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache/i.test(e.message));

export function createSupabaseRoomSource(
  db: SupabaseClient,
  log: (line: string) => void,
): RoomSource {
  let warnedNoTrusted = false;
  // Migration 0015's singer_participant_id and special: until a read finds them
  // missing, ask for them; then read without them (one log line) and look again
  // every 30 minutes, so applying 0015 needs no restart.
  let partyColumnsMissingAt: number | null = null;
  // Realtime up or down, across every watch() (one line per change, not per channel).
  let up: boolean | null = null;
  const say = (now: boolean, why: string) => {
    if (up === now) return;
    up = now;
    log(now ? "Realtime subscribed" : `Realtime down (${why}); polling until it is back`);
  };

  const itemsQuery = (roomId: string, columns: string) =>
    db
      .from("queue_items")
      .select(columns)
      .eq("room_id", roomId)
      .in("status", ["playing", "done", "skipped", "failed"])
      .order("updated_at", { ascending: false })
      .limit(10);

  async function readItems(roomId: string, now: number) {
    const tryParty =
      partyColumnsMissingAt === null || now - partyColumnsMissingAt >= COLUMNS_RETRY_MS;
    if (tryParty) {
      const q = await itemsQuery(roomId, PARTY_COLUMNS);
      if (!isMissingColumn(q.error)) {
        if (partyColumnsMissingAt !== null && !q.error)
          log("queue_items has singer_participant_id and special now (migration 0015): using them");
        if (!q.error) partyColumnsMissingAt = null;
        return q;
      }
      if (partyColumnsMissingAt === null)
        log(
          "queue_items has no singer_participant_id/special yet (migration 0015 not applied): using the adder's colour",
        );
      partyColumnsMissingAt = now;
    }
    return itemsQuery(roomId, ITEM_COLUMNS);
  }

  return {
    async candidates(now, mode) {
      const since = new Date(now - LIVE_WINDOW_MS).toISOString();
      const t = await db
        .from("trusted_tv_devices")
        .select("user_id")
        .is("revoked_at", null)
        .limit(500);
      let trusted = new Set<string>();
      if (t.error && isMissingTable(t.error)) {
        if (!warnedNoTrusted) log("trusted_tv_devices not in the database yet: no trusted screen");
        warnedNoTrusted = true;
      } else {
        check(t.error, "trusted_tv_devices");
        trusted = new Set(rows(trustedRow, t.data, "trusted_tv_devices").map((x) => x.user_id));
      }

      // Trusted (the default): start from the trusted screens, then their rooms, so the
      // query never sees a stranger's room at all and any number of them can't push the
      // household's party out of the result. (There is no foreign key from participants
      // to trusted_tv_devices for PostgREST to join on; three filtered reads do the same.)
      let tvs: z.output<typeof tvRow>[] = [];
      let live: z.output<typeof roomRow>[] = [];
      if (mode === "trusted") {
        if (trusted.size === 0) return { rooms: [], anyTrustedScreen: false };
        const p = await db
          .from("participants")
          .select("room_id, user_id")
          .eq("role", "tv")
          .in("user_id", [...trusted])
          .order("joined_at", { ascending: false })
          .limit(50);
        check(p.error, "participants");
        tvs = rows(tvRow, p.data, "participants");
        const ids = [...new Set(tvs.map((x) => x.room_id))];
        if (ids.length) {
          const r = await db
            .from("rooms")
            .select("id, code, theme_id, status, created_at, opened_at, last_activity_at")
            .in("id", ids)
            .in("status", ["lobby", "open"])
            .gt("last_activity_at", since);
          check(r.error, "rooms");
          live = rows(roomRow, r.data, "rooms");
        }
      } else {
        // "any" (testing only): the newest live rooms, whoever made them.
        const r = await db
          .from("rooms")
          .select("id, code, theme_id, status, created_at, opened_at, last_activity_at")
          .in("status", ["lobby", "open"])
          .gt("last_activity_at", since)
          .order("created_at", { ascending: false })
          .limit(20);
        check(r.error, "rooms");
        live = rows(roomRow, r.data, "rooms");
        const ids = live.map((x) => x.id);
        if (ids.length) {
          const p = await db
            .from("participants")
            .select("room_id, user_id")
            .in("room_id", ids)
            .eq("role", "tv");
          check(p.error, "participants");
          tvs = rows(tvRow, p.data, "participants");
        }
      }
      const rooms: RoomCandidate[] = live.map((x) => ({
        id: x.id,
        code: x.code,
        themeId: x.theme_id,
        status: x.status,
        createdAt: x.created_at,
        openedAt: x.opened_at,
        lastActivityAt: x.last_activity_at,
        tvTrusted: tvs.some((v) => v.room_id === x.id && trusted.has(v.user_id)),
      }));
      return { rooms, anyTrustedScreen: trusted.size > 0 };
    },

    async snapshot(roomId, now) {
      const r = await db
        .from("rooms")
        .select(
          "id, code, theme_id, status, created_at, opened_at, last_activity_at, current_item_id, playback",
        )
        .eq("id", roomId)
        .maybeSingle();
      check(r.error, "rooms");
      if (!r.data) return null;
      const room = rows(fullRoomRow, [r.data], "rooms")[0];
      const [p, q] = await Promise.all([
        db
          .from("participants")
          .select("id, display_name, colour, role")
          .eq("room_id", roomId)
          .is("removed_at", null),
        readItems(roomId, now),
      ]);
      check(p.error, "participants");
      check(q.error, "queue_items");
      const live = isLive(
        {
          ...room,
          themeId: room.theme_id,
          createdAt: room.created_at,
          openedAt: room.opened_at,
          lastActivityAt: room.last_activity_at,
          tvTrusted: false,
        },
        now,
      );
      return {
        room: {
          id: room.id,
          code: room.code,
          themeId: room.theme_id,
          // Idle for 12 hours counts as ended, as everywhere in the app.
          status: live ? room.status : "ended",
          currentItemId: live ? room.current_item_id : null,
          playback: live ? room.playback : "idle",
        },
        participants: rows(participantRow, p.data, "participants").map((x) => ({
          id: x.id,
          displayName: x.display_name,
          colour: x.colour,
          role: x.role,
        })),
        items: rows(itemRow, q.data, "queue_items").map((x) => ({
          id: x.id,
          status: x.status,
          participantId: x.participant_id,
          singerName: x.singer_name,
          startedAt: x.started_at,
          crowdScore: x.crowd_score,
          ratingCount: x.rating_count,
          singerParticipantId: x.singer_participant_id,
          special: x.special,
        })),
      };
    },

    watch(roomId, onChange) {
      let closed = false;
      let channel: RealtimeChannel | null = null;
      let attempt = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const build = () => {
        if (closed) return;
        const topic = `encore:bridge:${roomId ?? "rooms"}:${Math.random().toString(36).slice(2, 8)}`;
        let ch = db
          .channel(topic)
          .on(
            "postgres_changes",
            roomId
              ? { event: "*", schema: "public", table: "rooms", filter: `id=eq.${roomId}` }
              : { event: "*", schema: "public", table: "rooms" },
            onChange,
          );
        if (roomId)
          ch = ch
            .on(
              "postgres_changes",
              {
                event: "*",
                schema: "public",
                table: "queue_items",
                filter: `room_id=eq.${roomId}`,
              },
              onChange,
            )
            .on(
              "postgres_changes",
              {
                event: "*",
                schema: "public",
                table: "participants",
                filter: `room_id=eq.${roomId}`,
              },
              onChange,
            );
        channel = ch;
        ch.subscribe((status, err) => {
          if (closed || channel !== ch) return;
          if (status === "SUBSCRIBED") {
            attempt = 0;
            say(true, "");
            onChange(); // catch up on anything missed
            return;
          }
          say(false, err?.message ?? status.toLowerCase());
          if (status === "CLOSED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            channel = null;
            void db.removeChannel(ch).catch(() => {});
            const wait = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6));
            timer = setTimeout(build, wait);
          }
        });
      };
      build();
      return () => {
        closed = true;
        if (timer) clearTimeout(timer);
        if (channel) void db.removeChannel(channel).catch(() => {});
        channel = null;
      };
    },
  };
}
