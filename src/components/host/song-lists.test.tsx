import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SongList } from "@/lib/room/types";
import { SongLists } from "./song-lists";

const list = (id: string, description: string | null, themeId: string | null = null): SongList =>
  ({ id, title: `List ${id}`, description, themeId, songCount: 3 }) as SongList;

describe("SongLists cards", () => {
  it("never show the theme-list seed's note or marker, old wording or new", () => {
    render(
      <SongLists
        lists={[
          list(
            "a",
            "Picked by the theme-list seed from the theme's featured songs. (seed 0123456789abcdef)",
            "christmas",
          ),
          list("b", "Songs for the New Year theme. (seed fedcba9876543210)", "new-year"),
          list("c", "Everyone knows the words."),
        ]}
        themeId="christmas"
        addButton={() => null}
        openId={null}
        onOpen={() => {}}
      />,
    );
    const cards = screen.getAllByTestId("song-list-card");
    expect(cards[0]).not.toHaveTextContent(/seed/i);
    expect(cards[0]).toHaveTextContent("List a3 songs");
    expect(cards[1]).toHaveTextContent("Songs for the New Year theme.");
    expect(cards[1]).not.toHaveTextContent("(seed");
    expect(cards[2]).toHaveTextContent("Everyone knows the words.");
  });
});
