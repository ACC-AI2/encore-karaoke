import { beforeEach, describe, expect, it } from "vitest";
import { LIBRARY_ID } from "./ids";
import {
  createMockRoomClient,
  MOCK_MEDIA_FAIL_KEY,
  readMockSongReports,
  setMockMediaFailure,
  type MockDeps,
} from "./mock-client";
import {
  MOCK_CATALOGUE,
  MOCK_LIBRARY_SONGS,
  MOCK_MEDIA_SECONDS,
  MOCK_YOUTUBE_RESULTS,
} from "./mock-catalogue";
import {
  REACTION_EMOJI,
  RoomError,
  type Reaction,
  type RoomActions,
  type RoomErrorCode,
  type RoomSnapshot,
} from "./types";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const [SONG_A, SONG_B, SONG_C, SONG_D] = MOCK_CATALOGUE.map((s) => s.videoId);
const profile = (displayName: string) => ({ displayName, avatar: "fox", colour: "#ffb23f" });

let storage: MemoryStorage;

function device(id: string, extra: Partial<MockDeps> = {}) {
  return createMockRoomClient({
    storage,
    session: new MemoryStorage(),
    deviceId: id,
    channel: null,
    youtubeDelayMs: 0,
    lookupVideo: async () => null,
    ...extra,
  });
}

/** Open a subscription and resolve with the first snapshot. */
function open(client: ReturnType<typeof device>, code: string) {
  let latest: RoomSnapshot | null = null;
  let error: RoomError | null = null;
  let actions!: RoomActions;
  const ready = new Promise<void>((resolve) => {
    const sub = client.open(code, {
      onSnapshot: (s) => {
        latest = s;
        resolve();
      },
      onConnection: () => {},
      onError: (e) => {
        error = e;
        resolve();
      },
    });
    actions = sub.actions;
  });
  return {
    ready,
    actions,
    get snapshot() {
      if (!latest) throw new Error("no snapshot yet");
      return latest as RoomSnapshot;
    },
    get error() {
      return error as RoomError | null;
    },
  };
}

async function expectCode(promise: Promise<unknown>, code: RoomErrorCode) {
  await expect(promise).rejects.toBeInstanceOf(RoomError);
  await promise.catch((e: RoomError) => expect(e.code).toBe(code));
}

/** "Start the party": open the room (a no-op once open), then start from idle. */
async function start(tv: { actions: RoomActions }) {
  await tv.actions.openRoom();
  await tv.actions.advanceQueue(null, "done");
}

async function party() {
  const tvClient = device("tv");
  const hostClient = device("host");
  const guestClient = device("guest");
  const { code, hostKey } = await tvClient.createRoom("christmas");
  await hostClient.claimHost(code, hostKey, profile("Ploy"));
  await guestClient.joinRoom(code, profile("Nok"));
  const tv = open(tvClient, code);
  const host = open(hostClient, code);
  const guest = open(guestClient, code);
  await Promise.all([tv.ready, host.ready, guest.ready]);
  return { code, hostKey, tv, host, guest, tvClient, hostClient, guestClient };
}

beforeEach(() => {
  storage = new MemoryStorage();
});

describe("mock room client: rooms and roles", () => {
  it("creates a four-letter room with the creator as tv", async () => {
    const { code, tv } = await party();
    expect(code).toMatch(/^[A-Z]{4}$/);
    expect(code).not.toMatch(/[ILO]/);
    expect(tv.snapshot.me.role).toBe("tv");
    expect(tv.snapshot.room.status).toBe("lobby");
    expect(tv.snapshot.participants.map((p) => p.role).sort()).toEqual(["guest", "host", "tv"]);
  });

  it("finds rooms case-insensitively and rejects unknown codes", async () => {
    const { code } = await party();
    const other = device("other");
    await other.joinRoom(code.toLowerCase(), profile("Late"));
    expect((await other.getMembership(code))?.displayName).toBe("Late");
    await expectCode(other.joinRoom("ZZZZ", profile("x")), "room_not_found");
  });

  it("peekRoom shows theme and status; wrong codes count as misses", async () => {
    const { code, host } = await party();
    await host.actions.setLocked(true);
    const stranger = device("stranger");
    expect(await stranger.peekRoom(code.toLowerCase())).toEqual({
      code,
      themeId: "christmas",
      status: "lobby",
      locked: true,
    });
    for (let i = 0; i < 10; i++) expect(await stranger.peekRoom("ZZZZ")).toBeNull();
    await expectCode(stranger.peekRoom(code), "too_many_attempts");
  });

  it("getSongs returns catalogue songs in order, only for a joined device", async () => {
    const { guestClient } = await party();
    const ids = [SONG_C, "xxxxxxxxxxx", SONG_A];
    expect((await guestClient.getSongs(ids)).map((s) => s.videoId)).toEqual([SONG_C, SONG_A]);
    await expectCode(device("stranger").getSongs(ids), "not_joined");
  });

  it("createRoom honours the test seam for a chosen code", async () => {
    storage.setItem("encore:mock:next-code", "MWMW");
    const { code } = await device("tv-x").createRoom("classic");
    expect(code).toBe("MWMW");
  });

  it("validates names, avatars and colours", async () => {
    const { code } = await party();
    const d = device("d");
    await expectCode(d.joinRoom(code, profile("   ")), "invalid_name");
    await expectCode(d.joinRoom(code, profile("x".repeat(31))), "invalid_name");
    await d.joinRoom(code, profile("x".repeat(30)));
    await expectCode(d.joinRoom(code, { ...profile("Ok"), avatar: "" }), "invalid_profile");
    await expectCode(d.joinRoom(code, { ...profile("Ok"), avatar: "<script>" }), "invalid_profile");
    await expectCode(d.joinRoom(code, { ...profile("Ok"), colour: "url(x)" }), "invalid_profile");
  });

  it("rejoining updates the profile and keeps the role", async () => {
    const { code, hostClient } = await party();
    await hostClient.joinRoom(code, profile("Ploy P."));
    const me = await hostClient.getMembership(code);
    expect(me).toMatchObject({ displayName: "Ploy P.", role: "host" });
  });

  it("refuses a wrong host key; host keys are 128 bits", async () => {
    const { code, hostKey } = await party();
    expect(hostKey).toMatch(/^[0-9a-f]{32}$/);
    await expectCode(device("x").claimHost(code, "nope", profile("X")), "bad_host_key");
  });

  it("stops a device after 10 wrong codes or keys in 10 minutes", async () => {
    const { code, hostKey } = await party();
    const guesser = device("guesser");
    for (let i = 0; i < 6; i++)
      await expectCode(guesser.joinRoom("ZZZZ", profile("G")), "room_not_found");
    for (let i = 0; i < 4; i++)
      await expectCode(guesser.claimHost(code, "bad", profile("G")), "bad_host_key");
    await expectCode(guesser.joinRoom(code, profile("G")), "too_many_attempts");
    await expectCode(guesser.claimHost(code, hostKey, profile("G")), "too_many_attempts");
    await device("someone-else").joinRoom(code, profile("Fine"));
  });

  it("a new room ends the device's earlier live rooms; 20 rooms a day", async () => {
    const tv = device("busy-tv");
    const first = await tv.createRoom("classic");
    const second = await tv.createRoom("classic");
    const guest = device("g");
    await expectCode(guest.joinRoom(first.code, profile("G")), "room_ended");
    await guest.joinRoom(second.code, profile("G"));
    for (let i = 0; i < 18; i++) await tv.createRoom("classic");
    await expectCode(tv.createRoom("classic"), "too_many_rooms");
  });

  it("claimTv moves the TV role to this device; the old TV becomes a guest", async () => {
    const { code, hostKey, tvClient } = await party();
    const newTv = device("new-tv");
    await expectCode(newTv.claimTv(code, "wrong"), "bad_host_key");
    await newTv.claimTv(code, hostKey);
    expect((await newTv.getMembership(code))?.role).toBe("tv");
    expect((await tvClient.getMembership(code))?.role).toBe("guest");
    const s = open(newTv, code);
    await s.ready;
    await s.actions.openRoom();
  });

  it("a room holds 50 people", async () => {
    const { code } = await party(); // tv, host and one guest
    for (let i = 0; i < 48; i++) await device(`p${i}`).joinRoom(code, profile(`P${i}`));
    await expectCode(device("late").joinRoom(code, profile("Late")), "room_full");
  });

  it("getMembership is null for a device that has not joined", async () => {
    const { code } = await party();
    expect(await device("stranger").getMembership(code)).toBeNull();
  });

  it("getMembership is null for an unknown code, like the real client", async () => {
    expect(await device("stranger").getMembership("ZZZZ")).toBeNull();
  });

  it("shared identity: two clients in one browser are one device", async () => {
    const make = () =>
      createMockRoomClient({
        storage,
        session: new MemoryStorage(),
        identity: "browser",
        channel: null,
      });
    const tvTab = make();
    const hostTab = make();
    expect(hostTab.deviceId).toBe(tvTab.deviceId);
    const { code, hostKey } = await tvTab.createRoom("classic");
    await hostTab.claimHost(code, hostKey, profile("Sam"));
    const me = await hostTab.getMembership(code);
    expect(me).toMatchObject({ role: "tv", displayName: "Sam" }); // stays the TV, takes the name
  });

  it("open() reports not_joined for a stranger", async () => {
    const { code } = await party();
    const s = open(device("stranger"), code);
    await s.ready;
    expect(s.error?.code).toBe("not_joined");
  });

  it("guests cannot use host controls; host can", async () => {
    const { guest, host } = await party();
    await expectCode(guest.actions.setLocked(true), "not_allowed");
    await expectCode(guest.actions.skipSong(), "not_allowed");
    await expectCode(guest.actions.openRoom(), "not_allowed");
    await host.actions.setLocked(true);
    await host.actions.setTheme("new-year");
  });

  it("only the tv advances the queue", async () => {
    const { host, guest } = await party();
    await expectCode(host.actions.advanceQueue(null, "done"), "not_allowed");
    await expectCode(guest.actions.advanceQueue(null, "done"), "not_allowed");
  });
});

