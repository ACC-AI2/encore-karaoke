import { describe, expect, it } from "vitest";
import { RoomError } from "@/lib/room/types";
import { addErrorText } from "./add-panel";

describe("addErrorText (what a phone says when an add is refused)", () => {
  it("names the broken rule for a typed singer name", () => {
    const zwsp = String.fromCharCode(0x200b);
    expect(addErrorText(new RoomError("invalid_name"), true, `Gran${zwsp}dma`)).toMatch(
      /hidden character/,
    );
  });

  it("explains a participant whose own name looks like a marker", () => {
    expect(addErrorText(new RoomError("invalid_name"), true, undefined, "Everyone!")).toBe(
      "“Everyone!” looks like the carol or midnight name, so a song can't go under it. Type another name for them in Singer.",
    );
  });

  it("tells a guest a library song can't play on this TV", () => {
    expect(addErrorText(new RoomError("tv_not_trusted"), false)).toMatch(/ask the host/);
  });
});
