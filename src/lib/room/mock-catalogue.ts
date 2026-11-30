import type { Language, Song } from "./types";

/**
 * Seeded catalogue for the mock client. Every id below was confirmed through
 * YouTube's keyless oEmbed endpoint on 2026-11-28; titles and channel names
 * are the oEmbed `title` and `author_name`. Durations were read from
 * the official IFrame player (getDuration) the same day, which also confirmed
 * that every one of them starts playing in an embed. The Indonesian songs
 * (2026-11-30) come from videos.list instead: real ids, embeddable, not yet
 * played in an embed here.
 */
interface Seed {
  videoId: string;
  rawTitle: string;
  channelTitle: string;
  artist: string;
  song: string;
  versionTags?: string[];
  language?: Language;
  durationSeconds?: number | null;
  starred?: boolean;
}

function toSong(seed: Seed, source: Song["source"]): Song {
  return {
    videoId: seed.videoId,
    song: seed.song,
    artist: seed.artist,
    versionTags: seed.versionTags ?? [],
    rawTitle: seed.rawTitle,
    channelId: null,
    channelTitle: seed.channelTitle,
    durationSeconds: seed.durationSeconds ?? null,
    language: seed.language ?? "en",
    thumbnailUrl: `https://i.ytimg.com/vi/${seed.videoId}/hqdefault.jpg`,
    source,
    starredChannel: seed.starred ?? true,
  };
}