describe("mock room client: queue rules", () => {
  it("adds songs in order and streams them to every device", async () => {
    const { host, guest, tv } = await party();
    await guest.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    expect(tv.snapshot.queue.map((i) => i.song.videoId)).toEqual([SONG_A, SONG_B]);
    expect(guest.snapshot.queue[0].singerName).toBe("Nok");
    expect(host.snapshot.queue[1].singerName).toBe("Ploy");
  });

  it("rejects the same singer queuing the same video twice", async () => {
    const { guest, host } = await party();
    await guest.actions.addToQueue(SONG_A);
    await expectCode(guest.actions.addToQueue(SONG_A), "already_queued");
    await host.actions.addToQueue(SONG_A); // a different singer may
  });

  it("rejects unknown videos", async () => {
    const { guest } = await party();
    await expectCode(guest.actions.addToQueue("xxxxxxxxxxx"), "song_not_found");
  });

  it("a locked room refuses guests but not the host", async () => {
    const { guest, host } = await party();
    await host.actions.setLocked(true);
    await expectCode(guest.actions.addToQueue(SONG_A), "room_locked");
    await host.actions.addToQueue(SONG_A);
  });

  it("guests remove only their own songs; host removes any", async () => {
    const { guest, host, tv } = await party();
    await guest.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    const [mine, theirs] = guest.snapshot.queue;
    await expectCode(guest.actions.removeFromQueue(theirs.id), "not_allowed");
    await guest.actions.removeFromQueue(mine.id);
    expect(tv.snapshot.queue.map((i) => i.id)).toEqual([theirs.id]);
    await host.actions.removeFromQueue(theirs.id);
    expect(tv.snapshot.queue).toEqual([]);
    expect(tv.snapshot.history).toEqual([]); // removed, not "sung"
  });

  it("a guest may have 10 songs waiting; the host is not limited", async () => {
    const { guest, host } = await party();
    const ids = MOCK_CATALOGUE.slice(0, 11).map((s) => s.videoId);
    for (const id of ids.slice(0, 10)) await guest.actions.addToQueue(id);
    await expectCode(guest.actions.addToQueue(ids[10]), "queue_full");
    for (const id of ids) await host.actions.addToQueue(id);
  });

  it("moves items before another or to the end", async () => {
    const { host, tv } = await party();
    for (const id of [SONG_A, SONG_B, SONG_C]) await host.actions.addToQueue(id);
    const [a, b, c] = tv.snapshot.queue;
    await host.actions.moveInQueue(c.id, a.id);
    expect(tv.snapshot.queue.map((i) => i.id)).toEqual([c.id, a.id, b.id]);
    await host.actions.moveInQueue(c.id, null);
    expect(tv.snapshot.queue.map((i) => i.id)).toEqual([a.id, b.id, c.id]);
    await host.actions.moveInQueue(c.id, b.id);
    expect(tv.snapshot.queue.map((i) => i.id)).toEqual([a.id, c.id, b.id]);
  });
});

describe("mock room client: playback", () => {
  it("advanceQueue starts, finishes and is idempotent", async () => {
    const { tv, guest, host } = await party();
    await guest.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    await host.actions.openRoom();
    await start(tv);
    const first = tv.snapshot.room.currentItemId!;
    expect(tv.snapshot.queue[0]).toMatchObject({ id: first, status: "playing" });
    expect(tv.snapshot.queue[0].startedAt).not.toBeNull();
    expect(tv.snapshot.queue[1].startedAt).toBeNull();
    expect(tv.snapshot.room.playback).toBe("playing");

    await tv.actions.advanceQueue(first, "done");
    await tv.actions.advanceQueue(first, "done"); // stale: no-op
    expect(tv.snapshot.history.map((i) => i.id)).toEqual([first]);
    expect(tv.snapshot.queue).toHaveLength(1);
    expect(tv.snapshot.queue[0].status).toBe("playing");

    const second = tv.snapshot.room.currentItemId!;
    await tv.actions.advanceQueue(second, "done");
    expect(tv.snapshot.room).toMatchObject({ currentItemId: null, playback: "idle" });
    await tv.actions.advanceQueue(second, "done");
    expect(tv.snapshot.history).toHaveLength(2);
  });

  it("advanceQueue(null) is a no-op while something is playing", async () => {
    const { tv, host } = await party();
    await host.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    await start(tv);
    const current = tv.snapshot.room.currentItemId;
    await start(tv);
    expect(tv.snapshot.room.currentItemId).toBe(current);
  });

  it("the midnight song is passed over unless allowed, as the backend's start_next (0016)", async () => {
    const { tv, host } = await party();
    await host.actions.addToQueue(SONG_A);
    const { itemId: m } = await host.actions.addToQueue(SONG_B, {
      singerName: "Nok",
      special: "midnight",
    });
    await start(tv);
    const a = tv.snapshot.room.currentItemId!;
    // A ends with only the midnight song waiting: the room goes idle.
    await tv.actions.advanceQueue(a, "done");
    expect(tv.snapshot.room).toMatchObject({ currentItemId: null, playback: "idle" });
    expect(tv.snapshot.queue.map((i) => [i.id, i.status])).toEqual([[m, "queued"]]);
    // Starting from idle without the flag: still idle. A skip never starts it either.
    await tv.actions.advanceQueue(null, "done");
    expect(tv.snapshot.room.currentItemId).toBeNull();
    // [midnight, C]: C plays, the midnight song keeps its place.
    const { itemId: c } = await host.actions.addToQueue(SONG_C);
    await tv.actions.advanceQueue(null, "done");
    expect(tv.snapshot.room.currentItemId).toBe(c);
    await host.actions.skipSong(c);
    expect(tv.snapshot.room.currentItemId).toBeNull();
    // Allowed: it starts.
    await tv.actions.advanceQueue(null, "done", { allowMidnightSong: true });
    expect(tv.snapshot.room.currentItemId).toBe(m);
  });

  it("a failed song is reported for this room only", async () => {
    const { tv, host, guest, guestClient } = await party();
    await host.actions.addToQueue(SONG_D);
    await guest.actions.addToQueue(SONG_D); // a second copy, later in the queue
    await host.actions.addToQueue(SONG_A);
    await start(tv);
    await tv.actions.advanceQueue(tv.snapshot.room.currentItemId, "failed");
    // The second copy is failed on the way; SONG_A plays.
    expect(tv.snapshot.queue[0].song.videoId).toBe(SONG_A);
    expect(tv.snapshot.history.filter((i) => i.status === "failed")).toHaveLength(2);
    await expectCode(host.actions.addToQueue(SONG_D), "not_embeddable");
    // The shared catalogue is untouched: the worker decides, not a client.
    const found = await guestClient.searchCatalogue(MOCK_CATALOGUE[3].song);
    expect(found.map((s) => s.videoId)).toContain(SONG_D);
    // Another room can still queue it.
    const other = device("tv2");
    const { code } = await other.createRoom("classic");
    const s = open(other, code);
    await s.ready;
    await s.actions.addToQueue(SONG_D);
  });

  it("pause, resume, restart and skip", async () => {
    const { tv, host } = await party();
    await host.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    await start(tv);
    await host.actions.setPlayback("paused");
    expect(tv.snapshot.room.playback).toBe("paused");
    await host.actions.setPlayback("playing");
    await host.actions.restartSong();
    expect(tv.snapshot.room.restartNonce).toBe(1);
    const first = tv.snapshot.room.currentItemId;
    await host.actions.skipSong();
    expect(tv.snapshot.room.currentItemId).not.toBe(first);
    expect(tv.snapshot.history[0]).toMatchObject({ id: first, status: "skipped" });
  });

  it("skipSong(expected) is a no-op once that song is no longer current", async () => {
    const { tv, host } = await party();
    await host.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SONG_B);
    await host.actions.addToQueue(SONG_C);
    await host.actions.openRoom();
    await start(tv);
    const first = tv.snapshot.room.currentItemId!;
    await host.actions.skipSong(first);
    const second = tv.snapshot.room.currentItemId!;
    await host.actions.skipSong(first); // a second tap on a stale screen
    expect(tv.snapshot.room.currentItemId).toBe(second);
    await host.actions.skipSong(); // no expectation: skips whatever is on
    expect(tv.snapshot.room.currentItemId).not.toBe(second);
  });

  it("advanceQueue is refused while the room is in the lobby", async () => {
    const { tv, host } = await party();
    await host.actions.addToQueue(SONG_A);
    await expectCode(tv.actions.advanceQueue(null, "done"), "not_allowed");
    await tv.actions.openRoom();
    await start(tv);
    expect(tv.snapshot.room.currentItemId).not.toBeNull();
  });

  it("removing the playing song skips it", async () => {
    const { tv, guest } = await party();
    await guest.actions.addToQueue(SONG_A);
    await start(tv);
    await guest.actions.removeFromQueue(tv.snapshot.room.currentItemId!);
    expect(tv.snapshot.room.currentItemId).toBeNull();
    expect(tv.snapshot.history[0].status).toBe("skipped");
  });

  it("ending the room ends it for everyone", async () => {
    const { tv, host, guest } = await party();
    await host.actions.addToQueue(SONG_A);
    await start(tv);
    await host.actions.endRoom();
    expect(guest.snapshot.room.status).toBe("ended");
    expect(guest.error).toBeNull(); // like the real client: final snapshot, no error
    expect(tv.snapshot.history[0].status).toBe("done");
    await expectCode(guest.actions.addToQueue(SONG_B), "room_ended");
    await expectCode(device("late").joinRoom(tv.snapshot.room.code, profile("Late")), "room_ended");
  });
});

