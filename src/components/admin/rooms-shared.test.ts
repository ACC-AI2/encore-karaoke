import { describe, expect, it, vi } from "vitest";
import type { NowPlaying } from "@/lib/admin/rooms-model";

vi.mock("@/lib/admin/actions/rooms", () => ({}));
const { howFarIn, songTitle } = await import("./rooms-shared");

const NOW = Date.parse("2026-11-30T20:00:00Z");
const playing = (secondsAgo: number | null, durationSeconds: number | null): NowPlaying => ({
  itemId: "i",
  videoId: "vid00000001",
  song: "Sabotage",
  artist: "Beastie Boys",
  rawTitle: null,
  singer: "Nok",
  special: null,
  startedAt: secondsAgo === null ? null : new Date(NOW - secondsAgo * 1000).toISOString(),
  durationSeconds,
});

describe("howFarIn", () => {
  it.each([
    [83, 245, false, "~1:23 of 4:05"],
    [83, null, false, "~1:23"],
    [83, 245, true, "paused, started 1:23 ago of 4:05"],
    [250, 245, false, "~4:05 of 4:05"], // a few seconds over: the TV is about to move on
    [20 * 60, 191, false, "started 20:00 ago, longer than the song (3:11)"],
  ])("%is in, %s long, paused %s → %s", (ago, len, paused, want) => {
    expect(howFarIn(playing(ago, len), NOW, paused)).toBe(want);
  });

  it("no start time: nothing to say", () => {
    expect(howFarIn(playing(null, 200), NOW, false)).toBeNull();
  });
});

describe("songTitle", () => {
  it("artist and song, song alone, the raw title, or the id", () => {
    const base = { videoId: "vid00000001", rawTitle: "Raw - Title" };
    expect(songTitle({ ...base, artist: "A", song: "S" })).toBe("A – S");
    expect(songTitle({ ...base, artist: null, song: "S" })).toBe("S");
    expect(songTitle({ ...base, artist: null, song: null })).toBe("Raw - Title");
    expect(songTitle({ ...base, rawTitle: null, artist: null, song: null })).toBe("vid00000001");
  });
});
