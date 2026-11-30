// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MOCK_CATALOGUE } from "../room/mock-catalogue";
import { THEMES } from "../../themes";
import {
  applyThemeLists,
  describePlans,
  featuredMissing,
  pickBest,
  planThemeLists,
  score,
  seedDescription,
  seedHash,
  type Candidate,
  type ThemeList,
  type ThemeListStore,
} from "./theme-lists";
import { LEGACY_SEED_NOTE } from "../room/list-description";

/** The featured ids that exist only in the mock catalogue (not on the real database). */
const MOCK_ONLY = [
  "Ge01y3IRrXE",
  "CgVhqLL1duA",
  "QMmc5ed_cgY",
  "JRNs1yGfbsU",
  "1IvFsW3O4gI",
  "KPef-TD9Iuk",
  "ssYXSm6b_n4",
  "on2ertN_ADE",
  "GzoTgLGX7IM",
  "qWst8V-P9qw",
  "58IIxMygvn0",
  "KRP0wt0-pyY",
];

const c = (over: Partial<Candidate> & Pick<Candidate, "videoId" | "song">): Candidate => ({
  artist: null,
  rawTitle: `${over.artist ?? ""} - ${over.song} (Karaoke Version)`,
  durationSeconds: 240,
  embeddable: true,
  hidden: false,
  starredChannel: false,
  ...over,
});

/**
 * A stand-in for the real catalogue: the mock catalogue without the mock-only ids,
 * plus other uploads of those songs, with decoys (live, too long, hidden, the wrong
 * artist, not playable).
 */
const REAL: Candidate[] = [
  ...MOCK_CATALOGUE.filter((s) => !MOCK_ONLY.includes(s.videoId)).map((s) =>
    c({
      videoId: s.videoId,
      song: s.song,
      artist: s.artist,
      rawTitle: s.rawTitle,
      durationSeconds: s.durationSeconds,
      starredChannel: s.starredChannel,
    }),
  ),
  c({ videoId: "abbaDQ00001", song: "Dancing Queen", artist: "ABBA", starredChannel: true }),
  c({
    videoId: "abbaDQlive1",
    song: "Dancing Queen",
    artist: "ABBA",
    rawTitle: "ABBA - Dancing Queen (Live) Karaoke",
    starredChannel: true,
  }),
  c({
    videoId: "sweetCar001",
    song: "Sweet Caroline",
    artist: "Neil Diamond",
    durationSeconds: 1500,
  }),
  c({ videoId: "sweetCar002", song: "Sweet Caroline", artist: "Neil Diamond" }),
  c({
    videoId: "wannaDance1",
    song: "I Wanna Dance With Somebody",
    artist: "Whitney Houston",
    hidden: true,
  }),
  c({ videoId: "lastXmas001", song: "Last Christmas", artist: "Wham!", starredChannel: true }),
  c({
    videoId: "lastXmas002",
    song: "Last Christmas",
    artist: "Taylor Swift",
    starredChannel: true,
  }),
  c({
    videoId: "rockinXmas1",
    song: "Rockin' Around the Christmas Tree",
    artist: "Brenda Lee",
    durationSeconds: 130,
  }),
  c({ videoId: "santaTell01", song: "Santa Tell Me", artist: "Ariana Grande", embeddable: false }),
  c({
    videoId: "bubleXmas01",
    song: "It's Beginning to Look a Lot Like Christmas",
    artist: "Michael Buble",
  }),
  c({ videoId: "celebrate01", song: "Celebration", artist: "Kool and the Gang" }),
  c({
    videoId: "gotFeelin01",
    song: "I Gotta Feeling",
    artist: "Black Eyed Peas",
    rawTitle: "Black Eyed Peas - I Gotta Feeling (Karaoke)",
  }),
  c({
    videoId: "uptownFnk01",
    song: "Uptown Funk",
    artist: "Mark Ronson",
    rawTitle: "Mark Ronson - Uptown Funk ft. Bruno Mars (Karaoke)",
    starredChannel: true,
  }),
  c({ videoId: "shutUpDnc01", song: "Shut Up and Dance", artist: "Walk the Moon" }),
  // No real "Dancing In The Moonlight": that pick stays empty.
];

class FakeStore implements ThemeListStore {
  lists = new Map<string, ThemeList & { themeId: string }>();
  writes = 0;
  constructor(private readonly catalogue: Candidate[]) {}
  async candidates(song: string) {
    const q = song.toLowerCase();
    return this.catalogue.filter(
      (x) => x.song.toLowerCase().includes(q) && x.embeddable && !x.hidden,
    );
  }
  async playableIds(ids: string[]) {
    return new Set(
      this.catalogue
        .filter((x) => ids.includes(x.videoId) && x.embeddable && !x.hidden)
        .map((x) => x.videoId),
    );
  }
  async themeList(themeId: string) {
    const l = [...this.lists.values()].find((x) => x.themeId === themeId);
    return l ? { ...l, videoIds: [...l.videoIds] } : null;
  }
  async saveList(l: {
    id: string | null;
    title: string;
    description: string;
    themeId: string;
    published: boolean;
  }) {
    this.writes++;
    const id = l.id ?? `list-${this.lists.size + 1}`;
    const prev = this.lists.get(id);
    this.lists.set(id, {
      id,
      title: l.title,
      description: l.description,
      published: l.published,
      themeId: l.themeId,
      videoIds: prev?.videoIds ?? [],
    });
    return id;
  }
  async setSongs(id: string, _have: string[], want: string[]) {
    this.writes++;
    this.lists.get(id)!.videoIds = [...want];
  }
}