describe("mock room client: search", () => {
  it("searches the catalogue by song, artist and typo", async () => {
    const c = device("x");
    expect((await c.searchCatalogue("last christmas"))[0].song).toBe("Last Christmas");
    expect((await c.searchCatalogue("mariah"))[0].artist).toBe("Mariah Carey");
    expect((await c.searchCatalogue("bohemain"))[0].song).toBe("Bohemian Rhapsody");
    expect(await c.searchCatalogue("")).toEqual([]);
    expect(await c.searchCatalogue("zzzzqqq")).toEqual([]);
  });

  it("filters by language", async () => {
    const c = device("x");
    const thai = await c.searchCatalogue("karaoke", { language: "th" });
    expect(thai.length).toBeGreaterThan(0);
    expect(thai.every((s) => s.language === "th")).toBe(true);
  });

  it("filters by Indonesian", async () => {
    const c = device("x");
    const indonesian = await c.searchCatalogue("karaoke", { language: "id" });
    expect(indonesian.map((s) => s.song).sort()).toEqual([
      "Dealova",
      "Di Balik Awan",
      "Lagu Cinta",
      "Melodi Cinta",
    ]);
    expect((await c.searchCatalogue("cinta", { language: "id" })).map((s) => s.artist)).toEqual(
      expect.arrayContaining(["Dewa 19", "Rhoma Irama"]),
    );
    expect(await c.searchCatalogue("cinta", { language: "th" })).toEqual([]);
  });

  it("YouTube fallback returns search-sourced songs and saves them", async () => {
    const c = device("x");
    const results = await c.searchYouTube("shallow duet");
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((s) => s.source === "search")).toBe(true);
    const again = await c.searchCatalogue("duetto");
    expect(again.map((s) => s.videoId)).toContain(MOCK_YOUTUBE_RESULTS[0].videoId);
  });

  it("YouTube fallback error switches", async () => {
    const c = device("x");
    await expectCode(c.searchYouTube("x !quota"), "quota_exhausted");
    await expectCode(c.searchYouTube("x !down"), "youtube_unavailable");
  });

  it("resolves links to catalogue songs", async () => {
    const c = device("x");
    const song = await c.resolveLink(`https://youtu.be/${SONG_A}?si=abc`);
    expect(song.videoId).toBe(SONG_A);
    await expectCode(c.resolveLink("https://example.com/watch"), "song_not_found");
    await expectCode(
      c.resolveLink("https://www.youtube.com/watch?v=xxxxxxxxxxx"),
      "song_not_found",
    );
  });

  it("a resolved unknown link becomes queueable", async () => {
    const c = createMockRoomClient({
      storage,
      session: new MemoryStorage(),
      deviceId: "tv",
      channel: null,
      lookupVideo: async () => ({
        title: "Some Artist - Some Song (Karaoke)",
        channelTitle: "Chan",
      }),
    });
    const { code } = await c.createRoom("classic");
    const song = await c.resolveLink("https://www.youtube.com/watch?v=abcdefghijk");
    expect(song).toMatchObject({ source: "link", artist: "Some Artist", song: "Some Song" });
    const s = open(c, code);
    await s.ready;
    await s.actions.addToQueue("abcdefghijk");
    expect(s.snapshot.queue).toHaveLength(1);
  });
});

describe("mock room client: song lists", () => {
  it("lists published lists with playable counts, the room's theme first", async () => {
    const { guestClient } = await party(); // a christmas room
    const lists = await guestClient.getSongLists();
    expect(lists.map((l) => l.title)).toEqual(["Christmas", "Crowd pleasers", "New Year"]);
    expect(lists[0]).toMatchObject({ themeId: "christmas", songCount: 11 });
    expect(lists.find((l) => l.title === "Crowd pleasers")?.themeId).toBeNull();
    expect(lists.some((l) => l.title === "Draft")).toBe(false); // unpublished
  });

  it("follows the room's theme", async () => {
    const { host, hostClient } = await party();
    await host.actions.setTheme("new-year");
    expect((await hostClient.getSongLists())[0].title).toBe("New Year");
  });

  it("returns a list's songs in the curator's order", async () => {
    const { guestClient } = await party();
    const [christmas] = await guestClient.getSongLists();
    const songs = await guestClient.getSongList(christmas.id);
    expect(songs).toHaveLength(christmas.songCount);
    expect(songs.slice(0, 2).map((s) => s.song)).toEqual([
      "All I Want for Christmas Is You",
      "Last Christmas",
    ]);
    expect(await guestClient.getSongList("list-draft")).toEqual([]);
    expect(await guestClient.getSongList("nope")).toEqual([]);
  });

  it("needs a joined live room", async () => {
    const { host } = await party();
    await expectCode(device("stranger").getSongLists(), "not_joined");
    await expectCode(device("stranger").getSongList("list-christmas"), "not_joined");
    await host.actions.endRoom();
    await expectCode(device("guest").getSongLists(), "not_joined");
  });
});

describe("mock room client: host adds for a named singer", () => {
  it("sets the singer name; the item belongs to the host", async () => {
    const { host, tv } = await party();
    await host.actions.addToQueue(SONG_A, { singerName: "  Grandma   Joy " });
    expect(tv.snapshot.queue[0]).toMatchObject({
      singerName: "Grandma Joy",
      participantId: host.snapshot.me.id,
    });
    await tv.actions.addToQueue(SONG_B, { singerName: "Uncle Bob" });
    expect(tv.snapshot.queue[1].singerName).toBe("Uncle Bob");
  });

  it("guests may not, even with their own name", async () => {
    const { guest } = await party();
    await expectCode(guest.actions.addToQueue(SONG_A, { singerName: "Grandma" }), "not_allowed");
    await expectCode(guest.actions.addToQueue(SONG_A, { singerName: "Nok" }), "not_allowed");
    await guest.actions.addToQueue(SONG_A, {}); // no singer name: fine
  });

  it("validates the name like a display name", async () => {
    const { host } = await party();
    await expectCode(host.actions.addToQueue(SONG_A, { singerName: "   " }), "invalid_name");
    await expectCode(
      host.actions.addToQueue(SONG_A, { singerName: "x".repeat(31) }),
      "invalid_name",
    );
    await expectCode(host.actions.addToQueue(SONG_A, { singerName: "a\u0007b" }), "invalid_name");
  });

  it("the carol and midnight marker names are the host's: a guest can't take them", async () => {
    const { code, host, tv, guestClient } = await party();
    const stranger = device("stranger");
    for (const name of ["Everyone", "Everyone, last song", " ÉVERYONE ", "Nok (midnight)"]) {
      await expectCode(stranger.joinRoom(code, profile(name)), "invalid_name");
      // Nor rename into one later.
      await expectCode(guestClient.joinRoom(code, profile(name)), "invalid_name");
    }
    // The host and the TV queue for them as usual.
    await host.actions.addToQueue(SONG_A, { singerName: "Everyone" });
    await tv.actions.addToQueue(SONG_B, { singerName: "Everyone, last song" });
    await host.actions.addToQueue(SONG_B, { singerName: "Nok (midnight)" });
    expect(tv.snapshot.queue.map((i) => i.singerName)).toEqual([
      "Everyone",
      "Everyone, last song",
      "Nok (midnight)",
    ]);
  });

  it("the same song may wait for two singers, not twice for one", async () => {
    const { host, tv } = await party();
    await host.actions.addToQueue(SONG_A, { singerName: "Grandma" });
    await host.actions.addToQueue(SONG_A, { singerName: "Grandpa" });
    await host.actions.addToQueue(SONG_A); // for the host, as Ploy
    await expectCode(host.actions.addToQueue(SONG_A, { singerName: "grandma" }), "already_queued");
    await expectCode(host.actions.addToQueue(SONG_A, { singerName: "Ploy" }), "already_queued");
    expect(tv.snapshot.queue.map((i) => i.singerName)).toEqual(["Grandma", "Grandpa", "Ploy"]);
  });
});

