/**
 * The household's MP3+CDG files (`file:` ids) in the admin and on phones: no
 * youtube.com link, no ytimg picture, no YouTube embed anywhere a file shows;
 * "My karaoke files" for the source and "File missing" where a video would say
 * "Can't play". Server actions are faked.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminSongListDetail } from "@/lib/admin/actions/lists";
import type { SongReportRow } from "@/lib/admin/actions/reports";
import type { ChannelStat, LibraryRow } from "@/lib/admin/types";
import { LIBRARY_CHANNEL_ID } from "@/lib/room/ids";
import type { Song } from "@/lib/room/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
}));
const fakeAll = (names: string[]) =>
  Object.fromEntries(names.map((n) => [n, vi.fn(async () => ({ ok: true, data: {} }))]));
vi.mock("@/lib/admin/actions/library", () =>
  fakeAll([
    "reparseFromTitle",
    "saveVideoEdit",
    "setVideosHidden",
    "setVideosLanguage",
    "addPastedToLibrary",
    "keepOneVersion",
  ]),
);
vi.mock("@/lib/admin/actions/channels", () =>
  fakeAll([
    "addChannelToLibrary",
    "sampleChannelUploads",
    "setChannelStarred",
    "startChannelSync",
    "stopChannelSync",
  ]),
);
vi.mock("@/lib/admin/actions/lists", () => ({
  ...fakeAll([
    "reorderListSongs",
    "removeSongsFromList",
    "saveSongList",
    "searchSongsForList",
    "addSongsToList",
    "deleteSongList",
    "reorderSongLists",
    "getSongLists",
    "getSongList",
  ]),
  // The editor's "Add songs" search runs on open; answer it with an empty page.
  searchSongsForList: vi.fn(async () => ({ ok: true, data: { rows: [], total: 0, page: 1 } })),
}));
vi.mock("@/lib/admin/actions/reports", () =>
  fakeAll(["resolveSongReports", "getSongReports", "getSongReportCounts"]),
);
const youtube = vi.hoisted(() => ({ loadYouTubeApi: vi.fn(() => new Promise(() => {})) }));
vi.mock("@/components/tv/youtube-api", () => ({ ...youtube, YT_ERRORS: {} }));

const { LibraryTable } = await import("./library-table");
const { PreviewPanel } = await import("./preview-panel");
const { ReportsView } = await import("./reports-view");
const { ChannelsView } = await import("./channels-view");
const { DuplicatesView } = await import("./duplicates-view");
const { ListEditor } = await import("./list-editor");
const { AdminThumb, PlayableMark, youTubeUrl, thumbFor } = await import("./media");
const { Thumb, VersionMeta, SongGroupRow } = await import("../song");
const { reportReasonsFor } = await import("../phone/report-song");
const { groupSongs } = await import("@/lib/room/song-groups");

const FILE = "file:abcdefghijklmnop";
const YT = "aaaaaaaaaaa";
/** What a file row might carry if a server ever filled it in: it must still not show. */
const YT_THUMB = `https://i.ytimg.com/vi/${YT}/hqdefault.jpg`;

/** No YouTube link, picture or embed inside `el`. */
function expectNoYouTube(el: HTMLElement) {
  for (const a of el.querySelectorAll("a")) {
    expect(a.getAttribute("href") ?? "").not.toMatch(/youtube\.com|youtu\.be/);
  }
  for (const img of el.querySelectorAll("img")) {
    expect(img.getAttribute("src") ?? "").not.toMatch(/ytimg|youtube/);
  }
  expect(el.querySelector("iframe")).toBeNull();
  expect(el.textContent).not.toMatch(/Can.t play/);
}

const libraryRow = (videoId: string, patch: Partial<LibraryRow> = {}): LibraryRow => ({
  videoId,
  channelId: videoId === FILE ? LIBRARY_CHANNEL_ID : "UCsingking",
  channelTitle: videoId === FILE ? "My karaoke files" : "Sing King",
  channelStarred: true,
  rawTitle: "Adele - Hello",
  artist: "Adele",
  song: "Hello",
  versionTags: [],
  durationSeconds: 295,
  language: "en",
  embeddable: true,
  hidden: false,
  locked: false,
  note: null,
  source: videoId === FILE ? "library" : "sync",
  publishedAt: null,
  thumbnailUrl: YT_THUMB,
  openReports: 0,
  ...patch,
});

