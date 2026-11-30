import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import { Recap, tvSetList } from "./recap";

let seq = 0;
function sang(singerName: string, participantId: string, over: Partial<QueueItem> = {}): QueueItem {
  seq += 1;
  return {
    id: `i${seq}`,
    roomId: "r",
    song: {
      videoId: `v${seq}`,
      song: `Song ${seq}`,
      artist: "Wham!",
      versionTags: [],
      rawTitle: "",
      channelId: null,
      channelTitle: null,
      durationSeconds: 200,
      language: "en",
      thumbnailUrl: null,
      source: "sync",
      starredChannel: false,
    },
    participantId,
    singerName,
    position: seq,
    status: "done",
    createdAt: "",
    startedAt: null,
    crowdScore: null,
    ratingCount: 0,
    myRating: null,
    finishedAt: null,
    ratingOpen: false,
    singerParticipantId: null,
    special: null,
    ...over,
  };
}

const person = (id: string, displayName: string, role: Participant["role"]): Participant => ({
  id,
  roomId: "r",
  userId: id,
  displayName,
  avatar: "mic",
  colour: "#fff",
  role,
});

function snapshot(me: Participant): RoomSnapshot {
  const played = [
    sang("Nok", "p-nok", { crowdScore: 4.5, ratingCount: 2 }),
    sang("Mai", "p-mai"),
    sang("Nok", "p-nok"),
  ];
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "classic",
      status: "ended",
      locked: false,
      currentItemId: null,
      playback: "idle",
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me,
    participants: [person("tv", "TV", "tv"), person("p-nok", "Nok", "guest")],
    queue: [],
    history: [...played].reverse(),
  };
}

describe("Recap", () => {
  it("marks this phone's awards on a phone", () => {
    render(<Recap snapshot={snapshot(person("p-nok", "Nok", "guest"))} compact />);
    const awards = screen.getByTestId("awards");
    expect(within(awards).getByRole("heading", { name: "Awards" })).toBeInTheDocument();
    expect(screen.getByTestId("crowd-favourite")).toHaveAttribute("data-mine", "true");
    const mine = [...awards.querySelectorAll("[data-testid=award][data-mine]")].map((el) =>
      el.getAttribute("data-award"),
    );
    expect(mine).toEqual(["first-on-mic", "most-songs", "top-rated"]);
    expect(screen.getAllByText("That’s you!")).toHaveLength(4);
  });

  it("never marks anything on the TV", () => {
    render(<Recap snapshot={snapshot(person("tv", "TV", "tv"))} />);
    expect(screen.getByTestId("awards")).toBeInTheDocument();
    expect(screen.queryByTestId("award-mine")).toBeNull();
    expect(screen.getByTestId("recap")).toHaveTextContent("3 songs from 2 singers.");
    // One-line TV rows still read as words.
    const rows = screen.getAllByRole("listitem").filter((li) => /sang/.test(li.textContent ?? ""));
    expect(rows[0].textContent).toMatch(/^1Nok sang Song \d+, Wham!4\.5 ★$/);
  });

  it("another phone sees the same awards, none its own", () => {
    render(<Recap snapshot={snapshot(person("p-mai", "Mai", "guest"))} compact />);
    expect(screen.getAllByTestId("award")).toHaveLength(4);
    expect(screen.queryByTestId("award-mine")).toBeNull();
  });
});

describe("Recap with the server's per-song fields", () => {
  const counts = {
    "👏": 2,
    "🔥": 7,
    "😍": 0,
    "😂": 1,
    "🎉": 0,
    "🙌": 0,
  };
  function cheered(me: Participant): RoomSnapshot {
    const s = snapshot(me);
    const [last, ...rest] = s.history;
    return {
      ...s,
      history: [
        { ...last, reactionCounts: counts, finishedAt: "2026-12-24T21:42:00.000Z" },
        ...rest,
      ],
    };
  }

  it("shows a song's top reaction on the TV and adds the Most reactions award", () => {
    render(<Recap snapshot={cheered(person("tv", "TV", "tv"))} />);
    const reactions = screen.getAllByTestId("recap-reactions");
    expect(reactions).toHaveLength(1);
    expect(reactions[0]).toHaveTextContent("🔥 7");
    expect(reactions[0]).toHaveTextContent("Reactions: 7 Fire");
    const a = screen
      .getAllByTestId("award")
      .find((el) => el.getAttribute("data-award") === "most-reactions");
    expect(a).toHaveTextContent("10 reactions for");
  });

  it("shows up to three reactions and when it finished on a phone", () => {
    render(<Recap snapshot={cheered(person("p-mai", "Mai", "guest"))} compact />);
    expect(screen.getByTestId("recap-reactions")).toHaveTextContent(
      "Reactions: 7 Fire, 2 Clap, 1 Laughing",
    );
    expect(screen.getByTestId("recap-time").querySelector("time")).toHaveAttribute(
      "dateTime",
      "2026-12-24T21:42:00.000Z",
    );
  });

  it("the crowd favourite wears the singer's avatar, not the host's who queued it", () => {
    const s = snapshot(person("tv", "TV", "tv"));
    const gran = { ...person("p-gran", "Gran", "guest"), colour: "rgb(1, 2, 3)" };
    const hostP = { ...person("p-host", "Ploy", "host"), colour: "rgb(9, 9, 9)" };
    const fav = {
      ...s.history[2],
      participantId: "p-host",
      singerParticipantId: "p-gran",
      singerName: "Gran",
    };
    render(
      <Recap
        snapshot={{
          ...s,
          participants: [...s.participants, gran, hostP],
          history: [s.history[0], s.history[1], fav],
        }}
      />,
    );
    const ring = screen.getByTestId("crowd-favourite").querySelector("span") as HTMLElement;
    expect(ring.style.borderColor).toBe("rgb(1, 2, 3)");
  });
});

describe("tvSetList", () => {
  it("two big columns for a short night, three small ones after, then a cap", () => {
    expect(tvSetList(4, true)).toEqual({ columns: 2, big: true, max: 4 });
    expect(tvSetList(12, true)).toEqual({ columns: 2, big: true, max: 12 });
    expect(tvSetList(13, true)).toEqual({ columns: 3, big: false, max: 13 });
    expect(tvSetList(40, true)).toEqual({ columns: 3, big: false, max: 18 });
    // No awards row: more room.
    expect(tvSetList(22, false)).toEqual({ columns: 2, big: true, max: 22 });
    expect(tvSetList(60, false)).toEqual({ columns: 3, big: false, max: 39 });
  });
});

describe("Recap of a carol for everyone", () => {
  it("names the singer Everyone, never the stored marker, in the list and the awards", () => {
    const s = snapshot(person("p-mai", "Mai", "guest"));
    const carol = sang("Everyone, last song", "p-host", {
      special: "closing_carol",
      song: { ...s.history[0].song, videoId: "v-carol", song: "Jingle Bells" },
      reactionCounts: { "👏": 9, "🔥": 0, "😍": 0, "😂": 0, "🎉": 0, "🙌": 0 },
    });
    render(<Recap snapshot={{ ...s, history: [carol, ...s.history] }} compact />);
    expect(document.body).not.toHaveTextContent("Everyone, last song");
    const row = screen.getByText("Jingle Bells", { selector: "*" }).closest("li")!;
    expect(row).toHaveTextContent("Everyone");
    const loudest = screen
      .getAllByTestId("award")
      .find((el) => el.getAttribute("data-award") === "most-reactions")!;
    expect(loudest).toHaveTextContent("Everyone");
  });
});