describe("mock room client: party rules (as migration 0015)", () => {
  it("addToQueue resolves with the item id; the host queues for a guest, who may remove it", async () => {
    const { host, guest, tv } = await party();
    const nok = guest.snapshot.me.id;
    const { itemId } = await host.actions.addToQueue(SONG_A, { singerParticipantId: nok });
    expect(tv.snapshot.queue[0]).toMatchObject({
      id: itemId,
      singerName: "Nok",
      singerParticipantId: nok,
      participantId: host.snapshot.me.id,
      finishedAt: null,
    });
    const named = await host.actions.addToQueue(SONG_B, {
      singerParticipantId: nok,
      singerName: "Nok & Ploy",
    });
    expect(tv.snapshot.queue.find((i) => i.id === named.itemId)!.singerName).toBe("Nok & Ploy");
    await guest.actions.removeFromQueue(itemId);
    expect(tv.snapshot.queue.map((i) => i.id)).toEqual([named.itemId]);
  });

  it("a guest can't name a singer; a singer not in the room is refused", async () => {
    const { host, guest } = await party();
    await expectCode(
      guest.actions.addToQueue(SONG_A, { singerParticipantId: host.snapshot.me.id }),
      "not_allowed",
    );
    await expectCode(
      host.actions.addToQueue(SONG_A, { singerParticipantId: "p-nobody" }),
      "not_allowed",
    );
  });

  it("the singer can't rate it and ratingOpen says so; reaction counts once finished", async () => {
    const { host, guest, tv } = await party();
    const { itemId } = await host.actions.addToQueue(SONG_A, {
      singerParticipantId: guest.snapshot.me.id,
    });
    await start(tv);
    const mine = (who: { snapshot: RoomSnapshot }) =>
      who.snapshot.queue.find((i) => i.id === itemId)!;
    expect([mine(guest).ratingOpen, mine(host).ratingOpen, mine(tv).ratingOpen]).toEqual([
      false,
      false,
      false,
    ]);
    await expectCode(guest.actions.rateSong(itemId, 5), "rating_closed");
    const other = device("other");
    await other.joinRoom(tv.snapshot.room.code, profile("Ann"));
    const ann = open(other, tv.snapshot.room.code);
    await ann.ready;
    expect(mine(ann).ratingOpen).toBe(true);
    expect(mine(ann).reactionCounts).toBeUndefined();
    await ann.actions.react("👏");
    await ann.actions.react("👏");
    await guest.actions.react("🔥");
    await tv.actions.advanceQueue(itemId, "done");
    const done = tv.snapshot.history.find((i) => i.id === itemId)!;
    expect(done.finishedAt).toBeTruthy();
    expect(done.reactionCounts).toEqual({ "👏": 2, "🔥": 1, "😍": 0, "😂": 0, "🎉": 0, "🙌": 0 });
  });

  it("rotateHostKey: the old key is refused; demoteHost follows the server's rule", async () => {
    const { code, hostKey, host, tv, guest } = await party();
    await expectCode(guest.actions.rotateHostKey(), "not_allowed");
    const { hostKey: fresh } = await host.actions.rotateHostKey();
    expect(fresh).not.toBe(hostKey);
    await expectCode(device("x").claimHost(code, hostKey, profile("X")), "bad_host_key");
    const second = device("second");
    await second.claimHost(code, fresh, profile("Second"));
    const hostId = host.snapshot.me.id;
    const tvId = tv.snapshot.me.id;
    await expectCode(host.actions.demoteHost(tvId), "not_allowed");
    await expectCode(guest.actions.demoteHost(hostId), "not_allowed");
    await host.actions.demoteHost(guest.snapshot.me.id); // a guest: no-op
    const secondId = tv.snapshot.participants.find((p) => p.displayName === "Second")!.id;
    // Only the tv demotes another host; a host can't (nor then remove them).
    await expectCode(host.actions.demoteHost(secondId), "not_allowed");
    await expectCode(host.actions.removeParticipant(secondId), "not_allowed");
    const before = tv.snapshot.room.hostKeyRotatedAt;
    await host.actions.demoteHost(hostId); // stepping down, another host is left: fine
    expect(tv.snapshot.participants.find((p) => p.id === hostId)!.role).toBe("guest");
    expect(tv.snapshot.room.hostKeyRotatedAt).not.toBe(before);
    await expectCode(device("y").claimHost(code, fresh, profile("Y")), "bad_host_key");
    const s2 = open(second, code);
    await s2.ready;
    await expectCode(s2.actions.demoteHost(secondId), "not_allowed"); // the last host
    await tv.actions.demoteHost(secondId); // the tv can
    await expectCode(host.actions.getHostKey(), "not_allowed"); // the tv only
    const { hostKey: reissued } = await tv.actions.getHostKey();
    await device("z").claimHost(code, reissued, profile("Z"));
  });

  it("special songs: host and tv only, stamped, everyone songs named by the client", async () => {
    const { host, guest, tv } = await party();
    await host.actions.addToQueue(SONG_A, { special: "everyone" });
    await tv.actions.addToQueue(SONG_B, { special: "closing_carol" });
    await host.actions.addToQueue(SONG_C, {
      special: "midnight",
      singerParticipantId: guest.snapshot.me.id,
    });
    expect(tv.snapshot.queue.map((i) => [i.singerName, i.special])).toEqual([
      ["Everyone", "everyone"],
      ["Everyone, last song", "closing_carol"],
      ["Nok", "midnight"],
    ]);
    await expectCode(guest.actions.addToQueue(SONG_D, { special: "midnight" }), "not_allowed");
    await expectCode(
      host.actions.addToQueue(SONG_D, { special: "everyone", singerName: "Nok" }),
      "not_allowed",
    );
    // A name never makes a song special.
    await host.actions.addToQueue(SONG_D, { singerName: "Everyone, last song" });
    expect(tv.snapshot.queue.at(-1)!.special).toBeNull();
  });

  it("removing a guest takes the waiting songs queued for them too", async () => {
    const { host, guest, tv } = await party();
    await host.actions.addToQueue(SONG_A, { singerParticipantId: guest.snapshot.me.id });
    await host.actions.addToQueue(SONG_B);
    await host.actions.removeParticipant(guest.snapshot.me.id);
    expect(tv.snapshot.queue.map((i) => i.song.videoId)).toEqual([SONG_B]);
  });

  it("names: emoji joiners and flags are fine; hidden characters and marker-looking names refused at join", async () => {
    const { code } = await party();
    for (const name of [
      "Mia \u{1f9d1}\u200d\u{1f3a4}",
      "Ann \u{1f3f3}\ufe0f\u200d\u{1f308}",
      "\u0641\u0627\u0637\u0645\u0647\u200c\u0632\u0647\u0631\u0627",
    ])
      await device(`emoji-${name.length}`).joinRoom(code, profile(name));
    for (const name of ["\u3164", "\u200d", "Nok\u061c"])
      await expectCode(
        device(`bad-${name.codePointAt(0)}`).joinRoom(code, profile(name)),
        "invalid_name",
      );
    // Found in review: a variation selector inside "Everyone" (refused at join now).
    await expectCode(
      device("carol").joinRoom(code, profile("Every\ufe0fone, last song")),
      "invalid_name",
    );
  });

  it("names: invisible characters refused; names that only look close are fine", async () => {
    const { code, host } = await party();
    for (const name of ["No\u200bk", "Nok\u202e", "No\u00adk", "\ufeffNok", "Nok\u0090"])
      await expectCode(
        device(`d-${name.length}-${name.codePointAt(2)}`).joinRoom(code, profile(name)),
        "invalid_name",
      );
    await expectCode(
      host.actions.addToQueue(SONG_A, { singerName: "Gran\u200bdma" }),
      "invalid_name",
    );
    for (const name of ["Everyoneelse", "Midnight", "Everly (mid)"])
      await device(`ok-${name}`).joinRoom(code, profile(name));
  });
});