describe("admin helpers", () => {
  it("files have no watch link and no thumbnail", () => {
    expect(youTubeUrl(FILE)).toBeNull();
    expect(youTubeUrl(YT)).toBe(`https://www.youtube.com/watch?v=${YT}`);
    expect(thumbFor(FILE, YT_THUMB)).toBeNull();
    expect(thumbFor(YT, YT_THUMB)).toMatch(/mqdefault/);
  });

  it("AdminThumb draws a disc for a file and the picture for a video", () => {
    const { container, rerender } = render(<AdminThumb videoId={FILE} thumbnailUrl={YT_THUMB} />);
    expect(screen.getByTestId("ad-file-thumb")).toBeInTheDocument();
    expectNoYouTube(container);
    rerender(<AdminThumb videoId={YT} thumbnailUrl={YT_THUMB} />);
    expect(container.querySelector("img")!.getAttribute("src")).toMatch(/ytimg/);
  });

  it("PlayableMark: File missing for a file, Can't play for a video", () => {
    const { rerender } = render(<PlayableMark videoId={FILE} embeddable={false} />);
    expect(screen.getByText("File missing")).toBeInTheDocument();
    rerender(<PlayableMark videoId={YT} embeddable={false} />);
    expect(screen.getByText("Can't play")).toBeInTheDocument();
    rerender(<PlayableMark videoId={FILE} embeddable />);
    expect(screen.getByText("Playable")).toBeInTheDocument();
  });
});

