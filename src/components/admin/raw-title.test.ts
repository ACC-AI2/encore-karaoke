import { describe, expect, it } from "vitest";
import { parseSegments } from "./raw-title";

describe("parseSegments", () => {
  it("marks the artist and song inside the raw title", () => {
    expect(
      parseSegments("Wham! - Last Christmas (Karaoke Version)", "Wham!", "Last Christmas"),
    ).toEqual([
      { text: "Wham!", kind: "artist" },
      { text: " - ", kind: null },
      { text: "Last Christmas", kind: "song" },
      { text: " (Karaoke Version)", kind: null },
    ]);
  });

  it("is case-insensitive and keeps the title's own text", () => {
    const s = parseSegments("ABBA - DANCING QUEEN", "Abba", "Dancing Queen");
    expect(s.map((x) => x.text).join("")).toBe("ABBA - DANCING QUEEN");
    expect(s.filter((x) => x.kind).map((x) => x.kind)).toEqual(["artist", "song"]);
  });

  it("leaves a field unmarked when it isn't in the title", () => {
    expect(parseSegments("Some Title", "Nobody", "Some Title")).toEqual([
      { text: "Some Title", kind: "song" },
    ]);
    expect(parseSegments("Hello", null, "Elsewhere")).toEqual([{ text: "Hello", kind: null }]);
  });

  it("finds the song after the artist when the artist contains it", () => {
    const s = parseSegments("Queen - Queen of Hearts", "Queen", "Queen of Hearts");
    expect(s).toEqual([
      { text: "Queen", kind: "artist" },
      { text: " - ", kind: null },
      { text: "Queen of Hearts", kind: "song" },
    ]);
  });
});