const SEEDS: Seed[] = [
  // pop
  {
    videoId: "yvEcMrstp80",
    rawTitle: "Queen - Bohemian Rhapsody (Karaoke Version) with Lyrics On Screen",
    channelTitle: "Zoom Karaoke Official",
    artist: "Queen",
    song: "Bohemian Rhapsody",
    durationSeconds: 365,
  },
  {
    videoId: "Ge01y3IRrXE",
    rawTitle: "ABBA - Dancing Queen (Karaoke Version)",
    channelTitle: "Karaoke Tracks Planet",
    artist: "ABBA",
    song: "Dancing Queen",
    durationSeconds: 258,
  },
  {
    videoId: "tClP0J3fpWA",
    rawTitle: "Gloria Gaynor - I Will Survive (Karaoke With Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Gloria Gaynor",
    song: "I Will Survive",
    durationSeconds: 228,
  },
  {
    videoId: "CgVhqLL1duA",
    rawTitle: "Neil Diamond - Sweet Caroline (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Neil Diamond",
    song: "Sweet Caroline",
    durationSeconds: 270,
  },
  {
    videoId: "H9jyacXmVTQ",
    rawTitle: "Journey - Don't Stop Believin' (Karaoke With Lyrics)@StingrayKaraoke",
    channelTitle: "Stingray Karaoke",
    artist: "Journey",
    song: "Don't Stop Believin'",
    durationSeconds: 266,
  },
  {
    videoId: "hzScwAhJY7s",
    rawTitle: "Bon Jovi - Livin' On A Prayer (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Bon Jovi",
    song: "Livin' On A Prayer",
    durationSeconds: 258,
  },
  {
    videoId: "QMmc5ed_cgY",
    rawTitle: "Whitney Houston - I Wanna Dance With Somebody (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Whitney Houston",
    song: "I Wanna Dance With Somebody",
    durationSeconds: 305,
  },
  {
    videoId: "E083XEZ26Cc",
    rawTitle: "Shallow : Lady Gaga & Bradley Cooper | Karaoke with Lyrics",
    channelTitle: "Stingray Karaoke",
    artist: "Lady Gaga & Bradley Cooper",
    song: "Shallow",
    durationSeconds: 216,
  },
  {
    videoId: "JZtIOGYr2_o",
    rawTitle: "Toto - Africa (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Toto",
    song: "Africa",
    durationSeconds: 318,
  },
  {
    videoId: "i5SWOQlFtUI",
    rawTitle: "The Killers - Mr. Brightside (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "The Killers",
    song: "Mr. Brightside",
    durationSeconds: 249,
  },
  {
    videoId: "NNj_cu3WpyY",
    rawTitle: "Spice Girls - Wannabe (Karaoke Version)",
    channelTitle: "Karaoke Tracks Planet",
    artist: "Spice Girls",
    song: "Wannabe",
    durationSeconds: 214,
  },
  {
    videoId: "U_rOO-hnZB8",
    rawTitle: "Someone Like You (Karaoke Lower Key) - Adele",
    channelTitle: "Tracks Planet Karaoke",
    artist: "Adele",
    song: "Someone Like You",
    versionTags: ["Lower Key"],
    durationSeconds: 322,
  },
  // christmas
  {
    videoId: "JRNs1yGfbsU",
    rawTitle: "Wham! - Last Christmas (Official Karaoke Video)",
    channelTitle: "WhamVEVO",
    artist: "Wham!",
    song: "Last Christmas",
    durationSeconds: 278,
  },
  {
    videoId: "0K-uCygyHpo",
    rawTitle: "Mariah Carey - All I Want for Christmas Is You (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Mariah Carey",
    song: "All I Want for Christmas Is You",
    durationSeconds: 230,
  },
  {
    videoId: "AoCHZlnmCs8",
    rawTitle: "Dolly Parton - Silent Night (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Dolly Parton",
    song: "Silent Night",
    durationSeconds: 196,
  },
  {
    videoId: "Tm7XMQlzCqM",
    rawTitle:
      'O Holy Night in the Style of "Celine Dion" karaoke video with lyrics (no lead vocal)',
    channelTitle: "Stingray Karaoke",
    artist: "Celine Dion",
    song: "O Holy Night",
    durationSeconds: 322,
  },
  {
    videoId: "S3p5f-0YA2U",
    rawTitle:
      "Hark! The Herald Angels Sing (Choir version) in the style of Traditional | Karaoke with Lyrics",
    channelTitle: "Stingray Karaoke",
    artist: "Traditional",
    song: "Hark! The Herald Angels Sing",
    versionTags: ["Choir Version"],
    durationSeconds: 161,
  },
  {
    videoId: "j02asimThkE",
    rawTitle: "Joy To The World in the style of Traditional karaoke video with lyrics",
    channelTitle: "Stingray Karaoke",
    artist: "Traditional",
    song: "Joy To The World",
    durationSeconds: 120,
  },
  {
    videoId: "DDXgYDn3XPo",
    rawTitle: "Traditional - Jingle Bells (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Traditional",
    song: "Jingle Bells",
    durationSeconds: 107,
  },
  {
    videoId: "C6VkxaOc1iw",
    rawTitle: "José Feliciano - Feliz Navidad (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "José Feliciano",
    song: "Feliz Navidad",
    durationSeconds: 191,
  },
  {
    videoId: "1IvFsW3O4gI",
    rawTitle: "Rockin' Around The Christmas Tree - Brenda Lee (Karaoke Version)",
    channelTitle: "Easy Karaoke",
    artist: "Brenda Lee",
    song: "Rockin' Around The Christmas Tree",
    durationSeconds: 139,
  },
  {
    videoId: "KPef-TD9Iuk",
    rawTitle: "Ariana Grande - Santa Tell Me [Karaoke / Instrumental]",
    channelTitle: "HDPopKaraoke",
    artist: "Ariana Grande",
    song: "Santa Tell Me",
    versionTags: ["Instrumental"],
    durationSeconds: 208,
  },
  {
    videoId: "ssYXSm6b_n4",
    rawTitle: "Michael Buble - It's Beginning to Look a Lot Like Christmas (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Michael Bublé",
    song: "It's Beginning to Look a Lot Like Christmas",
    durationSeconds: 206,
  },
  // newyear
  {
    videoId: "EOiVmwOOXwE",
    rawTitle: "Auld Lang Syne in the style of Traditional karaoke video version with lyrics",
    channelTitle: "Stingray Karaoke",
    artist: "Traditional",
    song: "Auld Lang Syne",
    durationSeconds: 131,
  },
  {
    videoId: "on2ertN_ADE",
    rawTitle: "Kool And The Gang - Celebration (Karaoke Version)",
    channelTitle: "Karaoke Tracks Planet",
    artist: "Kool & The Gang",
    song: "Celebration",
    durationSeconds: 183,
  },
  {
    videoId: "GzoTgLGX7IM",
    rawTitle: "The Black Eyed Peas - I Gotta Feeling (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "The Black Eyed Peas",
    song: "I Gotta Feeling",
    durationSeconds: 255,
  },
  {
    videoId: "k8XiuhSImZs",
    rawTitle: "Pharrell Williams - Happy (Karaoke with Lyrics)",
    channelTitle: "Stingray Karaoke",
    artist: "Pharrell Williams",
    song: "Happy",
    durationSeconds: 246,
  },
  {
    videoId: "qWst8V-P9qw",
    rawTitle: "Mark Ronson ft. Bruno Mars - Uptown Funk (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Mark Ronson ft. Bruno Mars",
    song: "Uptown Funk",
    durationSeconds: 284,
  },
  {
    videoId: "58IIxMygvn0",
    rawTitle: "Walk The Moon - Shut Up And Dance (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Walk The Moon",
    song: "Shut Up And Dance",
    durationSeconds: 218,
  },
  {
    videoId: "KRP0wt0-pyY",
    rawTitle: "Toploader - Dancing In The Moonlight (Karaoke Version)",
    channelTitle: "PARTY TYME KARAOKE CHANNEL",
    artist: "Toploader",
    song: "Dancing In The Moonlight",
    durationSeconds: 237,
  },
  // thai
  {
    videoId: "tJzbIjIVOtY",
    rawTitle: "คาราโอเกะ ฝากไว้ - เบิร์ด ธงไชย [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "เบิร์ด ธงไชย",
    song: "ฝากไว้",
    language: "th",
    durationSeconds: 209,
  },
  {
    videoId: "vgnAO0k74JI",
    rawTitle: "คาราโอเกะ ปีของเรา (Pee-Kong-Rao) - เบิร์ด ธงไชย [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "เบิร์ด ธงไชย",
    song: "ปีของเรา",
    language: "th",
    durationSeconds: 244,
  },
  {
    videoId: "9UY4pukYmF0",
    rawTitle: "คาราโอเกะ ทางกลับบ้าน - bodyslam [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "Bodyslam",
    song: "ทางกลับบ้าน",
    language: "th",
    durationSeconds: 287,
  },
  {
    videoId: "J_9B4mfqe2s",
    rawTitle: "คาราโอเกะ แสงสุดท้าย (Sang-Soot-Tai) - bodyslam [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "Bodyslam",
    song: "แสงสุดท้าย",
    language: "th",
    durationSeconds: 312,
  },
  {
    videoId: "VMk8AdhDTEA",
    rawTitle: "คาราโอเกะ เจ้าชายของชีวิต  - ต่าย อรทัย [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "ต่าย อรทัย",
    song: "เจ้าชายของชีวิต",
    language: "th",
    durationSeconds: 287,
  },
  {
    videoId: "nbUmYSB7fXE",
    rawTitle: "คาราโอเกะ กินข้าวหรือยัง - ต่าย อรทัย [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "ต่าย อรทัย",
    song: "กินข้าวหรือยัง",
    language: "th",
    durationSeconds: 265,
  },
  {
    videoId: "ZNUMgHfUxrU",
    rawTitle: "คาราโอเกะ ซังได้ซังแล้ว - ต่าย อรทัย [ Original Karaoke ]",
    channelTitle: "GMM Karaoke",
    artist: "ต่าย อรทัย",
    song: "ซังได้ซังแล้ว",
    language: "th",
    durationSeconds: 297,
  },
  // indonesian: ids, titles, channels and lengths from videos.list on 2026-11-30 (all embeddable)
  {
    videoId: "EHzBzVp7F4Q",
    rawTitle: "Dewa 19 – Lagu Cinta (Karaoke Version)",
    channelTitle: "Capleo Music",
    artist: "Dewa 19",
    song: "Lagu Cinta",
    language: "id",
    durationSeconds: 289,
  },
  {
    videoId: "IhGbxkckN7w",
    rawTitle: "Peterpan - Di Balik Awan (Karaoke)",
    channelTitle: "Tangga Music Studio",
    artist: "Peterpan",
    song: "Di Balik Awan",
    language: "id",
    durationSeconds: 235,
  },
  {
    videoId: "XYfjyWs6g_4",
    rawTitle: "Once - Dealova (Karaoke)",
    channelTitle: "Tangga Music Studio",
    artist: "Once",
    song: "Dealova",
    language: "id",
    durationSeconds: 270,
  },
  {
    videoId: "oi3U8Bjcqm8",
    rawTitle: "Melodi Cinta - Karaoke Nada Wanita ( RHOMA IRAMA )",
    channelTitle: "Musik Keyboard Karaoke",
    artist: "Rhoma Irama",
    song: "Melodi Cinta",
    versionTags: ["Female Key"],
    language: "id",
    durationSeconds: 427,
  },
];