describe("mock room client: removing a guest", () => {
  it("removes the guest and their waiting songs; the playing song stays", async () => {
    const { tv, host, guest } = await party();
    await guest.actions.addToQueue(SONG_A);
    await guest.actions.addToQueue(SONG_B);
    await host.actions.addToQueue(SONG_C);
    await start(tv); // the guest's SONG_A plays
    const nok = guest.snapshot.me.id;
    await host.actions.removeParticipant(nok);
    expect(tv.snapshot.participants.map((p) => p.id)).not.toContain(nok);
    expect(tv.snapshot.queue.map((i) => [i.song.videoId, i.status])).toEqual([
      [SONG_A, "playing"],
      [SONG_C, "queued"],
    ]);
    expect(tv.snapshot.history).toEqual([]); // removed songs are not history
  });

  it("the removed device's subscription errors with removed, and it cannot come back", async () => {
    const { code, hostKey, host, guest, guestClient } = await party();
    await host.actions.removeParticipant(guest.snapshot.me.id);
    expect(guest.error?.code).toBe("removed");
    await expectCode(guestClient.joinRoom(code, profile("Nok again")), "removed");
    await expectCode(guestClient.claimHost(code, hostKey, profile("Nok")), "removed");
    await expectCode(guestClient.claimTv(code, hostKey), "removed");
    await expectCode(guestClient.getMembership(code), "removed");
    await expectCode(guest.actions.addToQueue(SONG_A), "removed");
    await expectCode(guestClient.getSongLists(), "not_joined");
    const again = open(guestClient, code);
    await again.ready;
    expect(again.error?.code).toBe("removed");
    // Being refused is not a wrong code: no misses were counted.
    for (let i = 0; i < 10; i++)
      await expectCode(guestClient.joinRoom(code, profile("Nok")), "removed");
    await expectCode(guestClient.joinRoom("ZZZZ", profile("Nok")), "room_not_found");
  });

  it("hosts and the tv remove guests; only the tv removes a host; nobody removes the tv", async () => {
    const { tv, host, guest, tvClient } = await party();
    await expectCode(guest.actions.removeParticipant(host.snapshot.me.id), "not_allowed");
    await expectCode(host.actions.removeParticipant(tv.snapshot.me.id), "not_allowed");
    await expectCode(tv.actions.removeParticipant(tv.snapshot.me.id), "not_allowed");
    await expectCode(host.actions.removeParticipant(host.snapshot.me.id), "not_allowed");
    await tv.actions.removeParticipant(guest.snapshot.me.id);
    // Twice (two hosts at once) or an unknown id: no-op.
    await host.actions.removeParticipant(guest.snapshot.me.id);
    await host.actions.removeParticipant("p-nope");
    expect(tv.snapshot.room.hostKeyRotatedAt).toBeNull(); // removing a guest: no rotation
    const { hostKey: before } = await tv.actions.getHostKey();
    await tv.actions.removeParticipant(host.snapshot.me.id);
    expect(tv.snapshot.participants.map((p) => p.role)).toEqual(["tv"]);
    expect(tv.snapshot.room.hostKeyRotatedAt).not.toBeNull();
    await expectCode(
      device("fresh").claimHost(tv.snapshot.room.code, before, profile("Back")),
      "bad_host_key",
    );
    expect((await tvClient.getMembership(tv.snapshot.room.code))?.role).toBe("tv");
  });

  it("removal is per room: the device may join another party", async () => {
    const { host, guest, guestClient } = await party();
    await host.actions.removeParticipant(guest.snapshot.me.id);
    const otherTv = device("tv-other");
    const other = await otherTv.createRoom("classic");
    await guestClient.joinRoom(other.code, profile("Nok"));
    expect(await guestClient.getMembership(other.code)).not.toBeNull();
  });
});

