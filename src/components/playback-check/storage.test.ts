import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHANGE_EVENT,
  STORAGE_KEY,
  chipText,
  chipTone,
  clearRecord,
  formatCheckDate,
  makeRecord,
  parseRecord,
  playbackStatus,
  readRecord,
  saveRecord,
  type PlaybackCheckRecord,
} from "./storage";

// Local noon: the chip shows the viewer's own date, so the test uses local dates and holds
// in every time zone (noon stays on its day across a daylight-saving change).
const NOW = new Date(2026, 10, 28, 12);
const ORIGIN = "http://karaoke-box.example.ts.net:4001";
const daysAgo = (d: number) => new Date(2026, 10, 28 - d, 12);

function rec(outcome: "ads" | "no-ads", at: Date): PlaybackCheckRecord {
  return makeRecord(outcome, { now: at, origin: ORIGIN, videoId: "H9jyacXmVTQ" });
}

afterEach(() => {
  localStorage.clear();
});

describe("parseRecord", () => {
  it("round-trips a saved record", () => {
    const r = rec("no-ads", NOW);
    expect(parseRecord(JSON.stringify(r))).toEqual(r);
  });
  it("treats missing, broken or foreign data as not checked", () => {
    expect(parseRecord(null)).toBeNull();
    expect(parseRecord("not json")).toBeNull();
    expect(parseRecord("42")).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec("ads", NOW), version: 2 }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec("ads", NOW), outcome: "maybe" }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec("ads", NOW), checkedAt: "yesterday" }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...rec("ads", NOW), origin: 1 }))).toBeNull();
  });
  it("tolerates a missing video id", () => {
    const withoutVideo: Partial<PlaybackCheckRecord> = rec("ads", NOW);
    delete withoutVideo.videoId;
    expect(parseRecord(JSON.stringify(withoutVideo))?.videoId).toBeNull();
  });
});

describe("saving", () => {
  it("stores under the versioned key and tells same-tab listeners", () => {
    const heard = vi.fn();
    window.addEventListener(CHANGE_EVENT, heard);
    expect(saveRecord(rec("ads", NOW))).toBe(true);
    expect(STORAGE_KEY).toBe("encore:playback-check:v1");
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).outcome).toBe("ads");
    expect(readRecord()?.outcome).toBe("ads");
    clearRecord();
    expect(readRecord()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(2);
    window.removeEventListener(CHANGE_EVENT, heard);
  });
  it("survives a browser that refuses storage", () => {
    const refusing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(saveRecord(rec("ads", NOW), refusing)).toBe(false);
    expect(readRecord(refusing)).toBeNull();
    expect(() => clearRecord(refusing)).not.toThrow();
    expect(saveRecord(rec("ads", NOW), null)).toBe(false);
  });
});

describe("status and chip", () => {
  it("reads 'not checked' with no record", () => {
    const s = playbackStatus(null, NOW);
    expect(s.kind).toBe("unchecked");
    expect(chipText(s, NOW)).toBe("Not checked on this device");
    expect(chipTone(s)).toBe("neutral");
  });
  it("says what the check found and when, never more", () => {
    const ok = playbackStatus(rec("no-ads", NOW), NOW);
    expect(chipText(ok, NOW)).toBe("No ads when checked on 28 Nov");
    expect(chipTone(ok)).toBe("ok");
    const ads = playbackStatus(rec("ads", daysAgo(3)), NOW);
    expect(chipText(ads, NOW)).toBe("Ads played when checked on 25 Nov");
    expect(chipTone(ads)).toBe("warn");
  });
  it("goes stale after 14 days", () => {
    // Exactly 14 days (in ms, as the rule counts): not yet stale.
    const fourteen = new Date(NOW.getTime() - 14 * 86_400_000);
    expect(playbackStatus(rec("no-ads", fourteen), NOW)).toMatchObject({ stale: false });
    const old = playbackStatus(rec("no-ads", daysAgo(15)), NOW);
    expect(old).toMatchObject({ kind: "no-ads", stale: true });
    expect(chipText(old, NOW)).toBe("No ads when checked on 13 Nov, over two weeks ago");
    expect(chipTone(old)).toBe("neutral");
  });
  it("treats a date in the future (a wrong clock) as stale", () => {
    const s = playbackStatus(rec("no-ads", new Date(NOW.getTime() + 3 * 86_400_000)), NOW);
    expect(s).toMatchObject({ stale: true });
  });
  it("adds the year only when it differs", () => {
    expect(formatCheckDate(new Date(2026, 0, 5, 12), NOW)).toBe("5 Jan");
    expect(formatCheckDate(new Date(2025, 11, 30, 12), NOW)).toBe("30 Dec 2025");
  });
});