/** Returned by the mock "Search YouTube" fallback, marked source "search". */
const YOUTUBE_SEEDS: Seed[] = [
  {
    videoId: "5qNdg2T0d-U",
    rawTitle: "🎤 Karaoke Backing track - Lady Gaga & Bradley Cooper - Shallow (Duetto con testo)",
    channelTitle: "Karaoke Italiano 🎤",
    artist: "Lady Gaga & Bradley Cooper",
    song: "Shallow",
    versionTags: ["Duet"],
    durationSeconds: 218,
  },
  {
    videoId: "ff_XDOPQYOQ",
    rawTitle: "Last Christmas - Wham (Karaoke Version)",
    channelTitle: "Easy Karaoke",
    artist: "Wham!",
    song: "Last Christmas",
    durationSeconds: 253,
  },
  {
    videoId: "Od3XyJ-VDjI",
    rawTitle: "Joy To The World - Traditional - Christmas (Karaoke Version)",
    channelTitle: "Easy Karaoke",
    artist: "Traditional",
    song: "Joy To The World",
    durationSeconds: 181,
  },
];

/**
 * The household's own MP3+CDG files (source "library"), played by the built-in
 * CDG player. Made up for the mock. Titles share no word with any other mock
 * song, so existing searches find exactly what they did before.
 *
 * Two lengths each, on purpose. `seconds` is the catalogue's length, a song's
 * real length, inside search's 60-900 s (src/lib/room/search.ts), so the mock's
 * search lists them as the real one does. `mediaSeconds` is how long the
 * synthetic media the mock's getMedia serves runs (src/lib/library/fixtures.ts):
 * short, so tests play a file to its end fast. The TV takes a song's length from
 * its media (the audio ends), never from the catalogue, so this is honest:
 * "Countdown Polka" lists at 3:06 and plays out in 6 seconds.
 */