describe("mock room client: reactions and ratings", () => {
  let t = 0;
  const clock = () => new Date(t);
  const advanceClock = (ms: number) => {
    t += ms;
  };

  function clocked(id: string) {
    return createMockRoomClient({
      storage,
      session: new MemoryStorage(),
      deviceId: id,
      channel: null,
      youtubeDelayMs: 0,
      lookupVideo: async () => null,
      now: clock,
    });
  }

  function watch(client: ReturnType<typeof clocked>, code: string) {
    const reactions: Reaction[] = [];
    let snapshots = 0;
    let latest: RoomSnapshot | null = null;
    let error: RoomError | null = null;
    let sub!: ReturnType<typeof client.open>;
    const ready = new Promise<void>((resolve) => {
      sub = client.open(code, {
        onSnapshot: (s) => {
          snapshots++;
          latest = s;
          resolve();
        },
        onConnection: () => {},
        onReaction: (r) => reactions.push(r),
        onError: (e) => {
          error = e;
          resolve();
        },
      });
    });
    return {
      ready,
      reactions,
      get actions() {
        return sub.actions;
      },
      get snapshots() {
        return snapshots;
      },
      get snapshot() {
        return latest as unknown as RoomSnapshot;
      },
      get error() {
        return error as RoomError | null;
      },
      close: () => sub.close(),
    };
  }

  /** tv, host Ploy, guests Nok and Mali; Nok, Mali and Ploy each queue one song. */
  async function lively() {
    const tvClient = clocked("tv");
    const { code, hostKey } = await tvClient.createRoom("christmas");
    const hostClient = clocked("host");
    const nokClient = clocked("nok");
    const maliClient = clocked("mali");
    await hostClient.claimHost(code, hostKey, profile("Ploy"));
    await nokClient.joinRoom(code, profile("Nok"));
    await maliClient.joinRoom(code, profile("Mali"));
    const tv = watch(tvClient, code);
    const host = watch(hostClient, code);
    const nok = watch(nokClient, code);
    const mali = watch(maliClient, code);
    await Promise.all([tv.ready, host.ready, nok.ready, mali.ready]);
    await nok.actions.addToQueue(SONG_A);
    await mali.actions.addToQueue(SONG_B);
    await host.actions.addToQueue(SONG_C);
    return { code, tv, host, nok, mali, nokClient };
  }

  const item = (s: RoomSnapshot, videoId: string) =>
    [...s.queue, ...s.history].find((i) => i.song.videoId === videoId)!;

  beforeEach(() => {
    t = Date.parse("2026-12-24T20:00:00Z");
  });

  it("react: refused in the lobby, then reaches every subscription, the sender's included", async () => {
    const { tv, host, nok, mali } = await lively();
    await expectCode(nok.actions.react("👏"), "not_allowed");
    await tv.actions.openRoom();
    await nok.actions.react("🔥");
    for (const w of [tv, host, nok, mali]) {
      expect(w.reactions).toHaveLength(1);
      expect(w.reactions[0]).toMatchObject({
        emoji: "🔥",
        participantId: nok.snapshot.me.id,
        itemId: null,
        createdAt: "2026-12-24T20:00:00.000Z",
      });
    }
    await tv.actions.advanceQueue(null, "done");
    await mali.actions.react("😂");
    expect(tv.reactions[1].itemId).toBe(tv.snapshot.room.currentItemId);
    expect(tv.reactions[1].id).not.toBe(tv.reactions[0].id);
  });

  it("react: a reaction is not a room change (no new snapshot)", async () => {
    const { tv, nok } = await lively();
    await tv.actions.openRoom();
    const before = tv.snapshots;
    await nok.actions.react("🎉");
    expect(tv.reactions).toHaveLength(1);
    expect(tv.snapshots).toBe(before);
  });

  it("react: only the fixed emoji set", async () => {
    const { tv, nok } = await lively();
    await tv.actions.openRoom();
    await expectCode(nok.actions.react("💩" as never), "unknown");
    await expectCode(nok.actions.react("" as never), "unknown");
    for (const e of REACTION_EMOJI) {
      advanceClock(1_000);
      await nok.actions.react(e);
    }
    expect(tv.reactions.map((r) => r.emoji)).toEqual([...REACTION_EMOJI]);
  });

  it("react: 4 in any 2 seconds per device, then too_fast; other devices unaffected", async () => {
    const { tv, nok, mali } = await lively();
    await tv.actions.openRoom();
    for (let i = 0; i < 4; i++) await nok.actions.react("👏");
    await expectCode(nok.actions.react("👏"), "too_fast");
    await mali.actions.react("👏");
    advanceClock(1_999);
    await expectCode(nok.actions.react("👏"), "too_fast");
    advanceClock(1);
    await nok.actions.react("👏");
    // Refused taps are not counted: sustained, one every 500 ms keeps working.
    for (let i = 0; i < 6; i++) {
      advanceClock(500);
      await nok.actions.react("🙌");
    }
    expect(tv.reactions.filter((r) => r.participantId === nok.snapshot.me.id)).toHaveLength(11);
  });

  it("react and rateSong: ended rooms, removed and unjoined devices are refused", async () => {
    const { code, tv, host, nok, mali, nokClient } = await lively();
    await tv.actions.openRoom();
    await tv.actions.advanceQueue(null, "done");
    const playing = tv.snapshot.room.currentItemId!;
    await host.actions.removeParticipant(mali.snapshot.me.id);
    await expectCode(mali.actions.react("👏"), "removed");
    await expectCode(mali.actions.rateSong(playing, 5), "removed");
    const stranger = watch(clocked("stranger"), code);
    await stranger.ready;
    expect(stranger.error?.code).toBe("not_joined");
    await expectCode(stranger.actions.react("👏"), "not_joined");
    await host.actions.endRoom();
    await expectCode(host.actions.react("👏"), "room_ended");
    await expectCode(host.actions.rateSong(playing, 5), "room_ended");
    void nok;
    void nokClient;
  });

  it("rateSong: playing songs only, never your own, never by the tv; aggregates and myRating per device", async () => {
    const { tv, host, nok, mali } = await lively();
    await tv.actions.openRoom();
    const waiting = item(tv.snapshot, SONG_B).id;
    await expectCode(host.actions.rateSong(waiting, 4), "rating_closed");
    await tv.actions.advanceQueue(null, "done");
    const nokSong = item(tv.snapshot, SONG_A).id; // Nok's, now playing
    await expectCode(nok.actions.rateSong(nokSong, 5), "rating_closed");
    await expectCode(tv.actions.rateSong(nokSong, 5), "rating_closed");
    await expectCode(host.actions.rateSong("q-nope", 5), "rating_closed");
    await expectCode(host.actions.rateSong(nokSong, 0 as never), "unknown");
    await expectCode(host.actions.rateSong(nokSong, 3.5 as never), "unknown");
    await expectCode(host.actions.rateSong(nokSong, 6 as never), "unknown");

    await host.actions.rateSong(nokSong, 4);
    await mali.actions.rateSong(nokSong, 5);
    expect(item(tv.snapshot, SONG_A)).toMatchObject({
      crowdScore: 4.5,
      ratingCount: 2,
      myRating: null,
    });
    expect(item(host.snapshot, SONG_A).myRating).toBe(4);
    expect(item(mali.snapshot, SONG_A).myRating).toBe(5);
    expect(item(nok.snapshot, SONG_A).myRating).toBeNull();

    // Rating again replaces; the same score again changes nothing.
    await host.actions.rateSong(nokSong, 2);
    expect(item(tv.snapshot, SONG_A)).toMatchObject({ crowdScore: 3.5, ratingCount: 2 });
    const before = tv.snapshots;
    await host.actions.rateSong(nokSong, 2);
    expect(tv.snapshots).toBe(before);

    // Means are to one decimal: 2, 5, 5 -> 4.0; then 1, 5, 5 -> 3.7.
    const extra = clocked("extra");
    await extra.joinRoom(tv.snapshot.room.code, profile("Extra"));
    const ex = watch(extra, tv.snapshot.room.code);
    await ex.ready;
    await ex.actions.rateSong(nokSong, 5);
    expect(item(tv.snapshot, SONG_A).crowdScore).toBe(4);
    await host.actions.rateSong(nokSong, 1);
    expect(item(tv.snapshot, SONG_A).crowdScore).toBe(3.7);
  });

  it("rateSong: open until the song after it finishes; finished items carry their score in history", async () => {
    const { tv, host, mali } = await lively();
    await tv.actions.openRoom();
    await tv.actions.advanceQueue(null, "done"); // A (Nok's) plays
    const a = item(tv.snapshot, SONG_A).id;
    await host.actions.rateSong(a, 5);
    await tv.actions.advanceQueue(a, "done"); // A done, B (Mali's) plays
    advanceClock(15 * 60_000); // a long song: past 10 minutes, but B still plays
    await mali.actions.rateSong(a, 3);
    expect(tv.snapshot.history[0]).toMatchObject({ id: a, crowdScore: 4, ratingCount: 2 });
    const b = tv.snapshot.room.currentItemId!;
    await host.actions.restartSong(); // a restart does not move B's start
    await mali.actions.rateSong(a, 4);
    await tv.actions.advanceQueue(b, "done"); // B done: A closes
    await expectCode(mali.actions.rateSong(a, 5), "rating_closed");
    await host.actions.rateSong(b, 4); // B still open while C plays
  });

  it("rateSong: with nothing after it, open for 10 minutes; a later song does not reopen it", async () => {
    const { tv, host, nok, mali } = await lively();
    await tv.actions.openRoom();
    await host.actions.removeFromQueue(item(tv.snapshot, SONG_C).id);
    const song = 3 * 60_000; // songs take time: starts and ends never tie
    await tv.actions.advanceQueue(null, "done"); // A plays
    const a = tv.snapshot.room.currentItemId!;
    advanceClock(song);
    await tv.actions.advanceQueue(a, "done"); // B plays
    const b = tv.snapshot.room.currentItemId!;
    advanceClock(song);
    await tv.actions.advanceQueue(b, "done"); // nothing after B: idle
    expect(tv.snapshot.room.currentItemId).toBeNull();
    advanceClock(10 * 60_000 - 1);
    await nok.actions.rateSong(b, 5);
    advanceClock(1);
    await expectCode(nok.actions.rateSong(b, 4), "rating_closed");

    // Idle 11 minutes, then a new song starts: B stays closed.
    await mali.actions.addToQueue(SONG_D);
    await tv.actions.advanceQueue(null, "done");
    await expectCode(nok.actions.rateSong(b, 4), "rating_closed");

    // A song that starts within the 10 minutes keeps it open while it plays.
    const d = tv.snapshot.room.currentItemId!;
    advanceClock(song);
    await tv.actions.advanceQueue(d, "done");
    advanceClock(9 * 60_000);
    await nok.actions.addToQueue(SONG_B);
    await tv.actions.advanceQueue(null, "done");
    advanceClock(5 * 60_000);
    await host.actions.rateSong(d, 2);
  });

  it("rateSong: 3 changes in any 3 seconds per device, across songs; the same score is a free no-op", async () => {
    const { tv, host, mali } = await lively();
    await tv.actions.openRoom();
    await tv.actions.advanceQueue(null, "done"); // A (Nok's) plays
    const a = item(tv.snapshot, SONG_A).id;
    await mali.actions.rateSong(a, 1);
    await mali.actions.rateSong(a, 2);
    advanceClock(60_000);
    await tv.actions.advanceQueue(a, "done"); // B (Mali's) plays; A stays open
    await mali.actions.rateSong(a, 1);
    await host.actions.rateSong(a, 5);
    advanceClock(2_000);
    await mali.actions.rateSong(a, 2);
    await mali.actions.rateSong(a, 1);
    await expectCode(mali.actions.rateSong(a, 2), "too_fast");
    const before = tv.snapshots;
    await mali.actions.rateSong(a, 1); // the same score: resolves, changes nothing
    expect(tv.snapshots).toBe(before);
    expect(item(mali.snapshot, SONG_A).myRating).toBe(1);
    advanceClock(999);
    await expectCode(mali.actions.rateSong(a, 3), "too_fast");
    advanceClock(1);
    await mali.actions.rateSong(a, 3);
  });

  it("react: at most 20 a second per room, whoever sends them", async () => {
    const tvClient = clocked("tv");
    const { code } = await tvClient.createRoom("christmas");
    const tv = watch(tvClient, code);
    await tv.ready;
    await tv.actions.openRoom();
    const crowd = [];
    for (let i = 0; i < 6; i++) {
      const c = clocked(`c${i}`);
      await c.joinRoom(code, profile(`C${i}`));
      const w = watch(c, code);
      await w.ready;
      crowd.push(w);
    }
    for (const w of crowd.slice(0, 5)) for (let i = 0; i < 4; i++) await w.actions.react("🎉");
    await expectCode(crowd[5].actions.react("👏"), "too_fast"); // has sent nothing itself
    expect(tv.reactions).toHaveLength(20);
    advanceClock(1_000);
    await crowd[5].actions.react("👏");
  });

  it("rateSong: skipped and failed songs are not rated", async () => {
    const { tv, host, nok } = await lively();
    await tv.actions.openRoom();
    await tv.actions.advanceQueue(null, "done"); // A plays
    const a = tv.snapshot.room.currentItemId!;
    await host.actions.skipSong(a);
    await expectCode(host.actions.rateSong(a, 3), "rating_closed");
    const b = tv.snapshot.room.currentItemId!;
    await tv.actions.advanceQueue(b, "failed");
    await expectCode(nok.actions.rateSong(b, 3), "rating_closed");
    expect(item(tv.snapshot, SONG_A)).toMatchObject({
      status: "skipped",
      crowdScore: null,
      ratingCount: 0,
    });
  });
});