describe("matching a featured song to the real catalogue", () => {
  const want = { featuredId: "zzzzzzzzzzz", song: "Dancing Queen", artist: "ABBA" };

  it("must be playable, unhidden, 1-10 minutes, and the song", () => {
    expect(score(want, c({ videoId: "a", song: "Dancing Queen", artist: "ABBA" }))).not.toBeNull();
    expect(score(want, c({ videoId: "a", song: "Dancing Queen", embeddable: false }))).toBeNull();
    expect(score(want, c({ videoId: "a", song: "Dancing Queen", hidden: true }))).toBeNull();
    expect(score(want, c({ videoId: "a", song: "Dancing Queen", durationSeconds: 30 }))).toBeNull();
    expect(
      score(want, c({ videoId: "a", song: "Dancing Queen", durationSeconds: 900 })),
    ).toBeNull();
    expect(score(want, c({ videoId: "a", song: "Dancing" }))).toBeNull();
    // A longer name needs the artist: "Dancing Queen (Remix)" by someone else is not it.
    expect(
      score(
        want,
        c({ videoId: "a", song: "Dancing Queen Medley", artist: "Other", rawTitle: "x" }),
      ),
    ).toBeNull();
  });

  it("the featured id itself, then the artist, a starred channel, karaoke, length; not live", () => {
    const best = pickBest(want, [
      c({ videoId: "starred", song: "Dancing Queen", artist: "ABBA", starredChannel: true }),
      c({ videoId: "plain", song: "Dancing Queen", artist: "ABBA" }),
      c({
        videoId: "live",
        song: "Dancing Queen",
        artist: "ABBA",
        starredChannel: true,
        rawTitle: "ABBA - Dancing Queen (Live) Karaoke",
      }),
      c({ videoId: "other", song: "Dancing Queen", artist: "A Teens", starredChannel: true }),
    ]);
    expect(best?.videoId).toBe("starred");
    expect(
      pickBest(want, [
        c({ videoId: "starred", song: "Dancing Queen", artist: "ABBA", starredChannel: true }),
        c({ videoId: "zzzzzzzzzzz", song: "Dancing Queen", artist: "ABBA" }),
      ])?.videoId,
    ).toBe("zzzzzzzzzzz");
  });
});