describe("admin views with a file", () => {
  beforeEach(() => {
    youtube.loadYouTubeApi.mockClear();
    // jsdom has no scrollIntoView; the library table keeps its cursor row in view.
    Element.prototype.scrollIntoView ??= () => {};
  });

  it("library table: no YouTube link, a disc, My karaoke files, File missing", () => {
    render(
      <LibraryTable
        page={{
          rows: [libraryRow(FILE, { embeddable: false }), libraryRow(YT)],
          total: 2,
          query: { query: "", channelId: null, language: "any", state: "all", page: 1 },
        }}
        channels={[]}
      />,
    );
    const rows = screen
      .getAllByRole("checkbox", { name: "Select Hello" })
      .map((c) => c.closest("tr")!);
    expect(rows).toHaveLength(2);
    const fileRow = rows[0];
    expectNoYouTube(fileRow);
    expect(within(fileRow).getByTestId("ad-file-thumb")).toBeInTheDocument();
    expect(fileRow).toHaveTextContent("My karaoke files");
    expect(fileRow).toHaveTextContent("File missing");
    // The video row keeps its YouTube link and picture.
    expect(within(rows[1]).getByRole("link", { name: "Open Hello on YouTube" })).toHaveAttribute(
      "href",
      `https://www.youtube.com/watch?v=${YT}`,
    );
  });

  it("preview: a file says it plays on the TV only and never loads YouTube", () => {
    const { container } = render(
      <PreviewPanel
        video={{
          videoId: FILE,
          song: "Hello",
          artist: "Adele",
          rawTitle: "Adele - Hello",
          channelTitle: "My karaoke files",
          durationSeconds: 295,
        }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("file-preview")).toHaveTextContent("Preview plays on the TV only");
    expectNoYouTube(container);
    expect(container.querySelector(".ad-preview-frame")).toBeNull();
    expect(youtube.loadYouTubeApi).not.toHaveBeenCalled();
  });

  it("preview: a video still gets the YouTube player and link", () => {
    render(
      <PreviewPanel
        video={{
          videoId: YT,
          song: "Hello",
          artist: "Adele",
          rawTitle: "Adele - Hello",
          channelTitle: "Sing King",
          durationSeconds: 295,
        }}
        onClose={() => {}}
      />,
    );
    expect(youtube.loadYouTubeApi).toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Open on YouTube" })).toBeInTheDocument();
  });

  it("reports: a reported file has no Watch on YouTube and says File missing", () => {
    const none = {
      wrong_song: 0,
      advert: 0,
      wont_play: 2,
      bad_quality: 0,
      not_karaoke: 0,
      other: 0,
    };
    const row: SongReportRow = {
      videoId: FILE,
      song: "Hello",
      artist: "Adele",
      rawTitle: "Adele - Hello",
      channelId: LIBRARY_CHANNEL_ID,
      channelTitle: "My karaoke files",
      thumbnailUrl: YT_THUMB,
      durationSeconds: 295,
      hidden: false,
      embeddable: false,
      reportCount: 2,
      reasons: none,
      notes: [],
      firstReportedAt: "2026-11-27T21:00:00Z",
      lastReportedAt: "2026-11-28T20:00:00Z",
    };
    render(
      <ReportsView
        page={{ rows: [row], total: 1, state: "open", page: 1 }}
        counts={{ open: 1, dismissed: 0, actioned: 0 }}
        query={{ tab: "open", page: 1 }}
        now={Date.parse("2026-11-28T21:00:00Z")}
      />,
    );
    const item = screen.getByTestId(`report-${FILE}`);
    expectNoYouTube(item);
    expect(within(item).queryByRole("link", { name: /Watch on YouTube/ })).toBeNull();
    expect(item).toHaveTextContent("File missing");
    expect(item).toHaveTextContent("My karaoke files");
  });

  it("channels: the built-in library channel has no YouTube page and no sync controls", () => {
    const stat = (channelId: string, title: string): ChannelStat => ({
      channelId,
      title,
      handle: null,
      language: null,
      starred: true,
      syncStatus: null,
      syncResuming: false,
      videosSeen: null,
      lastSync: null,
      lastError: null,
      videos: 12,
      playable: 11,
      usable: 11,
      hidden: 0,
    });
    render(
      <ChannelsView
        channels={[stat(LIBRARY_CHANNEL_ID, "My karaoke files"), stat("UCsingking", "Sing King")]}
        sampleUnits={0}
        now={Date.now()}
      />,
    );
    const lib = screen.getByTestId(`channel-${LIBRARY_CHANNEL_ID}`);
    expectNoYouTube(lib);
    expect(within(lib).getByTestId("library-channel")).toBeInTheDocument();
    expect(within(lib).queryByRole("button", { name: /Sync/ })).toBeNull();
    expect(within(lib).getByRole("button", { name: "Unstar" })).toBeInTheDocument();
    const yt = screen.getByTestId("channel-UCsingking");
    expect(within(yt).getByRole("button", { name: "Sync it" })).toBeInTheDocument();
  });

  it("duplicates: a file version shows a disc and My karaoke files, and previews without YouTube", async () => {
    const { container } = render(
      <DuplicatesView
        groups={[
          {
            key: "adele hello",
            artist: "Adele",
            song: "Hello",
            copies: 2,
            videos: [
              {
                videoId: FILE,
                channelTitle: "My karaoke files",
                versionTags: "",
                rawTitle: "Adele - Hello",
                durationSeconds: 295,
                thumbnailUrl: YT_THUMB,
                publishedAt: null,
              },
              {
                videoId: YT,
                channelTitle: "Sing King",
                versionTags: "",
                rawTitle: "Adele - Hello (Karaoke)",
                durationSeconds: 295,
                thumbnailUrl: YT_THUMB,
                publishedAt: null,
              },
            ],
          },
        ]}
      />,
    );
    const fileRow = screen.getByTestId("ad-file-thumb").closest("tr")!;
    expectNoYouTube(fileRow);
    expect(fileRow).toHaveTextContent("My karaoke files");
    await act(async () =>
      fireEvent.click(within(fileRow).getByRole("button", { name: "Preview" })),
    );
    expect(screen.getByTestId("file-preview")).toBeInTheDocument();
    expect(youtube.loadYouTubeApi).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("list editor: a file in a list says File missing, not Can't play", async () => {
    const detail: AdminSongListDetail = {
      list: {
        id: "6f1c1e9e-2f0b-4c56-9a3e-2b1f0f7c0a11",
        title: "Ours",
        description: null,
        themeId: null,
        published: false,
        position: 1,
        songCount: 1,
        playableCount: 0,
        updatedAt: null,
      },
      items: [
        {
          videoId: FILE,
          position: 1,
          song: "Hello",
          artist: "Adele",
          rawTitle: "Adele - Hello",
          channelTitle: "My karaoke files",
          durationSeconds: 295,
          thumbnailUrl: YT_THUMB,
          playable: false,
        },
      ],
    };
    render(<ListEditor detail={detail} themes={[{ id: "classic", name: "Stage" }]} />);
    await act(async () => {});
    const item = screen.getByTestId(`item-${FILE}`);
    expectNoYouTube(item);
    expect(item).toHaveTextContent("File missing");
    expect(item).toHaveTextContent("My karaoke files");
  });
});

describe("phones with a file", () => {
  const song: Song = {
    videoId: FILE,
    song: "Hello",
    artist: "Adele",
    versionTags: [],
    rawTitle: "Adele - Hello",
    channelId: LIBRARY_CHANNEL_ID,
    channelTitle: "My karaoke files",
    durationSeconds: 295,
    language: "en",
    thumbnailUrl: YT_THUMB,
    source: "library",
    starredChannel: true,
  };

  it("Thumb, VersionMeta and a song row: a disc, My karaoke files, no ytimg", () => {
    const { container } = render(
      <ul>
        <SongGroupRow
          group={groupSongs([song])[0]}
          addButton={(_s, label) => <button type="button">{label}</button>}
        />
      </ul>,
    );
    expectNoYouTube(container);
    expect(screen.getByTestId("file-thumb")).toBeInTheDocument();
    expect(screen.getByTestId("file-source")).toHaveTextContent("My karaoke files");
    // No channel star on a file: the star means a trusted YouTube channel.
    expect(screen.queryByLabelText(/Trusted channel/)).toBeNull();
    const t = render(<Thumb song={song} size="sm" />);
    expectNoYouTube(t.container);
    const m = render(<VersionMeta song={song} />);
    expect(m.container).toHaveTextContent("My karaoke files");
  });

  it("report reasons: no advert for a file", () => {
    expect(reportReasonsFor(song)).not.toContain("advert");
    expect(reportReasonsFor(song)).toContain("wont_play");
    expect(reportReasonsFor({ videoId: YT, source: "sync" })).toContain("advert");
  });
});
