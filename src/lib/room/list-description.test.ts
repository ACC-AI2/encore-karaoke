import { describe, expect, it } from "vitest";
import { shownListDescription } from "./list-description";

describe("shownListDescription: the seed's marker is never shown", () => {
  it("drops the marker after the seed's line for guests", () => {
    expect(shownListDescription("Songs for the Christmas theme. (seed 0123456789abcdef)")).toBe(
      "Songs for the Christmas theme.",
    );
  });

  it("the older seeded text (in the real database) reads as no description", () => {
    expect(
      shownListDescription(
        "Picked by the theme-list seed from the theme's featured songs. (seed 9f2c4e1a7b3d5f60)",
      ),
    ).toBeNull();
  });

  it("a curator's own line is untouched; empty is none", () => {
    expect(shownListDescription("Carols and Christmas pop.")).toBe("Carols and Christmas pop.");
    expect(shownListDescription("We sang these at the (seed) party")).toBe(
      "We sang these at the (seed) party",
    );
    expect(shownListDescription("")).toBeNull();
    expect(shownListDescription(null)).toBeNull();
  });
});
