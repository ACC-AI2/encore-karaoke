import { describe, expect, it, vi } from "vitest";
import { RoomError } from "@/lib/room/types";

vi.mock("@/lib/library/screen-status", () => ({ getScreenStatus: vi.fn() }));
const { screenLineText } = await import("./screen-line");
const { addErrorText } = await import("../phone/add-panel");

describe("trusted screens: what people are told", () => {
  it("the TV start line: allowed, not allowed, not on this network", () => {
    expect(screenLineText({ trusted: true, label: "Living room TV", network: "ok" })).toBe(
      "Your own karaoke files: allowed on this screen (“Living room TV”)",
    );
    expect(screenLineText({ trusted: false, label: null, network: "ok" })).toBe(
      "Your own karaoke files: not allowed on this screen (set up in Admin → Files)",
    );
    expect(screenLineText({ trusted: true, label: null, network: "blocked" })).toBe(
      "Your own karaoke files: not available on this network",
    );
  });

  it("a refused file song: the host learns what to do, a guest that it can't be queued here", () => {
    const e = new RoomError("tv_not_trusted");
    // The host reads it on a phone: "this screen" would be the phone.
    expect(addErrorText(e, true)).toBe(
      "The TV isn't set up to play your own karaoke files. To allow it, open Admin → Files on the TV's browser.",
    );
    expect(addErrorText(e, true)).not.toContain("this screen");
    expect(addErrorText(e, false)).toBe(
      "Songs from the household's own files can't be queued on this TV. Pick a YouTube version, or ask the host.",
    );
    expect(addErrorText(new RoomError("already_queued"), false)).toContain("already queued");
  });
});