describe("mock room client: song reports", () => {
  it("any member of a live room may report, the lobby included; again replaces", async () => {
    const { tv, host, guest, guestClient } = await party();
    await guest.actions.reportSong(SONG_A, "advert", "  An ad for 30 seconds first  ");
    await host.actions.reportSong(SONG_A, "wrong_song");
    await tv.actions.reportSong(SONG_B, "wont_play");
    let reports = readMockSongReports(storage);
    expect(reports).toHaveLength(3);
    expect(reports.find((r) => r.deviceId === "guest")).toMatchObject({
      videoId: SONG_A,
      reason: "advert",
      note: "An ad for 30 seconds first",
      state: "open",
    });
    // Again: the same row, new reason and note (blank means none).
    await guest.actions.reportSong(SONG_A, "bad_quality", "   ");
    reports = readMockSongReports(storage);
    expect(reports).toHaveLength(3);
    expect(reports.find((r) => r.deviceId === "guest")).toMatchObject({
      reason: "bad_quality",
      note: null,
    });
    // A report changes nothing in the room or the library.
    expect((await guestClient.getSongs([SONG_A])).map((s) => s.videoId)).toEqual([SONG_A]);
  });

  it("validates the reason, the note and the video", async () => {
    const { guest } = await party();
    await expectCode(guest.actions.reportSong(SONG_A, "boring" as never), "unknown");
    await expectCode(guest.actions.reportSong(SONG_A, "other", "x".repeat(201)), "unknown");
    await expectCode(guest.actions.reportSong(SONG_A, "other", "bad\u0007bell"), "unknown");
    await guest.actions.reportSong(SONG_A, "other", "x".repeat(200));
    await guest.actions.reportSong(SONG_A, "other", "line one\nline two");
    await guest.actions.reportSong(SONG_A, "other", "🎤".repeat(200)); // characters, not UTF-16 units
    await expectCode(guest.actions.reportSong("xxxxxxxxxxx", "other"), "song_not_found");
  });

  it("refuses invisible and reordering characters in the note, like the backend", async () => {
    const { guest } = await party();
    for (const ch of [
      "\u0080",
      "\u009f",
      "\u00ad",
      "\u200b",
      "\u200f",
      "\u202a",
      "\u202e",
      "\u2060",
      "\u2069",
      "\ufeff",
    ]) {
      await expectCode(guest.actions.reportSong(SONG_A, "other", `ok${ch}ok`), "unknown");
    }
    await guest.actions.reportSong(SONG_A, "other", "Café — เพลงผิด €5");
  });

  it("again with the same reason: a dismissed report stays dismissed (the note updates); a new reason opens it", async () => {
    const { guest } = await party();
    await guest.actions.reportSong(SONG_A, "advert", "first");
    // The admin area dismisses it (the mock has no admin functions: edit the store).
    const stored = readMockSongReports(storage).map((r) => ({ ...r, state: "dismissed" as const }));
    storage.setItem("encore:mock:reports", JSON.stringify(stored));
    await guest.actions.reportSong(SONG_A, "advert", "second");
    expect(readMockSongReports(storage)[0]).toMatchObject({ state: "dismissed", note: "second" });
    await guest.actions.reportSong(SONG_A, "wrong_song");
    expect(readMockSongReports(storage)[0]).toMatchObject({ state: "open", reason: "wrong_song" });
  });

  it("20 new videos per device per day; replacing one does not count", async () => {
    let t = Date.parse("2026-12-24T20:00:00Z");
    const make = (id: string) =>
      createMockRoomClient({
        storage,
        session: new MemoryStorage(),
        deviceId: id,
        channel: null,
        now: () => new Date(t),
      });
    const tvClient = make("tv");
    const { code } = await tvClient.createRoom("classic");
    const g = make("g");
    await g.joinRoom(code, profile("G"));
    const sub = g.open(code, { onSnapshot() {}, onConnection() {}, onError() {} });
    const ids = MOCK_CATALOGUE.slice(0, 21).map((s) => s.videoId);
    for (const id of ids.slice(0, 20)) await sub.actions.reportSong(id, "other");
    await expectCode(sub.actions.reportSong(ids[20], "other"), "too_many_reports");
    await sub.actions.reportSong(ids[0], "advert"); // a replacement still works
    const other = make("other");
    await other.joinRoom(code, profile("O"));
    await other
      .open(code, { onSnapshot() {}, onConnection() {}, onError() {} })
      .actions.reportSong(ids[20], "other");
    t += 86_400_000 + 1;
    await sub.actions.reportSong(ids[20], "other");
    sub.close();
  });

  it("removed, unjoined devices and ended rooms are refused", async () => {
    const { code, host, guest } = await party();
    const stranger = device("stranger").open(code, {
      onSnapshot() {},
      onConnection() {},
      onError() {},
    });
    await expectCode(stranger.actions.reportSong(SONG_A, "other"), "not_joined");
    await host.actions.removeParticipant(guest.snapshot.me.id);
    await expectCode(guest.actions.reportSong(SONG_A, "other"), "removed");
    await host.actions.endRoom();
    await expectCode(host.actions.reportSong(SONG_A, "other"), "room_ended");
    expect(readMockSongReports(storage)).toHaveLength(0);
  });
});

