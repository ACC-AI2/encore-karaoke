/**
 * Shared shapes for the lighting bridge.
 *
 * LightingSnapshot is what the bridge reads about the room it follows. It is not
 * the app's RoomSnapshot (src/lib/room/types.ts): that one is built for a joined
 * device (`me`, `myRating`) by the room_snapshot RPC, which the service role
 * can't call. The bridge reads the tables directly (./room-source.ts), and only
 * what the cues need.
 */
import type { Rgb } from "./colour";

export interface LightingSnapshot {
  room: {
    id: string;
    code: string;
    themeId: string;
    status: "lobby" | "open" | "ended";
    currentItemId: string | null;
    playback: "idle" | "playing" | "paused";
  };
  participants: {
    id: string;
    displayName: string;
    colour: string;
    role: "tv" | "host" | "guest";
  }[];
  /** The playing item and the most recently finished ones. */
  items: {
    id: string;
    status: "queued" | "playing" | "done" | "skipped" | "failed" | "removed";
    participantId: string;
    singerName: string;
    /** ms since epoch, server time; null until it began. */
    startedAt: number | null;
    /** Mean of the room's 1-5 ratings so far; null until someone rates. */
    crowdScore: number | null;
    ratingCount: number;
    /** Who sings it, when queued for someone in the room (migration 0015); else null. */
    singerParticipantId: string | null;
    /** The everyone song, the closing carol or the midnight song (migration 0015); else null. */
    special: "everyone" | "closing_carol" | "midnight" | null;
  }[];
}

export type LightService = "turn_on" | "turn_off";

/** One Home Assistant service call, for one light (or one scene standing in for it). */
export interface Command {
  /** The light this command is for: what is rate-limited and checked against the roles file. */
  entity: string;
  /** What is called: the light itself, or a scene the roles file names for it. */
  target: string;
  domain: "light" | "scene";
  service: LightService;
  data: {
    rgb_color?: Rgb;
    /** 0-255 */
    brightness?: number;
    /** seconds */
    transition?: number;
    effect?: string;
    color_temp_kelvin?: number;
  };
}

/** Commands sent together. */
export interface Frame {
  /** ms since epoch */
  at: number;
  commands: Command[];
  /**
   * Part of a flash (flash, pulse, burst): send it now or never. Every flash is an
   * `on` frame and its `off` frame sharing one id; only `on` frames count towards
   * the flash limit.
   */
  flash?: { id: string; phase: "on" | "off" };
  /** What this frame is, for the log. */
  label: string;
}

/** A frame before it is scheduled: `offsetMs` after the cue. */
export type PlannedFrame = Omit<Frame, "at"> & { offsetMs: number };