describe("the seed, against a stand-in for the real catalogue", () => {
  it("dry run: picks per theme, the mock-only songs replaced by real ones", async () => {
    const store = new FakeStore(REAL);
    const plans = await planThemeLists(store);
    expect(store.writes).toBe(0);
    expect(plans.map((p) => [p.themeId, p.action])).toEqual([
      ["classic", "create"],
      ["christmas", "create"],
      ["new-year", "create"],
    ]);
    const pick = (theme: string, song: string) =>
      plans.find((p) => p.themeId === theme)!.picks.find((x) => x.want.song === song)!.pick
        ?.videoId ?? null;
    expect(pick("classic", "Dancing Queen")).toBe("abbaDQ00001");
    expect(pick("classic", "Sweet Caroline")).toBe("sweetCar002");
    expect(pick("classic", "I Wanna Dance With Somebody")).toBeNull();
    expect(pick("christmas", "Last Christmas")).toBe("lastXmas001");
    expect(pick("christmas", "Santa Tell Me")).toBeNull();
    expect(pick("christmas", "It's Beginning to Look a Lot Like Christmas")).toBe("bubleXmas01");
    expect(pick("new-year", "Celebration")).toBe("celebrate01");
    expect(pick("new-year", "Uptown Funk")).toBe("uptownFnk01");
    expect(pick("new-year", "Dancing In The Moonlight")).toBeNull();
    // Featured ids the stand-in has are kept as they are.
    for (const t of THEMES)
      for (const id of t.featured.filter((x) => !MOCK_ONLY.includes(x)))
        expect(
          plans.find((p) => p.themeId === t.id)!.picks.find((x) => x.want.featuredId === id)?.pick
            ?.videoId,
        ).toBe(id);
    if (process.env.ENCORE_PRINT_SEED) console.log(describePlans(plans).join("\n"));
  });

  it("apply, then again: the second run changes nothing; a curator's list is left alone", async () => {
    const store = new FakeStore(REAL);
    await applyThemeLists(store, await planThemeLists(store));
    const after = structuredClone([...store.lists.values()]);
    expect(after.map((l) => [l.title, l.themeId, l.published])).toEqual([
      ["Stage", "classic", true],
      ["Christmas", "christmas", true],
      ["New Year", "new-year", true],
    ]);
    for (const l of after) expect(l.description).toBe(seedDescription(l, l.title));
    // A line for guests first, then the marker the seed knows its lists by.
    expect(after[1].description).toMatch(/^Songs for the Christmas theme\. \(seed [0-9a-f]{16}\)$/);
    const writes = store.writes;
    const again = await planThemeLists(store);
    expect(again.map((p) => p.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    await applyThemeLists(store, again);
    expect(store.writes).toBe(writes);
    // A curator edits the Christmas list but keeps the seed's description word for
    // word (adds a song): the hash no longer matches, so it's theirs now.
    const xmas = [...store.lists.values()].find((l) => l.themeId === "christmas")!;
    xmas.videoIds = [...xmas.videoIds, "lastXmas002"];
    const third = await planThemeLists(store);
    expect(third.find((p) => p.themeId === "christmas")!.action).toBe("curated");
    await applyThemeLists(store, third);
    expect(store.lists.get(xmas.id)!.videoIds.at(-1)).toBe("lastXmas002");
    // Renaming or unpublishing counts as an edit too.
    const ny = [...store.lists.values()].find((l) => l.themeId === "new-year")!;
    ny.published = false;
    expect((await planThemeLists(store)).find((p) => p.themeId === "new-year")!.action).toBe(
      "curated",
    );
  });

  it("a list in the seed's older wording is still the seed's: the next run rewrites the line", async () => {
    const store = new FakeStore(REAL);
    await applyThemeLists(store, await planThemeLists(store));
    const xmas = [...store.lists.values()].find((l) => l.themeId === "christmas")!;
    const songs = [...xmas.videoIds];
    // As the real database holds them (written before the guests' line existed).
    xmas.description = `${LEGACY_SEED_NOTE} (seed ${seedHash(xmas)})`;
    const plans = await planThemeLists(store);
    expect(plans.find((p) => p.themeId === "christmas")!.action).toBe("update");
    await applyThemeLists(store, plans);
    expect(store.lists.get(xmas.id)!.description).toBe(seedDescription(xmas, "Christmas"));
    expect(store.lists.get(xmas.id)!.videoIds).toEqual(songs);
    expect((await planThemeLists(store)).map((p) => p.action)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    // The older wording with a rewritten line or a stale hash is a curator's.
    store.lists.get(xmas.id)!.description = `${LEGACY_SEED_NOTE} (seed 0000000000000000)`;
    expect((await planThemeLists(store)).find((p) => p.themeId === "christmas")!.action).toBe(
      "curated",
    );
  });

  it("ownership is the theme tag and the hash, not the theme's name: a renamed theme keeps its seeded list", async () => {
    const store = new FakeStore(REAL);
    await applyThemeLists(store, await planThemeLists(store));
    const xmas = [...store.lists.values()].find((l) => l.themeId === "christmas")!;
    // Seeded while the theme was called something else.
    xmas.description = seedDescription(xmas, "Xmas Party");
    const plans = await planThemeLists(store);
    expect(plans.find((p) => p.themeId === "christmas")!.action).toBe("update");
    await applyThemeLists(store, plans);
    expect(store.lists.get(xmas.id)!.description).toBe(seedDescription(xmas, "Christmas"));
    // A curator's own words with the seed's marker are still a curator's.
    store.lists.get(xmas.id)!.description = `Our carols. (seed ${seedHash(xmas)})`;
    expect((await planThemeLists(store)).find((p) => p.themeId === "christmas")!.action).toBe(
      "curated",
    );
  });

  it("a curator's edit between the plan and the write wins", async () => {
    const store = new FakeStore(REAL);
    await applyThemeLists(store, await planThemeLists(store));
    const stage = [...store.lists.values()].find((l) => l.themeId === "classic")!;
    stage.videoIds = stage.videoIds.slice(1); // so a re-plan wants to update it...
    stage.description = seedDescription(stage, "Stage"); // ...as the seed's own list
    const plans = await planThemeLists(store);
    expect(plans.find((p) => p.themeId === "classic")!.action).toBe("update");
    stage.title = "Our stage"; // the curator renames it meanwhile
    await applyThemeLists(store, plans);
    expect(store.lists.get(stage.id)).toMatchObject({ title: "Our stage" });
    expect(store.lists.get(stage.id)!.videoIds).toEqual(stage.videoIds);
  });

  it("featuredMissing: per theme, the featured ids the catalogue can't play", async () => {
    const r = await featuredMissing(new FakeStore(REAL));
    expect(r.map((t) => [t.themeId, t.themeName, t.videoIds])).toEqual(
      THEMES.map((t) => [t.id, t.name, t.featured.filter((id) => MOCK_ONLY.includes(id))]),
    );
    expect(r.flatMap((t) => t.videoIds).sort()).toEqual([...MOCK_ONLY].sort());
  });

  it("a theme with a published list of playable songs is covered", async () => {
    const store = Object.assign(new FakeStore(REAL), {
      coveredThemes: async () => new Set(["christmas"]),
    });
    const r = await featuredMissing(store);
    expect(r.find((t) => t.themeId === "christmas")!.videoIds).toEqual([]);
    expect(r.find((t) => t.themeId === "new-year")!.videoIds.length).toBeGreaterThan(0);
  });
});