describe("library songs and getMedia", () => {
  /** Blob URLs we can inspect and count. */
  function fakeUrls() {
    const live = new Map<string, Blob>();
    const revoked: string[] = [];
    let n = 0;
    return {
      live,
      revoked,
      objectUrls: {
        create: (blob: Blob) => {
          const url = `blob:mock/${++n}`;
          live.set(url, blob);
          return url;
        },
        revoke: (url: string) => {
          live.delete(url);
          revoked.push(url);
        },
      },
    };
  }

  async function libraryParty(urls = fakeUrls()) {
    const tvClient = device("tv", { objectUrls: urls.objectUrls });
    const hostClient = device("host");
    const { code, hostKey } = await tvClient.createRoom("christmas");
    await hostClient.claimHost(code, hostKey, profile("Ploy"));
    const tv = open(tvClient, code);
    const host = open(hostClient, code);
    await Promise.all([tv.ready, host.ready]);
    return { code, tv, host, urls };
  }

  const [POLKA, SHUFFLE, LANTERN] = MOCK_LIBRARY_SONGS.map((s) => s.videoId);
  const playingId = (tv: { snapshot: RoomSnapshot }) => tv.snapshot.room.currentItemId!;
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("three library songs: file: ids, no thumbnail, my karaoke files, starred; listed lengths, short media", () => {
    expect(MOCK_LIBRARY_SONGS).toHaveLength(3);
    for (const s of MOCK_LIBRARY_SONGS) {
      expect(s.videoId).toMatch(LIBRARY_ID);
      expect(s).toMatchObject({
        source: "library",
        thumbnailUrl: null,
        channelTitle: "My karaoke files",
        starredChannel: true,
      });
    }
    // The catalogue's lengths are songs' lengths, inside search's 60-900 s...
    for (const s of MOCK_LIBRARY_SONGS) {
      expect(s.durationSeconds).toBeGreaterThanOrEqual(60);
      expect(s.durationSeconds).toBeLessThanOrEqual(900);
    }
    // ...and the media the mock serves is short, so a file plays out fast.
    expect(MOCK_MEDIA_SECONDS[MOCK_LIBRARY_SONGS[0].videoId]).toBe(6);
    expect(Math.max(...Object.values(MOCK_MEDIA_SECONDS))).toBeLessThan(100);
    expect(MOCK_CATALOGUE.slice(-3)).toEqual(MOCK_LIBRARY_SONGS);
  });

  it("library titles share no word with any other mock song", () => {
    const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const others = new Set(
      [...MOCK_CATALOGUE.slice(0, -3), ...MOCK_YOUTUBE_RESULTS].flatMap((s) =>
        words(`${s.song} ${s.artist}`),
      ),
    );
    for (const s of MOCK_LIBRARY_SONGS)
      for (const w of words(`${s.song} ${s.artist}`)) {
        if (w === "the") continue;
        expect(others.has(w), w).toBe(false);
      }
  });

  it("search lists only songs of 60-900 s (or unknown length), as the real one; queueing directly still works", async () => {
    const { host } = await libraryParty();
    const short = {
      ...MOCK_LIBRARY_SONGS[0],
      videoId: "file:encoremockshrt22",
      song: "Doorbell Ditty",
      durationSeconds: 20,
    };
    const long = {
      ...short,
      videoId: "file:encoremocklong33",
      song: "Doorbell Medley",
      durationSeconds: 1200,
    };
    const unknown = {
      ...short,
      videoId: "file:encoremockunkn44",
      song: "Doorbell Waltz",
      durationSeconds: null,
    };
    const edge = {
      ...short,
      videoId: "file:encoremockedge55",
      song: "Doorbell Reel",
      durationSeconds: 60,
    };
    storage.setItem("encore:mock:catalogue-extras", JSON.stringify([short, long, unknown, edge]));
    const found = await device("tv").searchCatalogue("doorbell");
    expect(found.map((s) => s.song).sort()).toEqual(["Doorbell Reel", "Doorbell Waltz"]);
    // Not searchable, but a list or a direct add still queues it.
    await host.actions.addToQueue(short.videoId);
    expect(host.snapshot.queue.at(-1)?.song.videoId).toBe(short.videoId);
  });

  it("are found by search and queue like any song", async () => {
    const { tv, host } = await libraryParty();
    const found = await device("tv").searchCatalogue("polka");
    expect(found.map((s) => s.videoId)).toEqual([POLKA]);
    await host.actions.addToQueue(POLKA);
    await start(tv);
    expect(tv.snapshot.queue[0].song).toMatchObject({ videoId: POLKA, source: "library" });
  });

  it("the TV gets blob URLs of a silent MP3 and a CD+G stream as long as the song", async () => {
    const { tv, host, urls } = await libraryParty();
    await host.actions.addToQueue(POLKA);
    await start(tv);
    const t0 = Date.now();
    const media = await tv.actions.getMedia(playingId(tv));
    expect(media.audioUrl).toMatch(/^blob:/);
    expect(media.cdgUrl).toMatch(/^blob:/);
    const expires = Date.parse(media.expiresAt) - t0;
    expect(expires).toBeGreaterThan(29 * 60_000);
    expect(expires).toBeLessThanOrEqual(30 * 60_000 + 1000);
    const audio = urls.live.get(media.audioUrl)!;
    const cdg = urls.live.get(media.cdgUrl)!;
    expect(audio.type).toBe("audio/mpeg");
    expect(cdg.size).toBe(6 * 300 * 24);
    const head = new Uint8Array(await audio.arrayBuffer()).subarray(0, 2);
    expect([...head]).toEqual([0xff, 0xfb]);
  });

  it("only the TV, only the item playing now, only a library song", async () => {
    const { code, tv, host } = await libraryParty();
    await host.actions.addToQueue(SONG_A);
    await host.actions.addToQueue(SHUFFLE);
    await start(tv);
    const youtubeItem = playingId(tv);
    await expectCode(tv.actions.getMedia(youtubeItem), "song_not_found");
    await settle();
    const waiting = tv.snapshot.queue.find((i) => i.song.videoId === SHUFFLE)!;
    await expectCode(tv.actions.getMedia(waiting.id), "song_not_found");
    await tv.actions.advanceQueue(youtubeItem, "done");
    await settle();
    expect(playingId(tv)).toBe(waiting.id);
    await expect(tv.actions.getMedia(waiting.id)).resolves.toBeTruthy();
    await expectCode(host.actions.getMedia(waiting.id), "not_allowed");
    const guestClient = device("guest");
    await guestClient.joinRoom(code, profile("Nok"));
    const guest = open(guestClient, code);
    await guest.ready;
    await expectCode(guest.actions.getMedia(waiting.id), "not_allowed");
    await expectCode(tv.actions.getMedia("q-nope"), "song_not_found");
    // Finished: no longer the item playing now.
    await tv.actions.advanceQueue(waiting.id, "done");
    await expectCode(tv.actions.getMedia(waiting.id), "song_not_found");
    await host.actions.endRoom();
    await expectCode(tv.actions.getMedia(waiting.id), "room_ended");
  });

  it("revokes old URLs: a long party keeps at most two sets alive", async () => {
    const { tv, host, urls } = await libraryParty();
    for (const id of [POLKA, SHUFFLE, LANTERN]) await host.actions.addToQueue(id);
    await start(tv);
    const first = playingId(tv);
    const a = await tv.actions.getMedia(first);
    const b = await tv.actions.getMedia(first); // asked again (expiry, a failed load)
    expect(urls.live.size).toBe(4);
    const c = await tv.actions.getMedia(first);
    expect(urls.live.size).toBe(4);
    expect(urls.revoked).toEqual([a.audioUrl, a.cdgUrl]);
    expect([...urls.live.keys()]).toEqual([b.audioUrl, b.cdgUrl, c.audioUrl, c.cdgUrl]);
    await tv.actions.advanceQueue(first, "done");
    await settle();
    const d = await tv.actions.getMedia(playingId(tv));
    expect([...urls.live.keys()]).toEqual([d.audioUrl, d.cdgUrl]);
    expect(urls.revoked).toHaveLength(6);
  });

  it("media_unavailable and broken media, switched on through storage", async () => {
    const { tv, host, urls } = await libraryParty();
    await host.actions.addToQueue(POLKA);
    await start(tv);
    const item = playingId(tv);

    setMockMediaFailure(storage, POLKA, "unavailable");
    expect(JSON.parse(storage.getItem(MOCK_MEDIA_FAIL_KEY)!)).toEqual({ [POLKA]: "unavailable" });
    await expectCode(tv.actions.getMedia(item), "media_unavailable");

    setMockMediaFailure(storage, POLKA, null);
    setMockMediaFailure(storage, "*", "broken");
    const broken = await tv.actions.getMedia(item);
    expect(urls.live.get(broken.cdgUrl)!.size).toBe(0);
    expect(await urls.live.get(broken.audioUrl)!.text()).toBe("not audio");

    storage.setItem(MOCK_MEDIA_FAIL_KEY, "not json");
    const fine = await tv.actions.getMedia(item);
    expect(urls.live.get(fine.cdgUrl)!.size).toBe(6 * 300 * 24);
  });

  it("audio-only and CDG-only breakage, and the -once modes", async () => {
    const { tv, host, urls } = await libraryParty();
    await host.actions.addToQueue(POLKA);
    await host.actions.addToQueue(SHUFFLE);
    await start(tv);
    const item = playingId(tv);
    const cdgSize = async (u: string) => urls.live.get(u)!.size;
    const audioText = async (u: string) => (await urls.live.get(u)!.text()).slice(0, 9);

    setMockMediaFailure(storage, POLKA, "broken-audio");
    let m = await tv.actions.getMedia(item);
    expect(await audioText(m.audioUrl)).toBe("not audio");
    expect(await cdgSize(m.cdgUrl)).toBe(6 * 300 * 24);

    setMockMediaFailure(storage, POLKA, "broken-cdg");
    m = await tv.actions.getMedia(item);
    expect(await audioText(m.audioUrl)).not.toBe("not audio");
    expect(await cdgSize(m.cdgUrl)).toBe(0);

    // -once: the first answer for an item is broken, the next one works.
    setMockMediaFailure(storage, POLKA, "broken-once");
    m = await tv.actions.getMedia(item);
    expect(await audioText(m.audioUrl)).toBe("not audio");
    expect(await cdgSize(m.cdgUrl)).toBe(0);
    m = await tv.actions.getMedia(item);
    expect(await audioText(m.audioUrl)).not.toBe("not audio");
    expect(await cdgSize(m.cdgUrl)).toBe(6 * 300 * 24);

    // Per item: the next song gets its own one broken answer.
    setMockMediaFailure(storage, POLKA, null);
    setMockMediaFailure(storage, "*", "broken-cdg-once");
    await tv.actions.advanceQueue(item, "done");
    await settle();
    const next = playingId(tv);
    m = await tv.actions.getMedia(next);
    expect(await cdgSize(m.cdgUrl)).toBe(0);
    expect(await audioText(m.audioUrl)).not.toBe("not audio");
    m = await tv.actions.getMedia(next);
    expect(await cdgSize(m.cdgUrl)).toBe(15 * 300 * 24);

    // Unknown modes are ignored.
    storage.setItem(MOCK_MEDIA_FAIL_KEY, JSON.stringify({ "*": "melted" }));
    m = await tv.actions.getMedia(next);
    expect(await cdgSize(m.cdgUrl)).toBe(15 * 300 * 24);
  });

  it("offline: network", async () => {
    const { tv, host } = await libraryParty();
    await host.actions.addToQueue(POLKA);
    await start(tv);
    const tvClient = device("tv");
    tvClient.setConnection("offline");
    const sub = open(tvClient, tv.snapshot.room.code);
    await expectCode(sub.actions.getMedia(playingId(tv)), "network");
  });
});

describe("trusted screens (mock)", () => {
  it("trusted by default; with the switch on, getMedia and adding a library song refuse (tv_not_trusted)", async () => {
    const { MOCK_SCREEN_UNTRUSTED_KEY } = await import("./mock-client");
    const tvClient = device("tv");
    const hostClient = device("host");
    const { code, hostKey } = await tvClient.createRoom("christmas");
    await hostClient.claimHost(code, hostKey, profile("Ploy"));
    const tv = open(tvClient, code);
    const host = open(hostClient, code);
    await Promise.all([tv.ready, host.ready]);
    const [lib, other] = MOCK_LIBRARY_SONGS.map((s) => s.videoId);
    await host.actions.addToQueue(lib);
    await start(tv);
    await new Promise((r) => setTimeout(r, 0));
    const item = tv.snapshot.room.currentItemId!;
    await expect(tv.actions.getMedia(item)).resolves.toMatchObject({
      audioUrl: expect.any(String),
    });

    storage.setItem(MOCK_SCREEN_UNTRUSTED_KEY, "1");
    await expectCode(tv.actions.getMedia(item), "tv_not_trusted");
    await expectCode(host.actions.addToQueue(other), "tv_not_trusted");
    await host.actions.addToQueue(SONG_A); // YouTube songs still fine
    storage.removeItem(MOCK_SCREEN_UNTRUSTED_KEY);
    await host.actions.addToQueue(other);
  });
});
