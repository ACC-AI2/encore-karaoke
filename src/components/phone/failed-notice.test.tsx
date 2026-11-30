/**
 * The singer's "your song couldn't play" notice: a YouTube video is offered another
 * version and a search; a household file (which may have failed because the screen
 * lost its approval) says it couldn't be played on this TV, offers only a YouTube
 * version, and only when there is one.
 */
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Participant, QueueItem, RoomSnapshot, Song } from "@/lib/room/types";

const search = vi.fn<(q: string) => Promise<Song[]>>();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {} }) }));
vi.mock("@/lib/room", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/room")>()),
  getRoomClient: () => ({ searchCatalogue: search }),
}));
const { FailedNotice } = await import("./remote");

const song = (videoId: string, over: Partial<Song> = {}): Song => ({
  videoId,
  song: "Jingle Bell Rock",
  artist: "Bobby Helms",
  versionTags: [],
  rawTitle: "",
  channelId: null,
  channelTitle: "Sing King",
  durationSeconds: 130,
  language: "en",
  thumbnailUrl: null,
  source: "sync",
  starredChannel: false,
  ...over,
});
const FILE = song("file:aaaaaaaaaaaaaaaa", { source: "library", channelTitle: null });
const OTHER_FILE = song("file:bbbbbbbbbbbbbbbb", { source: "library", channelTitle: null });
const YOUTUBE = song("yt-jingle-1");

const me: Participant = {
  id: "nok",
  roomId: "r",
  userId: "nok",
  displayName: "Nok",
  avatar: "mic",
  colour: "#fff",
  role: "guest",
};

function failedSnap(failed: Song): RoomSnapshot {
  const item: QueueItem = {
    id: "i1",
    roomId: "r",
    song: failed,
    participantId: "nok",
    singerName: "Nok",
    position: 1,
    status: "failed",
    createdAt: "",
    startedAt: null,
    crowdScore: null,
    ratingCount: 0,
    myRating: null,
    finishedAt: null,
    ratingOpen: false,
    singerParticipantId: null,
    special: null,
  };
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "christmas",
      status: "open",
      locked: false,
      currentItemId: null,
      playback: "idle",
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me,
    participants: [me],
    queue: [],
    history: [item],
  };
}

function show(failed: Song) {
  const onFindAnother = vi.fn();
  render(
    <FailedNotice
      snapshot={failedSnap(failed)}
      actions={{} as never}
      show={() => {}}
      isHost={false}
      onFindAnother={onFindAnother}
    />,
  );
  return screen.getByTestId("failed-notice");
}

beforeEach(() => {
  search.mockReset();
  sessionStorage.clear();
});

describe("FailedNotice", () => {
  it("a YouTube video: another version usually works, and Search for it", async () => {
    search.mockResolvedValue([YOUTUBE, song("yt-jingle-2", { channelTitle: "KaraFun" })]);
    const notice = show(song("yt-broken"));
    expect(notice).toHaveTextContent("couldn’t play on the TV, so it was skipped");
    expect(notice).toHaveTextContent("Another version usually works.");
    expect(within(notice).getByRole("button", { name: "Search for it" })).toBeInTheDocument();
    expect(await within(notice).findByText("Try another version?")).toBeInTheDocument();
  });

  it("a file: couldn't be played on this TV; a YouTube version only, no other file, no search", async () => {
    search.mockResolvedValue([OTHER_FILE, YOUTUBE]);
    const notice = show(FILE);
    expect(notice).toHaveTextContent("couldn’t be played on this TV, so it was skipped");
    expect(notice).not.toHaveTextContent("Another version usually works");
    expect(within(notice).queryByRole("button", { name: "Search for it" })).toBeNull();
    expect(await within(notice).findByText("Try the YouTube version instead?")).toBeInTheDocument();
    const offered = within(notice).getAllByTestId("replacement");
    expect(offered).toHaveLength(1);
    expect(offered[0]).toHaveTextContent("Sing King");
  });

  it("a file with no YouTube version: says so, offers nothing", async () => {
    search.mockResolvedValue([OTHER_FILE]);
    const notice = show(FILE);
    expect(await within(notice).findByTestId("replacement-none")).toHaveTextContent(
      "There's no YouTube version of it in the library.",
    );
    expect(within(notice).queryAllByTestId("replacement")).toHaveLength(0);
    expect(within(notice).getByRole("button", { name: "OK" })).toBeInTheDocument();
  });
});