const LIBRARY_SEEDS = [
  {
    id: "file:encoremocksonga2",
    artist: "The Fixture Trio",
    song: "Countdown Polka",
    seconds: 186,
    mediaSeconds: 6,
  },
  {
    id: "file:encoremocksongb3",
    artist: "The Fixture Trio",
    song: "Test Card Shuffle",
    seconds: 195,
    mediaSeconds: 15,
  },
  {
    id: "file:encoremocksongc4",
    artist: "Basement Tape Club",
    song: "Lantern Parade",
    seconds: 215,
    mediaSeconds: 95,
  },
];

/** How long the mock's media for a library song runs, in seconds (see above). */
export const MOCK_MEDIA_SECONDS: Record<string, number> = Object.fromEntries(
  LIBRARY_SEEDS.map((s) => [s.id, s.mediaSeconds]),
);

export const MOCK_LIBRARY_SONGS: Song[] = LIBRARY_SEEDS.map(({ id, artist, song, seconds }) => ({
  videoId: id,
  song,
  artist,
  versionTags: [],
  rawTitle: `${artist} - ${song}`,
  channelId: null,
  channelTitle: "My karaoke files",
  durationSeconds: seconds,
  language: "en",
  thumbnailUrl: null,
  source: "library",
  starredChannel: true,
}));

/** Seeded catalogue: the YouTube songs, then the library songs (last, so index-based tests are unaffected). */
export const MOCK_CATALOGUE: Song[] = [
  ...SEEDS.map((s) => toSong(s, "sync")),
  ...MOCK_LIBRARY_SONGS,
];
export const MOCK_YOUTUBE_RESULTS: Song[] = YOUTUBE_SEEDS.map((s) =>
  toSong({ ...s, starred: false }, "search"),
);
