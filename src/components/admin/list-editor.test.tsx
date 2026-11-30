/**
 * The song-list editor and the lists page with the server actions faked: keyboard and
 * button reordering saves one final order, remove, the "Add songs" search (songs
 * already in the list can't be ticked), and the in-page delete confirmation.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminSongListDetail } from "@/lib/admin/actions/lists";

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh, replace: vi.fn() }),
}));

const actions = vi.hoisted(() => ({
  reorderListSongs: vi.fn(),
  removeSongsFromList: vi.fn(),
  saveSongList: vi.fn(),
  searchSongsForList: vi.fn(),
  addSongsToList: vi.fn(),
  deleteSongList: vi.fn(),
  reorderSongLists: vi.fn(),
  getSongLists: vi.fn(),
  getSongList: vi.fn(),
}));
vi.mock("@/lib/admin/actions/lists", () => actions);

const { ListEditor } = await import("./list-editor");
const { ListsView } = await import("./lists-view");

const ID = "6f1c1e9e-2f0b-4c56-9a3e-2b1f0f7c0a11";
const item = (videoId: string, song: string, playable = true) => ({
  videoId,
  position: 0,
  song,
  artist: "Artist",
  rawTitle: song,
  channelTitle: "Sing King",
  durationSeconds: 200,
  thumbnailUrl: null,
  playable,
});
const LIST = {
  id: ID,
  title: "Christmas",
  description: null,
  themeId: "christmas",
  published: false,
  position: 1,
  songCount: 3,
  playableCount: 2,
  updatedAt: "2026-11-28T10:00:00Z",
};
const DETAIL: AdminSongListDetail = {
  list: LIST,
  items: [
    item("aaaaaaaaaaa", "One"),
    item("bbbbbbbbbbb", "Two", false),
    item("ccccccccccc", "Three"),
  ],
};
const THEMES = [
  { id: "classic", name: "Stage" },
  { id: "christmas", name: "Christmas" },
];
const row = (videoId: string, song: string) => ({
  videoId,
  channelId: null,
  channelTitle: "Sing King",
  channelStarred: false,
  rawTitle: song,
  artist: "Wham!",
  song,
  versionTags: [],
  durationSeconds: 200,
  language: null,
  embeddable: true,
  hidden: false,
  locked: false,
  note: null,
  source: "sync",
  publishedAt: null,
  thumbnailUrl: null,
  openReports: 0,
});

const order = () =>
  within(screen.getByRole("list", { name: "Songs in this list" }))
    .getAllByRole("listitem")
    .map((li) => li.getAttribute("data-testid")!.replace("item-", ""));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const f of Object.values(actions)) f.mockReset();
  actions.searchSongsForList.mockResolvedValue({
    ok: true,
    data: {
      rows: [row("aaaaaaaaaaa", "One"), row("ddddddddddd", "Last Christmas")],
      total: 2,
      page: 1,
    },
  });
  actions.reorderListSongs.mockResolvedValue({ ok: true, data: { count: 3 } });
});
afterEach(() => {
  vi.useRealTimers();
});

async function settle(ms = 700) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("ListEditor", () => {
  it("shows the songs in order, with a can't-play mark", async () => {
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    expect(order()).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]);
    expect(within(screen.getByTestId("item-bbbbbbbbbbb")).getByText("Can't play")).toBeVisible();
    expect(within(screen.getByTestId("item-aaaaaaaaaaa")).queryByText("Can't play")).toBeNull();
    expect(screen.getByTestId("list-counts")).toHaveTextContent("3 songs · 2 playable");
  });

  it("arrow keys on the handle and the buttons move songs; one save of the final order", async () => {
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    const handle = screen.getByRole("button", { name: /^Reorder Three/ });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(order()).toEqual(["aaaaaaaaaaa", "ccccccccccc", "bbbbbbbbbbb"]);
    fireEvent.click(screen.getByRole("button", { name: "Move Two to the top" }));
    expect(order()).toEqual(["bbbbbbbbbbb", "aaaaaaaaaaa", "ccccccccccc"]);
    fireEvent.click(screen.getByRole("button", { name: "Move One down" }));
    expect(order()).toEqual(["bbbbbbbbbbb", "ccccccccccc", "aaaaaaaaaaa"]);
    expect(screen.getByText(/One moved to position 3 of 3/)).toBeInTheDocument();
    // Remove waits for the order to save.
    expect(screen.getByRole("button", { name: "Remove One from the list" })).toBeDisabled();
    expect(actions.reorderListSongs).not.toHaveBeenCalled();
    await settle();
    expect(actions.reorderListSongs).toHaveBeenCalledTimes(1);
    expect(actions.reorderListSongs).toHaveBeenCalledWith({
      id: ID,
      videoIds: ["bbbbbbbbbbb", "ccccccccccc", "aaaaaaaaaaa"],
    });
    expect(screen.getByText("Order saved.")).toBeInTheDocument();
  });

  it("End and Home move to the ends; a failed save reloads the page's data", async () => {
    actions.reorderListSongs.mockResolvedValue({ ok: false, code: "failed", error: "nope" });
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    fireEvent.keyDown(screen.getByRole("button", { name: /^Reorder One/ }), { key: "End" });
    expect(order()).toEqual(["bbbbbbbbbbb", "ccccccccccc", "aaaaaaaaaaa"]);
    await settle();
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("nope");
  });

  it("removes a song", async () => {
    actions.removeSongsFromList.mockResolvedValue({
      ok: true,
      data: { removed: 1, videoIds: ["bbbbbbbbbbb"] },
    });
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Remove Two from the list" }));
    await settle(0);
    expect(actions.removeSongsFromList).toHaveBeenCalledWith({ id: ID, videoIds: ["bbbbbbbbbbb"] });
    expect(order()).toEqual(["aaaaaaaaaaa", "ccccccccccc"]);
  });

  it("add songs: in-list results can't be ticked; ticked ones are added", async () => {
    actions.addSongsToList.mockResolvedValue({
      ok: true,
      data: {
        added: 1,
        detail: { list: LIST, items: [...DETAIL.items, item("ddddddddddd", "Last Christmas")] },
      },
    });
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    expect(actions.searchSongsForList).toHaveBeenCalledWith({
      query: "",
      playableOnly: true,
      page: 1,
    });
    const inList = within(screen.getByTestId("result-aaaaaaaaaaa"));
    expect(inList.getByText("In list")).toBeVisible();
    expect(inList.getByRole("checkbox")).toBeDisabled();

    fireEvent.change(screen.getByRole("searchbox", { name: /add songs/ }), {
      target: { value: "wham" },
    });
    await settle(400);
    expect(actions.searchSongsForList).toHaveBeenLastCalledWith({
      query: "wham",
      playableOnly: true,
      page: 1,
    });
    fireEvent.click(within(screen.getByTestId("result-ddddddddddd")).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Add 1 song" }));
    await settle(0);
    expect(actions.addSongsToList).toHaveBeenCalledWith({ id: ID, videoIds: ["ddddddddddd"] });
    expect(order()).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"]);
    expect(within(screen.getByTestId("result-ddddddddddd")).getByText("In list")).toBeVisible();
    expect(screen.getByText(/Added 1 song to the end of the list/)).toBeInTheDocument();
  });

  it("says what a theme does to a list: first, and in place of the theme's picks and carols", async () => {
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    const help = () => screen.getByText(/show this list first/);
    expect(help()).toHaveTextContent(
      "Rooms using this theme show this list first. The theme's first published list with songs also replaces the theme's own picks on the phones, and the carols offered for the carol round and the closing carol.",
    );
    fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "classic" } });
    expect(help()).toHaveTextContent("replaces the theme's own picks on the phones.");
    expect(help()).not.toHaveTextContent("carol");
    fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "" } });
    expect(help()).toHaveTextContent("it can replace the theme's own picks");
  });

  it("saves the details", async () => {
    actions.saveSongList.mockResolvedValue({ ok: true, data: { id: ID } });
    render(<ListEditor detail={DETAIL} themes={THEMES} />);
    await settle();
    const save = screen.getByRole("button", { name: "Save details" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Xmas" } });
    fireEvent.click(screen.getByLabelText(/Published/));
    fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "" } });
    fireEvent.click(save);
    await settle(0);
    expect(actions.saveSongList).toHaveBeenCalledWith({
      id: ID,
      title: "Xmas",
      description: "",
      themeId: null,
      published: true,
    });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Xmas");
  });
});

describe("ListsView", () => {
  const OTHER = {
    ...LIST,
    id: "0b6b0c64-9a41-4d0f-8e0e-7d7f5f3b9c22",
    title: "New Year",
    position: 2,
  };

  it("deletes only after the in-page confirmation", async () => {
    actions.deleteSongList.mockResolvedValue({ ok: true, data: { id: ID } });
    render(<ListsView lists={[LIST, OTHER]} themes={THEMES} now={Date.now()} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Christmas" }));
    expect(actions.deleteSongList).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Christmas" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete list" }));
    await settle(0);
    expect(actions.deleteSongList).toHaveBeenCalledWith({ id: ID });
    expect(screen.queryByTestId(`list-${ID}`)).toBeNull();
    expect(screen.getByText(/Deleted “Christmas”/)).toBeInTheDocument();
  });

  it("reorders lists and saves the order once", async () => {
    actions.reorderSongLists.mockResolvedValue({ ok: true, data: { count: 2 } });
    render(<ListsView lists={[LIST, OTHER]} themes={THEMES} now={Date.now()} />);
    fireEvent.click(screen.getByRole("button", { name: "Move New Year up" }));
    await settle();
    expect(actions.reorderSongLists).toHaveBeenCalledWith({ ids: [OTHER.id, ID] });
  });

  it("creates a draft list and opens it", async () => {
    actions.saveSongList.mockResolvedValue({ ok: true, data: { id: ID } });
    render(<ListsView lists={[]} themes={THEMES} now={Date.now()} />);
    fireEvent.click(screen.getAllByRole("button", { name: "New list" })[0]);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Dad's favourites" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await settle(0);
    expect(actions.saveSongList).toHaveBeenCalledWith({
      id: null,
      title: "Dad's favourites",
      description: null,
      themeId: null,
      published: false,
    });
    expect(push).toHaveBeenCalledWith(`/admin/lists/${ID}`);
  });
});
