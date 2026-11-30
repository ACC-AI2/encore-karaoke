/**
 * Karaoke video title -> { artist, song, versionTags, language }. Pure, no I/O.
 *
 * Formats come from real uploads (Nov 2026) of the channels in CHANNEL_PROFILES plus
 * generic Thai and English karaoke uploaders; see parse-title.test.ts.
 *
 * Rules (docs/ARCHITECTURE.md decision 6b):
 * - "Karaoke", "Instrumental", "with Lyrics", channel branding, hashtags and emoji are
 *   noise and never reach `song` or `artist`.
 * - Meaningful version tags (Lower Key, Duet, Piano, ...) are pulled out into
 *   `versionTags` using a fixed vocabulary (TAG_ORDER).
 * - Unknown parentheticals stay in the song name: "I'm Not Okay (I Promise)".
 * - When the artist/song order isn't known for the channel and can't be inferred,
 *   `artist` is null and `song` is the whole cleaned title. A wrong split must never
 *   hide the song name; the raw title is always stored and searched as well.
 */
import type { Language } from "../room/types";

export interface TitleContext {
  channelId?: string | null;
  channelTitle?: string | null;
  /** videos.list `snippet.defaultAudioLanguage`, e.g. "th", "en-US". Often wrong on Thai channels. */
  audioLanguage?: string | null;
  /** `channels.language`: the channel's default language, set by us. */
  channelLanguage?: Language | null;
  /**
   * Which side of "A - B" is the artist, when the caller knows (library file names,
   * src/lib/library/parse-file-name.ts). Unset for YouTube titles, which then parse
   * exactly as before (per-channel profiles, or no guess).
   */
  order?: "artist-first" | "song-first";
}

export interface ParsedTitle {
  artist: string | null;
  song: string;
  versionTags: string[];
  language: Language;
}

export const TAG_ORDER = [
  "Lower Key",
  "Higher Key",
  "Male Key",
  "Female Key",
  "Duet",
  "Acoustic",
  "Piano",
  "Live",
  "Harmony",
  "Guide Vocal",
  "No Backing Vocals",
  "No Guide Melody",
  "Short Version",
  "Compilation",
] as const;
export type VersionTag = (typeof TAG_ORDER)[number];

/** How a channel orders its titles. */
type Order =
  | "artist-first" // "Artist - Song", split at the first dash
  | "song-first" // "Song - Artist", split at the first dash
  | "song-first-last"; // "Song - Artist", split at the last dash (song names may contain dashes)

interface Profile {
  key: string;
  order: Order;
  /** GMM: the first Latin-only parenthetical is a romanisation and delimits song | artist. */
  romanisationDelimiter?: boolean;
  /** Sonar: "เพลง คาราโอเกะ 🎤 ศิลปิน" -- the karaoke word itself sits between song and artist. */
  karaokeWordDelimiter?: boolean;
  /** " : " separates song and artist (Sonar, some Stingray uploads). */
  colonSeparator?: boolean;
  /**
   * The artist is the (last) bracketed group that isn't karaoke wording or tags:
   * "Asmara - Karaoke Nada Pria ( EVIE TAMALA )", "MIMPI MANIS - Karaoke Nada Wanita [ DEWI PERSIK ]".
   * The song is then the first segment; anything after it (a lyric hook) is dropped.
   */
  bracketArtist?: boolean;
  /**
   * The karaoke word splits the title (XG, Musik Keyboard): what comes before it is the
   * song, or "A - B" in the given order; when it is the song alone, the artist is the
   * first thing after the word that isn't a key, arrangement or version note, either
   * "- Artist" or "(Artist)". Titles without the word, or with nothing before it, parse
   * as usual. "cues": "A - B" before the word is split only when one side is a known singer
   * or a collaboration (artistSide); otherwise it stays whole as the song.
   */
  pivot?: "artist-first" | "song-first" | "cues";
  /** Capleo: a quoted note of tags only, `Arti Cinta, "Lower Key"`, is format, not song. */
  quotedTags?: boolean;
  /**
   * ALENCI: a leading segment that is a category ("Lagu Daerah Jambi", "NADA WANITA",
   * "Lagu Dangdut") is dropped; of the two left, an ALL-CAPS one beside a mixed-case one is
   * the song; otherwise a title that starts with "KARAOKE" is song-first, any other
   * artist-first; three or more: no split.
   */
  labelFirst?: boolean;
  /**
   * Indonesian pop channels that are artist-first but now and then put the song first:
   * a known singer (ID_ARTISTS) or "ft" on the song side swaps them (artistSide).
   */
  sideCues?: boolean;
  /** Spelling fixes applied first, e.g. ALENCI's "karouke". */
  rewrites?: [RegExp, string][];
}

interface ChannelProfile extends Profile {
  ids: string[];
  title: RegExp;
}

/** Channels whose title format was checked against their real uploads. */
export const CHANNEL_PROFILES: ChannelProfile[] = [
  {
    key: "singking",
    ids: ["UCwTRjvjVge51X-ILJ4i22ew"],
    title: /^sing king$/i,
    order: "artist-first",
  },
  {
    key: "karafun",
    ids: ["UCbqcG1rdt9LMwOJN4PyGTKg"],
    title: /^karafun\b/i,
    order: "song-first-last",
  },
  {
    key: "zoom",
    ids: ["UCrk8mp-ugqtAbjif6JARjlw"],
    title: /^zoom karaoke\b/i,
    order: "artist-first",
  },
  {
    key: "stingray",
    ids: ["UCYi9TC1HC_U2kaRAK6I4FSQ"],
    title: /^stingray karaoke$/i,
    order: "artist-first",
  },
  {
    key: "gmm",
    ids: ["UCHmKRqvKPYVx23RJ8uF6AtA"],
    title: /^gmm karaoke$/i,
    order: "song-first",
    romanisationDelimiter: true,
  },
  {
    key: "sonar",
    ids: ["UCAIl_wGwpNAe0YIgZvf66jg"],
    title: /^sonar karaoke/i,
    order: "song-first",
    karaokeWordDelimiter: true,
    colonSeparator: true,
  },
  {
    // "Paula Abdul - Straight Up (Karaoke EZ Sing)"; all 17,393 uploads checked 28 Nov 2026.
    key: "karaokeonvevo",
    ids: ["UCQHthJbbEt6osR39NsST13g"],
    title: /^karaokeonvevo$/i,
    order: "artist-first",
  },
  // Indonesian channels, each checked against its 50 latest uploads on 30 Nov 2026.
  // "Raim Laode – IQRO (Karaoke Version)"
  {
    key: "capleo",
    ids: ["UCsQEBUYZjxSFNqC7bc-VqBg"],
    title: /^capleo music$/i,
    order: "artist-first",
    sideCues: true,
    quotedTags: true,
  },
  // "Peterpan - Di Balik Awan (Karaoke)"
  {
    key: "tangga",
    ids: ["UCnZRbeKxkL6A8RLT_1wB4Eg"],
    title: /^tangga music studio$/i,
    order: "artist-first",
    sideCues: true,
  },
  // "Noah - Menunggumu | KARAOKE VERSION", "NPD - Sempurnanya Aku | KARAOKE VERSION nada wanita"
  {
    key: "duniabernyanyi",
    ids: ["UCQ6Pl5cI_eRNQEICp3aeYqw"],
    title: /^dunia bernyanyi$/i,
    order: "artist-first",
    sideCues: true,
  },
  // "Krisdayanti - Pilihlah aku | Low key Karaoke"
  {
    key: "kastil",
    ids: ["UCJqzHqZD2nqPF6eGFePO2KA"],
    title: /^kastil music$/i,
    order: "artist-first",
    sideCues: true,
  },
  // "Asmara - Karaoke Nada Pria ( EVIE TAMALA )", "Patah Arang Karaoke Keyboard Nada Pria | LEO WALDY"
  {
    key: "musikkeyboard",
    ids: ["UCwfT0ehINRqIeRUjTzi_fFA"],
    title: /^musik keyboard karaoke$/i,
    order: "song-first",
    bracketArtist: true,
    // "Jejaka - Rita Sugiarto Karaoke Tanpa Vokal", "Sayang (Wawes) Karaoke Tanpa Vokal"
    pivot: "song-first",
  },
  // "DAHLIA - Karaoke Koplo Nada Wanita ( DENNY CAKNAN )", sometimes a lyric hook after it
  {
    key: "xg",
    ids: ["UCnhGGwKnazXyAJkyfQ-4KGQ"],
    title: /^xg karaoke\b/i,
    order: "song-first",
    bracketArtist: true,
    rewrites: [[/\bkaroake\b/gi, "karaoke"]],
    // "SEBERKAS SINAR KARAOKE KOPLO NADA CEWEK - NIKE ARDILLA"; before the word both
    // "Mirnawati - Sebotol Minuman" and "Buat Apa Susah - Koes Plus" occur.
    pivot: "cues",
  },
  // Regional songs and dangdut: "KARAOKE NADA WANITA - UMANG DI KALBU - Serunting Jaya"
  {
    key: "alenci",
    ids: ["UC6V2t6ndmhK2LjlZOWZfeaQ"],
    title: /^alenci chanel$/i,
    order: "song-first",
    // "Lagu Daerah Jambi - Ike Nurjanah - KETALANG PETANG - Karaoke",
    // "KARAOKE NADA WANITA - NASIBKU - Rhoma irama"
    labelFirst: true,
    rewrites: [
      [/karouke|kareaoke/gi, "karaoke"],
      [/\bnad\s+(?=pria|wanita)/gi, "nada "],
      // "Jambi -TITUMPAH SAYANG", "BUGIS- FITRI", "sampayo-KAROUKE": a dash to split at.
      [/\s-(?=\S)/g, " - "],
      [/(?<=\S)-\s/g, " - "],
      [/-(?=karaoke\b)/gi, " - "],
    ],
  },
  // "TAMU MALAM MINGGU - Karaoke Nada Wanita [ ENDANG TRISWATI ]"
  {
    key: "playerkaraoke",
    ids: ["UCYtkWIV3ds8qFj8k_Ov0yXA"],
    title: /^player karaoke$/i,
    order: "song-first",
    bracketArtist: true,
  },
  { key: "sing2piano", ids: [], title: /^sing2piano\b/i, order: "artist-first" },
  { key: "karaokeysph", ids: [], title: /^karaokeysph\b/i, order: "song-first" },
  { key: "acoustioke", ids: [], title: /^acoustioke$/i, order: "song-first" },
];

/** Formats recognisable from the title alone, whoever uploaded it. */
const SIGNATURES: { test: RegExp; profile: Profile }[] = [
  {
    test: /\|[^|]*karaok[eé][^|]*\|\s*karafun\s*$/i,
    profile: { key: "karafun", order: "song-first-last" },
  },
  {
    test: /^\s*คาราโอเกะ\s.*\[\s*(?:original karaoke|official 4k karaoke|มีเสียงร้อง)\s*\]\s*$/i,
    profile: { key: "gmm", order: "song-first", romanisationDelimiter: true },
  },
  { test: /karaoke version from zoom karaoke/i, profile: { key: "zoom", order: "artist-first" } },
  // Stingray's older uploads put the song first: "Your Man - Josh Turner (Karaoke video with lyrics- No Lead Vocal)"
  { test: /karaoke video with lyrics/i, profile: { key: "stingray-legacy", order: "song-first" } },
];

// ---------------------------------------------------------------------------
// Vocabulary

const THAI = /[\u0E00-\u0E7F]/;
const OTHER_SCRIPT =
  /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
const KARAOKE_WORD = /\bkaraoke\b|คาราโอเกะ|คาราโอเกะ|\bkaraoké\b/i;
/** "#karaoke", "#ลูกทุ่ง" but not "#2" in "เมดเลย์ พุ่มพวง #2". */
const HASHTAG = /(?<=^|[\s\])】」])#(?=[^\s#]*\p{L})[^\s#]+/gu;
const KARAOKE_ANYWHERE = /\bkaraoke\b|คาราโอเกะ/gi;

const NUM = String.raw`(?:one|two|three|four|five|six|\d+)`;
/** Indonesian regions that label regional songs ("Lagu Daerah Jambi"). */
const ID_REGION = String.raw`(?:aceh|ambon|bali|banjar|batak|bengkulu|betawi|bugis|buton|dayak|jambi|jawa(?:\s+(?:barat|tengah|timur))?|kalimantan|kerinci|lampung|madura|makassar|maluku|manado|melayu|minang(?:kabau)?|nias|ntt|palembang|papua|riau|sasak|sulawesi|sumatera(?:\s+(?:barat|selatan|utara))?|sunda|toraja)`;
const THAI_KEY_NOTE = String.raw`(?:\s*[A-G](?:#|b)?m?(?![A-Za-z]))?`;

interface Phrase {
  re: RegExp;
  tag?: VersionTag;
  /** Ambiguous as a bare word at a segment's end ("Piano Man"); peeled only next to karaoke noise. */
  ambiguous?: boolean;
  /** Only noise inside brackets: "(Official Video)", "(4K Remaster)"; never peeled off a song name. */
  groupOnly?: boolean;
}

// Order matters: longer and negative phrases first ("ไม่มีเสียงร้อง" before "มีเสียงร้อง",
// "no guide melody" before "guide melody", "female key" before "male key").
const PHRASES: Phrase[] = [
  { re: /karaoke version from zoom karaoke/i },
  { re: /\bcompilation\b|\blongplay(?:\s+karaoke)?\b/i, tag: "Compilation" },
  { re: /\b(?:no|without)\s+guide\s+melody\b/i, tag: "No Guide Melody" },
  { re: /\b(?:no|without)\s+(?:backing\s+vocals?|bvs?)\b/i, tag: "No Backing Vocals" },
  { re: /\b(?:no|without)\s+lead\s+vocals?\b/i },
  { re: /\b(?:no|without)\s+vocals?\b/i },
  { re: /ไม่มีเสียงร้อง/ },
  // Indonesian "without vocals" ("Tanpa Vocal Cowok": the man's part left out of a duet).
  { re: /\btanpa\s+vo[ck]al(?:\s+(?:cowok|cewek|pria|wanita))?\b/i },
  { re: /\bno\s+vokal\b/i },
  { re: /\bada\s+vo[ck]al\b/i, tag: "Guide Vocal" }, // "with vocals"
  { re: /มีเสียงร้อง(?:นำ)?/, tag: "Guide Vocal" },
  {
    re: /\bwith\s+(?:guide\s+)?vocals?\b|\bguide\s+vocals?\b|\bvocal\s+guide\b/i,
    tag: "Guide Vocal",
  },
  { re: /\bwith\s+harmon(?:y|ies)\b|\bharmony\s+version\b/i, tag: "Harmony" },
  { re: /\blower\s+key\b|\blow\s+key\b|\bkey\s+down\b|\blower\s*-\s?\d+\b/i, tag: "Lower Key" },
  {
    re: new RegExp(
      String.raw`(?<![\w+])-\s?\d+\s*semitones?\b|\b${NUM}\s+semitones?\s+down\b`,
      "i",
    ),
    tag: "Lower Key",
  },
  { re: /ลดคีย์|คีย์ต่ำ/, tag: "Lower Key" },
  { re: /\bnada\s+rendah\b/i, tag: "Lower Key" },
  {
    re: /\bhigher\s+key\b|\bhigh\s+key\b|\bkey\s+up\b|\bhigher\s*\+\s?\d+(?!\w)/i,
    tag: "Higher Key",
  },
  {
    re: new RegExp(String.raw`\+\s?\d+\s*semitones?\b|\b${NUM}\s+semitones?\s+up\b`, "i"),
    tag: "Higher Key",
  },
  { re: /เพิ่มคีย์|ขึ้นคีย์|คีย์สูง/, tag: "Higher Key" },
  { re: /\bnada\s+tinggi\b/i, tag: "Higher Key" },
  { re: /\bfemale\s+(?:key|version)\b/i, tag: "Female Key" },
  // Indonesian "woman's key": "Nada Wanita", "NADA WANITA CEWEK", "Nada Cewek".
  {
    re: /\bnada\s+(?:wanita|cewek|cewe|perempuan)(?:\s*\/?\s*(?:wanita|cewek|cewe|perempuan))*\b/i,
    tag: "Female Key",
  },
  {
    re: new RegExp(String.raw`คีย?์?\s*(?:ร้อง)?\s*(?:ผู้)?หญิง(?:ร้อง)?${THAI_KEY_NOTE}`),
    tag: "Female Key",
  },
  { re: /\bmale\s+(?:key|version)\b/i, tag: "Male Key" },
  // "Nada Pria", "NADA PRIA COWOK", "NADA COWOK PRIA".
  { re: /\bnada\s+(?:pria|cowok|cowo)(?:\s*\/?\s*(?:pria|cowok|cowo))*\b/i, tag: "Male Key" },
  {
    re: new RegExp(String.raw`คีย?์?\s*(?:ร้อง)?\s*(?:ผู้)?ชาย(?:ร้อง)?${THAI_KEY_NOTE}`),
    tag: "Male Key",
  },
  { re: /\bduet\s+version\b|\bnada\s+duet\b/i, tag: "Duet" },
  { re: /\bduet\b/i, tag: "Duet", ambiguous: true },
  { re: /ร้องคู่/, tag: "Duet" },
  { re: /\bacoustic\b/i, tag: "Acoustic", ambiguous: true },
  { re: /อะคูสติก|เวอร์ชั่นโฟล์คซอง|โฟล์คซอง/, tag: "Acoustic" },
  { re: /\bpiano\b/i, tag: "Piano", ambiguous: true },
  { re: /เปียโน/, tag: "Piano" },
  { re: /แสดงสด|ดนตรีสด/, tag: "Live" },
  { re: /\blive\b/i, tag: "Live", ambiguous: true },
  {
    re: /\bend\s+cut\b|\bshort\s+version\b|\bshortened\b|\bmini\s+karaoke\b/i,
    tag: "Short Version",
  },
  // Noise
  // Non-karaoke uploads (search results, pasted links): "(Official Video) (4K Remaster)".
  { re: /\bofficial\s+(?:music\s+|lyrics?\s+)?(?:video|audio|mv|m\/v|visuali[sz]er)\b/i },
  { re: /\b(?:lyrics?|music)\s+video\b/i },
  {
    re: /\b(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+(?:version|\d{4}))?\b/i,
    groupOnly: true,
  },
  { re: /\b(?:4k|8k|uhd|1080p|720p)\b/i, groupOnly: true },
  { re: /\b(?:official|audio|video|mv|m\/v|visuali[sz]er|explicit)\b/i, groupOnly: true },
  { re: /\boriginal\s+key(?:\s+[A-G](?:#|b)?m?(?![A-Za-z]))?/i },
  { re: /\bwith\s+(?:original\s+|orginal\s+)?backing\s+vocals?\b/i }, // the default, not a version
  { re: /\bsongs?\s+with\s+lyrics\b/i },
  { re: /\bkaraoke\s+(?:video\s+)?with\s+lyrics\b/i },
  { re: /\bwith\s+lyrics(?:\s+on\s+screen)?\b/i },
  { re: /\b(?:original|official)(?:\s+4k)?\s+karaoke\b/i },
  { re: /\bkaraoke\s+(?:version|cover)(?:\s+by\s+\S+)?\b/i },
  // Indonesian uploaders name the arrangement after the word: "Karaoke Dangdut Koplo", "Karaoke Keyboard".
  {
    re: /\bkaraoke(?:\s+(?:dangdut|koplo|keyboard|organ\s+tunggal|pop(?:\s+indonesia)?|nostalgia|original))+\b/i,
  },
  // "fast/slow tempo", "(TEMPO SLOW ENAK BUAT NYANYI)": a note about the arrangement.
  {
    re: /\b(?:tempo\s+(?:cepat|slow|lambat|pelan)|slow\s+tempo)(?:\s+enak\s+buat\s+nyanyi)?\b/i,
  },
  // The keyboard it was played on: "(YAMAHA PSR - S 775)", "COVER YAMAHA PSR S S775", "Cover PSR S950 Manual Style".
  {
    re: /\b(?:cover\s+(?:by\s+)?)?(?:yamaha\s+)?psr(?:[\s-]*s(?=[\s-]*s?\d))?(?:[\s-]*s?\d{3,4})?(?:\s+manual\s+style)?(?!\w)/i,
  },
  { re: /["“]\s*(?:koplo|dangdut|remix)\s*["”]/i }, // Lagi Syantik "Koplo"
  { re: /\b(?:dangdut\s+)?koplo(?:\s+version)?\b/i }, // "Kereta Malam Koplo": the arrangement
  // A regional-song label, not the song: "Lagu Daerah Jambi", "KARAOKE LAGU BENGKULU",
  // "KARAOKE DAERAH BENGKULU", "KARAOKE KERINCI". A region word alone stays ("Gadis Manis Kalimantan").
  {
    re: new RegExp(String.raw`\b(?:lagu\s+(?:daerah\s+)?|daerah\s+|karaoke\s+)${ID_REGION}\b`, "i"),
  },
  { re: /\blagu\s+daerah\b/i },
  { re: /\bkaraoke\b/i },
  { re: /คาราโอเกะ(?:ดนตรี(?:เหมือนแผ่น|จริง|แน่น))?/ },
  { re: /\binstrumental(?:\s+visuali[sz]er)?\b/i },
  { re: /\bbacking\s+track\b/i }, // KaraokeOnVEVO's word for a plain karaoke track
  { re: /\b(?:ez\s+sing|bite-size)\b/i }, // KaraokeOnVEVO series names
  { re: /\b(?:lyrics?|lyric\s+video)\b/i },
  { re: /\b(?:dengan\s+)?lirik\b/i }, // Indonesian "lyrics"
  { re: /\b(?:hd|hq|high\s+quality)\s+audio\b/i },
  { re: /\b(?:4k|hd|hq)\b/i },
  { re: /\bminus\s+one\b/i, groupOnly: true }, // "( Minus One )"; also a band's name
  { re: /\bversi\s+(?:original|asli|dangdut(?:\s+koplo)?|koplo|dj)\b/i },
  { re: /\bon\s+[A-G](?:#|b)?\s+(?:minor|major|mayor)\b/i, groupOnly: true }, // "Lower Key on D minor"
  // The musical key, not a version: "KEY Dm", "Key A# m", "Kunci Dm".
  { re: /\b(?:key|kunci)\s+[A-G](?:#|b)?(?:\s?m)?(?![A-Za-z#])/i },
  { re: /\bcover(?:\s+version)?\b/i },
  { re: /คัฟเวอร์/ },
  { re: /\bkarafun\b/i },
  { re: /\bversion\b/i },
  { re: /ดนตรี(?:ใหม่|จริง|แน่น)?/ },
  { re: /เนื้อ(?:เพลง|ร้อง)/ },
  { re: new RegExp(String.raw`คีย์\s*[A-G](?:#|b)?m?(?![A-Za-z])`) }, // "คีย์Bb": the musical key, not a version
];

/**
 * Thai record labels that uploaders append to the artist: "ธัญญ่า RSIAM",
 * "ยิว เจน ได้หมดถ้าสดชื่น", "ลิลลี่ ได้หมดถ้าสดชื่น Feat.เก้า เกริกพล". Stripped only on Thai
 * titles, only before the end or a "feat"/"x"/"&", and only when an artist name remains.
 */
const THAI_LABEL = new RegExp(
  String.raw`\s+(?:ค่ายเพลง\s*)?(?:r-?siam|อาร์สยาม|ได้หมดถ้าสดชื่น|gmm\s*grammy|grammy\s*gold|แกรมมี่(?:\s*โกลด์)?|topline(?:\s*diamond)?|ท็อปไลน์|sure\s*audio|ชัวร์\s*ออดิโอ)(?=\s*$|\s+(?:feat|ft)\.?|\s*feat\.|\s+[x&]\s)`,
  "gi",
);

/** Whole segments that are an arrangement note on Indonesian channels only: "- Remix Koplo", "(Koplo)". */
const ID_GENRES = new Set([
  "remix",
  "remix koplo",
  "remix dangdut",
  "dangdut remix",
  "pop",
  "pop rock",
  "slow rock",
  "rock",
  "dj",
  "original",
  "dangdut original",
  "duet dangdut",
]);

function stripThaiLabels(artist: string): string {
  const out = artist.replace(THAI_LABEL, "").replace(/\s+/g, " ").trim();
  return out && !/^(?:feat|ft)\b/i.test(out) ? out : artist;
}

/** Whole segments that are a genre label, not an artist. */
const GENRES = new Set([
  "ลูกทุ่ง",
  "ลูกกรุง",
  "หมอลำ",
  "รำวง",
  "สามช่า",
  "สตริง",
  "เพื่อชีวิต",
  // Indonesian, compared in lower case: "| DANGDUT ORGAN TUNGGAL", "|| Pop Nostalgia ||".
  "dangdut",
  "koplo",
  "dangdut koplo",
  "dangdut organ tunggal",
  "organ tunggal",
  "pop indonesia",
  "pop nostalgia",
  "live keyboard",
]);

/** Generic words in channel names that don't identify the channel. */
const BRAND_STOPWORDS = new Set([
  "karaoke",
  "music",
  "official",
  "studio",
  "channel",
  "song",
  "songs",
  "piano",
  "thai",
  "cover",
  "acoustic",
  "online",
  "the",
  "and",
  "instrumentals",
  "คาราโอเกะ",
]);

// ---------------------------------------------------------------------------

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anchoredEnd(re: RegExp): RegExp {
  return new RegExp(
    String.raw`(?:^|\s|(?<=[\u0E00-\u0E7F]))(?:${re.source})\s*$`,
    re.flags.replace("g", ""),
  );
}
function anchoredStart(re: RegExp): RegExp {
  return new RegExp(
    String.raw`^\s*(?:${re.source})(?=$|\s|[\u0E00-\u0E7F])`,
    re.flags.replace("g", ""),
  );
}

const PEELABLE = PHRASES.filter((p) => !p.groupOnly);
const PHRASES_END = PEELABLE.map((p) => ({ ...p, re: anchoredEnd(p.re) }));
const PHRASES_START = PEELABLE.map((p) => ({ ...p, re: anchoredStart(p.re) }));

/** Remove every phrase anywhere in `text`; return what's left and the tags found. */
function scanAll(text: string): { rest: string; tags: VersionTag[] } {
  let rest = text;
  const tags: VersionTag[] = [];
  for (const p of PHRASES) {
    const g = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
    if (g.test(rest)) {
      if (p.tag) tags.push(p.tag);
      rest = rest.replace(g, " ");
    }
  }
  return { rest, tags };
}

const LEFTOVER =
  /^[\s\-–—:,;&+|/.!~_*()]*(?:(?:and|with|ver|the|of|by|from|on)[\s\-–—:,;&+|/.!~_*()]*)*$/i;

interface Brand {
  tokens: RegExp | null;
  full: string | null;
}

function brandOf(ctx: TitleContext | undefined): Brand {
  const title = ctx?.channelTitle?.trim();
  if (!title) return { tokens: null, full: null };
  const words = title
    .split(/[\s|:·•,()[\]]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !BRAND_STOPWORDS.has(w.toLowerCase()));
  return {
    tokens: words.length ? new RegExp(`(?:${words.map(escapeRe).join("|")})`, "i") : null,
    full: norm(title),
  };
}

function norm(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

function isBrand(text: string, brand: Brand): boolean {
  const t = norm(text);
  if (!t) return false;
  if (brand.full && (t === brand.full || (brand.full.includes(t) && t.length >= 3))) return true;
  if (brand.tokens) {
    const only = new RegExp(`^(?:by\\s+)?${brand.tokens.source}$`, "i");
    if (only.test(t)) return true;
  }
  return false;
}

interface PeelResult {
  text: string;
  tags: VersionTag[];
  noise: boolean;
}

/**
 * Peel noise and tag phrases off both ends of a segment, plus channel branding: "by Tonx"
 * anywhere, a bare channel word only in a segment after a pipe ("| popnice |"), since in a
 * dash segment the channel's name may be the artist ("Bryan Adams").
 */
function peel(segment: string, brand: Brand, afterPipe: boolean): PeelResult {
  type Item = { tag?: VersionTag; ambiguous?: boolean; noise: boolean; before: string };
  const run = (text: string, fromEnd: boolean): { text: string; items: Item[] } => {
    const items: Item[] = [];
    let cur = text;
    for (;;) {
      let hit = false;
      const by = afterPipe ? "(?:by\\s+)?" : "by\\s+";
      const brandRe = brand.tokens
        ? fromEnd
          ? new RegExp(`(?:^|\\s)${by}${brand.tokens.source}\\s*$`, "i")
          : afterPipe
            ? new RegExp(`^\\s*${brand.tokens.source}(?=$|\\s)`, "i")
            : null
        : null;
      if (brandRe && brandRe.test(cur)) {
        items.push({ noise: true, before: cur });
        cur = cur.replace(brandRe, "").trim();
        hit = true;
        continue;
      }
      for (const p of fromEnd ? PHRASES_END : PHRASES_START) {
        if (p.re.test(cur)) {
          items.push({ tag: p.tag, ambiguous: p.ambiguous, noise: !p.tag, before: cur });
          cur = cur.replace(p.re, "").trim();
          hit = true;
          break;
        }
      }
      if (!hit || !cur) break;
    }
    // A bare ambiguous word ("Piano", "Live") only counts as a tag next to karaoke noise.
    if (!items.some((i) => i.noise)) {
      const firstAmbiguous = items.findIndex((i) => i.ambiguous);
      if (firstAmbiguous >= 0) {
        cur = items[firstAmbiguous].before;
        items.length = firstAmbiguous;
      }
    }
    return { text: cur, items };
  };

  const end = run(segment.trim(), true);
  const start = run(end.text, false);
  const items = [...end.items, ...start.items];
  return {
    text: start.text.trim(),
    tags: items.flatMap((i) => (i.tag ? [i.tag] : [])),
    noise: items.some((i) => i.noise),
  };
}

function detectProfile(raw: string, ctx: TitleContext | undefined): Profile | null {
  if (ctx?.channelId) {
    const byId = CHANNEL_PROFILES.find((p) => p.ids.includes(ctx.channelId as string));
    if (byId) return refine(byId, raw);
  }
  if (ctx?.channelTitle) {
    const byTitle = CHANNEL_PROFILES.find((p) => p.title.test(ctx.channelTitle!.trim()));
    if (byTitle) return refine(byTitle, raw);
  }
  return SIGNATURES.find((s) => s.test.test(raw))?.profile ?? null;
}

function refine(p: Profile, raw: string): Profile {
  if (p.key === "stingray") {
    if (/karaoke video with lyrics/i.test(raw))
      return { key: "stingray-legacy", order: "song-first" };
    // "Hello : Adele | Karaoke with Lyrics"
    if (/^[^-|]+\s:\s[^|]+\|/.test(raw))
      return { key: "stingray-colon", order: "song-first", colonSeparator: true };
  }
  return p;
}

function cleanEdges(s: string): string {
  let out = s
    .replace(/\(\s*\)|\[\s*\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—|:•·,;~_*/]+|[\s\-–—|:•·,;~_*/]+$/g, "")
    .replace(/^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]+/, "") // a stray Thai vowel mark left by a typo: "ึคาราโอเกะ ..."
    .trim();
  const quoted = /^["“”'](.+)["“”']$/.exec(out);
  if (quoted && !/["“”]/.test(quoted[1])) out = quoted[1].trim();
  return out;
}

function detectLanguage(raw: string, content: string, ctx: TitleContext | undefined): Language {
  if (THAI.test(content)) return "th";
  // Thai channels label audio language badly (GMM: "en", "hi", "ja", "ko" on Thai songs).
  if (ctx?.channelLanguage === "th") return "th";
  const a = ctx?.audioLanguage?.toLowerCase().trim();
  if (a) {
    if (a.startsWith("th")) return "th";
    // Indonesian: "id", "id-ID", the retired ISO 639-1 "in", or ISO 639-2 "ind". Latin
    // script, so only the audio language or the channel's language can tell.
    if (/^(?:id|in|ind)(?:[-_]|$)/.test(a)) return "id";
    if (a.startsWith("en")) return "en";
    if (a !== "zxx" && a !== "und") return "other";
  }
  if (ctx?.channelLanguage) return ctx.channelLanguage;
  if (THAI.test(raw)) return "th";
  if (OTHER_SCRIPT.test(content)) return "other";
  return "en";
}

function sortTags(tags: VersionTag[]): VersionTag[] {
  const set = new Set(tags);
  return TAG_ORDER.filter((t) => set.has(t));
}

// ---------------------------------------------------------------------------
// Indonesian layouts (profiles with `pivot` or `labelFirst`)

/**
 * Singers and bands seen as the artist in unambiguous titles of the Indonesian channels
 * (the artist in brackets or after the karaoke word, and Capleo's and Tangga's
 * "Artist - Song"), at least twice, in the real catalogue on 30 Nov 2026. Used only to
 * tell which side of an ambiguous "A - B" is the artist (artistSide); compared by nameKey.
 */
const ID_ARTISTS = new Set(
  (
    "a ramlie|abiem ngesti|ada band|ade irma|adista|agnes monica|akbar handoko|andmesh|" +
    "andra and the backbone|andra the backbone|angga candra|anggun c sasmi|anie carera|anji|" +
    "ari lasso|ari wibowo|arif|armada|asep darso|aura kasih|batas senja|bernadya|" +
    "betharia sonatha|boomerang|brisia jodie|broery marantika|budi doremi|caffeine|cakra khan|" +
    "camelia malik|carlos|cassandra|chintya gabriella|chrisye|cokelat|cucu cahyati|cut rani|" +
    "d bagindas|d lloyd|d masiv|dadali|deabdil|deddy dores|dek aroel|denny caknan|dewa|" +
    "dewa 19|dewi persik|didi kempot|difarina indra|dike sabrina|dini kurnia|doel sumbang|" +
    "drive|ebiet g ade|el corona|element|ello|els warouw|elvie sukaesih|elvy sukaesih|" +
    "elwin atmajar|eny sagita|era syaqira|ernie djohan|evie tamala|exist|farel prayoga|" +
    "fauzy bima|firman|firman siagian|five minutes|flanella|fourtwnty|gamma 1|gamma one|" +
    "gamma1|geisha|gigi|gildcoustic|glenn fredly|god bless|goliath|gustrian geno|guyon waton|" +
    "h ona sutra|hamdan att|hanin dhiya|happy asmara|hati band|hijau daun|hijrul|idaman lain|" +
    "idgitaf|ifan seventeen|iis dahlia|ikke nurjanah|iklim|imam s arifin|indri fahriza|ipang|" +
    "ipank|itje trisnawati|iwan fals|iyeth bustami|j rocks|jamal mirdad|jamrud|jhoni iskandar|" +
    "jikustik|john legend|judika|kadal band|kahitna|kangen band|karnamereka|kemput sts|" +
    "kerispatih|koes plus|kotak|kristina|last child|lavenia|leo waldy|lesti|lobow|mahalini|" +
    "mansur s|mansyur s|marakarma|marcell|masdddho|masdhoo|matta band|meggy z|merry andani|" +
    "miqbal ga|mirnawati|muchsin alatas|nabila maharani|naff|naif|nais larasati|nassar|" +
    "ndarboy genk|nella kharisma|ngatmombilung|nidji|nike ardilla|niken salindry|nini carlina|" +
    "noah|noerhalimah|om adella|once|padi|pance f pondaag|papinka|pawestri|pendhoza|peterpan|" +
    "pilot|prima hp|putih|radinal|radja|raim laode|raisa|repvblik|rheka restu|rhoma irama|" +
    "rika banjang|rina aditama|rio febrian|rita sugiarto|rizky febian|rossa|sabyan|sadewok|" +
    "samsons|sandhy sondoro|sangga buana|serunting jaya|setia band|seventeen|shaggydog|" +
    "shamila cahya|sheila on 7|sheila on seven|siti badriah|sony josz|spoon|st 12|st12|" +
    "steven coconuttreez|stinky|sule|sultan|syahriyadi|t2|tagor pangaribuan|the changcuters|" +
    "the fly|the rock|the titans|titiek nur|titiek puspa|tommy j pisa|toton caribo|tri suaka|" +
    "triad|uci bing slamet|umi zahara|ungu|vadesta|vagetoz|via vallen|virgoun|virzha|" +
    "wahyu f giri|wali|wawa marisa|wulan putri|yaya nadila|yeni inka|yeni inka cak percil|" +
    "yogi saputra|yovie nuno|yulia citra|yunita ababil|zalmon|ziell ferdian|zivilia"
  ).split("|"),
);

const ID_ARTISTS_MULTI = [...ID_ARTISTS].filter((n) => n.includes(" "));

/** Region words that make up a category segment on their own: "Kerinci", "SUMSEL", "BIAK_PAPUA". */
const REGION_WORDS = new Set(
  (
    "aceh ambon bali banjar batak bengkulu betawi bugis buton dayak jambi jawa barat tengah timur " +
    "kalimantan kerinci lampung madura makassar makasar maluku manado melayu minang minangkabau nias " +
    "ntt palembang papua riau sasak sulawesi sumatera selatan utara sunda toraja sumsel tapsel karo " +
    "lembak biak pak pakpak rejang lebong lahat bangko ketapang minahasa muara enim deli batang hari"
  ).split(" "),
);
const isRegionOnly = (s: string) =>
  s.split(/[\s_]+/).every((w) => w !== "" && REGION_WORDS.has(w.toLowerCase()));
/** A leading category segment on ALENCI: "Lagu Dangdut", "LAGU DAERAH BANGKO", "DANGDUT", "POP MINANG". */
const ID_LABEL = /^(?:lagu|lahu|karaoke|dangdut|pop|gamad|nada|joget|cipt)\b|\bdaerah\b/i;
const isCaps = (s: string) => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
const hasLower = (s: string) => /\p{Ll}/u.test(s);
/** Splits at a dash with a space on either side ("J-Rocks" stays whole) and at pipes. */
const PIECE_SEP = /\s+[-–—]\s*|\s*[-–—]\s+|\s*\|\s*/;

/** Words that only describe the arrangement, key or recording on Indonesian channels. */
const ID_FORMAT_WORDS = new Set(
  (
    "dangdut koplo pop rock slow remix dj original ori nostalgia keyboard organ tunggal rampak " +
    "campursari jaipong tarling bajidor house funkot reggae akustik acoustic full bass viral hd hq audio pria " +
    "wanita cowok cewek nada duet tanpa vokal vocal minus style yamaha psr lirik"
  ).split(" "),
);
const formatWords = (s: string) =>
  s
    .toLowerCase()
    .split(/[\s/&+,]+/)
    .filter(Boolean);

function isIdGenre(s: string): boolean {
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  if (GENRES.has(t) || ID_GENRES.has(t)) return true;
  const words = formatWords(t);
  return words.length > 0 && words.every((w) => ID_FORMAT_WORDS.has(w));
}

/** "KOPLO Yunita Ababil" -> "Yunita Ababil": arrangement words in front of a name. */
function dropLeadingFormat(s: string): string {
  const words = s.split(/\s+/);
  let i = 0;
  while (i < words.length - 1 && ID_FORMAT_WORDS.has(words[i].toLowerCase())) i++;
  return words.slice(i).join(" ");
}

/** "ft", "feat", " x " or "/": more than one singer, so the artist side ("&" is in song names too). */
const COLLAB = /\b(?:ft|feat|featuring)\b|\sx\s|\//i;
const nameKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * A known singer, also as "Wali Band", or a known name of two or more words at either end:
 * "Yeni Inka adella", "Deni Caknan Happy asmara".
 */
function isKnownArtist(s: string): boolean {
  const k = nameKey(s);
  if (ID_ARTISTS.has(k) || ID_ARTISTS.has(k.replace(/ band$/, ""))) return true;
  for (const name of ID_ARTISTS_MULTI)
    if (k.startsWith(`${name} `) || k.endsWith(` ${name}`)) return true;
  return false;
}

/**
 * Which of two pieces is the artist, from what the pieces say about themselves: a name
 * seen as the artist on these channels (ID_ARTISTS), or a collaboration. Null: no cue.
 */
function artistSide(a: string, b: string): "a" | "b" | null {
  const ka = isKnownArtist(a);
  const kb = isKnownArtist(b);
  if (ka !== kb) return ka ? "a" : "b";
  const ca = COLLAB.test(a);
  const cb = COLLAB.test(b);
  if (ca !== cb) return ca ? "a" : "b";
  return null;
}

/** A song-side piece: keys and noise peeled off its ends; null when nothing is left. */
function songPiece(text: string, brand: Brand, tags: VersionTag[]): string | null {
  const p = peel(text.replace(HASHTAG, " "), brand, false);
  tags.push(...p.tags);
  // "KLEBUS VERSI GUYON WATON": whose version it is follows the song.
  const left = cleanEdges(p.text.replace(KARAOKE_ANYWHERE, " ").replace(/\s+versi\s.*$/i, ""));
  if (!left || isIdGenre(left) || isBrand(left, brand)) return null;
  return left;
}

/** A piece that may name the artist; null for keys, arrangements, versions, covers, branding. */
function artistPiece(textIn: string, brand: Brand, tags: VersionTag[]): string | null {
  let text = textIn;
  const { rest, tags: found } = scanAll(text);
  tags.push(...found);
  // A version, a cover or a composer ("CIPT: RHOMA IRAMA") is not who sings it.
  if (/\b(?:versi|version|cover|cipt|ciptaan)\b/i.test(text) || KARAOKE_WORD.test(text))
    return null;
  // "(ORI:DIDI KEMPOT)", "( Original Ngatmombilung)": the original singer.
  text = text.replace(/^\s*(?:ori|original)(?:\s*:\s*|\s+)(?=\S)/i, "");
  if (LEFTOVER.test(rest) || isIdGenre(cleanEdges(rest))) return null;
  const who = songPiece(text, brand, []);
  return who === null ? null : dropLeadingFormat(who);
}

/** The first piece after the karaoke word that names someone: "- Artist" or "(Artist)". */
function artistAfter(post: string, brand: Brand, tags: VersionTag[]): string | null {
  let found: string | null = null;
  let afterGroup = false;
  for (const m of post.matchAll(/\(([^()]*)\)|\[([^[\]]*)\]|([^()[\]]+)/g)) {
    const group = m[1] ?? m[2];
    if (group !== undefined) {
      const who = artistPiece(group, brand, tags);
      if (found === null && who !== null) found = who;
      afterGroup = true;
      continue;
    }
    const chunk = m[3];
    const pieces = chunk.split(PIECE_SEP);
    pieces.forEach((piece, i) => {
      // Text straight after a bracket, with no dash, is a lyric hook: "(Sultan) Surat Yang Terakhir".
      // A known singer there is the artist all the same: "(NADA WANITA) RHOMA IRAMA".
      if (i === 0 && afterGroup && !/^\s*[-–—|]/.test(chunk)) {
        tags.push(...scanAll(piece).tags);
        const name = cleanEdges(piece);
        if (found === null && isKnownArtist(name) && !/\bcipt/i.test(name)) found = name;
        return;
      }
      const who = artistPiece(piece, brand, tags);
      if (found === null && who !== null) found = who;
    });
    afterGroup = false;
  }
  return found;
}

/**
 * XG and Musik Keyboard: the karaoke word splits song from the rest. Null when the title
 * has no karaoke word (the usual parse then applies).
 */
function parsePivot(
  text: string,
  order: "artist-first" | "song-first" | "cues",
  brand: Brand,
): { artist: string | null; song: string; tags: VersionTag[] } | null {
  const k = /\bkaraoke\b/i.exec(text);
  if (!k) return null;
  const tags: VersionTag[] = [];
  let preArtist: string | null = null;
  // "TAK SEDALAM INI (KARAOKE POP ORIGINAL)": the word opens a bracket; cut before it.
  let cut = k.index;
  const open = Math.max(text.slice(0, cut).lastIndexOf("("), text.slice(0, cut).lastIndexOf("["));
  if (open >= 0 && !/[)\]]/.test(text.slice(open, cut))) cut = open;
  const pre = text
    .slice(0, cut)
    .replace(/\(([^()]*)\)|\[([^[\]]*)\]/g, (_w, a?: string, b?: string) => {
      const who = artistPiece(a ?? b ?? "", brand, tags);
      if (preArtist === null && who !== null) preArtist = who;
      return " - ";
    });
  // When the word opened a bracket, the rest of that bracket stays one group.
  const post = (cut < k.index ? text[cut] : "") + text.slice(k.index + k[0].length);
  // "Doa Suci - Lusyana Jelita Adella Version": whose version it is names neither side.
  const raws = pre.split(PIECE_SEP).filter((x) => songPiece(x, brand, []) !== null);
  const notes = raws.length > 1 ? raws.filter((x) => !/\b(?:versi|version)\b/i.test(x)) : raws;
  const segs = notes
    .map((seg) => songPiece(seg, brand, tags))
    .filter((x): x is string => x !== null);
  if (segs.length === 0) {
    // "Karaoke Sabda Cinta - Nada Pria Tanpa Vokal": the word comes first; song, then artist.
    const rest = post.replace(/\(([^()]*)\)|\[([^[\]]*)\]/g, (w) => ` - ${w}`);
    const pieces = rest.split(PIECE_SEP).map((x) => dropLeadingFormat(x.trim()));
    const first = pieces.findIndex((x) => songPiece(x, brand, []) !== null);
    if (first < 0) return { artist: null, song: "", tags };
    const song = songPiece(pieces[first], brand, tags) ?? "";
    const artist = artistAfter(pieces.slice(first + 1).join(" - "), brand, tags);
    // "KARAOKE KOPLO Yeni Inka - Hati Siapa Tak Luka": a known singer first.
    if (artist !== null && artistSide(song, artist) === "a")
      return { song: artist, artist: song, tags };
    return { song, artist, tags };
  }
  const later: VersionTag[] = [];
  const artistLater = artistAfter(post, brand, later);
  tags.push(...later);
  if (segs.length === 2) {
    const side =
      artistSide(segs[0], segs[1]) ??
      (order === "cues" ? null : order === "artist-first" ? "a" : "b");
    if (side === null) return { artist: null, song: segs.join(" - "), tags };
    return side === "a"
      ? { artist: segs[0], song: segs[1], tags }
      : { song: segs[0], artist: segs[1], tags };
  }
  if (segs.length > 2) {
    if (order === "song-first") return { song: segs[0], artist: segs.slice(1).join(" - "), tags };
    if (order === "artist-first" || isKnownArtist(segs[0]))
      return { artist: segs[0], song: segs.slice(1).join(" - "), tags };
    return { artist: null, song: segs.join(" - "), tags };
  }
  // "DENNY CAKNAN - KARAOKE TITENI LAN ENTENI (NADA WANITA)": a known singer, then the song.
  if (preArtist === null && isKnownArtist(segs[0]) && /[-–—|]\s*$/.test(pre)) {
    const song = post
      .split(/[()[\]]/)[0]
      .split(PIECE_SEP)
      .map((x) => songPiece(dropLeadingFormat(x.trim()), brand, []))
      .find((x) => x !== null);
    if (song) return { artist: segs[0], song, tags };
  }
  return { song: segs[0], artist: preArtist ?? artistLater, tags };
}

/** ALENCI: drop category segments, then pick the order (see Profile.labelFirst). */
function labelFirstSplit(
  content: string[],
  startsWithWord: boolean,
  labelLead: boolean,
): { artist: string | null; song: string } {
  // "Lagu Daerah Pagar alam - GADIS TEKUNGKUNG": what is left of a label segment is a place.
  const segs = labelLead && content.length > 1 ? content.slice(1) : [...content];
  while (segs.length > 1 && ID_LABEL.test(segs[0])) segs.shift();
  // Region names, "Versi POP", "Cipt : ...", "Vokal : ...", "COWOK": notes, not names.
  const NOTE = /^(?:lagu|versi|version|cipt|cipta|voc|vokal)\b/i;
  const kept = segs.filter(
    (x) => !isRegionOnly(x) && !isIdGenre(x) && !(segs.length > 1 && NOTE.test(x)),
  );
  const left = kept.length > 0 ? kept : segs;
  if (left.length === 1) return { artist: null, song: left[0] };
  if (left.length > 2) return { artist: null, song: left.join(" - ") };
  const [a, b] = left;
  const side = artistSide(a, b);
  if (side) return side === "a" ? { artist: a, song: b } : { song: a, artist: b };
  // ALENCI writes song names in capitals: "Lagu Dangdut - Rita Sugiarto - HITAM".
  const bare = (x: string) => x.replace(/\([^()]*\)/g, " ");
  if (isCaps(bare(a)) && hasLower(bare(b))) return { song: a, artist: b };
  if (hasLower(bare(a)) && isCaps(bare(b))) return { artist: a, song: b };
  if (startsWithWord) return { song: a, artist: b }; // "KARAOKE NADA PRIA - SONG - ARTIST"
  return { artist: null, song: `${a} - ${b}` }; // no cue: don't guess
}

// ---------------------------------------------------------------------------

export function parseTitle(rawTitle: string, channel?: TitleContext): ParsedTitle {
  const raw = (rawTitle ?? "").normalize("NFC");
  const brand = brandOf(channel);
  const profile = detectProfile(raw, channel);
  const tags: VersionTag[] = [];

  // 1. Normalise: emoji, music symbols, hashtags, @mentions; dashes; whitespace.
  let text = raw
    .replace(/[\u200B\u200C\u2060\uFEFF]/g, "")
    .replace(/\p{Extended_Pictographic}|[\u{1F3B5}\u{1F3B6}\u{FE0F}\u{200D}♪♫♬]/gu, " ")
    .replace(HASHTAG, " ")
    .replace(/(^|\s)@[\w.\-]+/gu, " ")
    .replace(/\s+[–—]\s+/g, " - ")
    .replace(/\s+/g, " ")
    .trim();

  // 2. GMM: "คาราโอเกะ ใจสั่งมา (Jai-Sung-Mah) - LOSO [ Original Karaoke ]" -- the Latin
  //    romanisation is a delimiter between song and artist (sometimes the only one).
  if (profile?.romanisationDelimiter) {
    text = text.replace(/\(\s*([A-Za-z0-9][A-Za-z0-9\s\-'.,!?&]*)\s*\)/, " - ");
  }
  if (profile?.karaokeWordDelimiter) {
    text = text.replace(/\s*[-:]?\s*คาราโอเกะ\s*[-:]?\s*/, " - ").replace(/\s-(?=\S)/g, " - ");
  }
  if (profile?.colonSeparator) {
    text = text.replace(/\s+:\s+/g, " - ");
  }
  for (const [re, by] of profile?.rewrites ?? []) text = text.replace(re, by);
  if (profile?.quotedTags) {
    // Capleo: `Arti Cinta, "Lower Key" (Karaoke Version)`; a quote with words in it stays.
    text = text.replace(/,?\s*["“]([^"“”]*)["”]/g, (whole, inner: string) => {
      const { rest, tags: found } = scanAll(inner);
      if (!LEFTOVER.test(rest)) return whole;
      tags.push(...found);
      return " ";
    });
  }
  if (profile?.pivot) {
    const r = parsePivot(text, profile.pivot, brand);
    if (r) return finish(raw, r.artist, r.song, [...tags, ...r.tags], channel);
  }
  // A pivot channel's title without the karaoke word and without a key is not a song
  // (tutorials, style downloads): no split.
  const noSplit = Boolean(profile?.pivot) && scanAll(text).tags.length === 0;
  const startsWithWord = /^\s*karaoke\b/i.test(text);
  // ALENCI: the first segment is a category label ("Lagu Daerah Jambi", "LAGU MINANG NADA PRIA").
  let labelLead = false;

  // 3. Bracketed groups. Square/lenticular brackets are always format markers; a
  //    parenthetical is removed only when it holds karaoke wording, channel branding, or
  //    nothing but tags and noise. Otherwise it belongs to the song: "(I Promise)".
  const groupRe = /\[([^[\]]*)\]|【([^【】]*)】|「([^「」]*)」|『([^『』]*)』|\(([^()]*)\)/g;
  let bracketed: string | null = null;
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(groupRe, (whole, sq, len, cq, dq, paren, offset: number, str: string) => {
      const inner: string = sq ?? len ?? cq ?? dq ?? paren ?? "";
      const isParen = paren !== undefined;
      const { rest, tags: found } = scanAll(inner);
      const formatOnly = KARAOKE_WORD.test(inner) || isBrand(inner, brand) || LEFTOVER.test(rest);
      if (profile?.bracketArtist && !formatOnly && cleanEdges(inner)) {
        bracketed = cleanEdges(inner);
        return " - ";
      }
      const consume = !isParen || formatOnly;
      if (!consume) return whole;
      tags.push(...found);
      const before = str[offset - 1];
      const after = str[offset + whole.length];
      const glued =
        before !== undefined &&
        after !== undefined &&
        /\S/.test(before) &&
        /\S/.test(after) &&
        after !== "|";
      return glued ? " - " : " ";
    });
  }

  // 4. Segments.
  const parts = text.split(/(\s+[-–—]\s+|\s*\|\s*|\s+l\s+|\s*[•·]\s*)/);
  const content: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i] ?? "";
    const sep = i > 0 ? parts[i - 1] : "";
    const afterPipe = /[|•·]|\sl\s/.test(sep);
    if (!seg.trim()) continue;
    if (afterPipe && content.length > 0 && KARAOKE_WORD.test(seg)) {
      tags.push(...scanAll(seg).tags); // trailing "| คาราโอเกะ เปียโน |" branding
      continue;
    }
    const p = peel(seg.replace(HASHTAG, " "), brand, afterPipe);
    tags.push(...p.tags);
    const left = cleanEdges(p.text.replace(KARAOKE_ANYWHERE, " "));
    if (!left || GENRES.has(left.toLowerCase()) || (afterPipe && isBrand(left, brand))) continue;
    if (i === 0 && profile?.labelFirst && parts.length > 1) labelLead = ID_LABEL.test(seg.trim());
    content.push(left);
  }

  // 5. Artist / song.
  let artist: string | null = null;
  let song: string;
  const joined = content.join(" - ");
  const compilation = tags.includes("Compilation");

  if (content.length === 0) {
    song = "";
  } else if (compilation || noSplit) {
    song = joined;
  } else if (profile?.labelFirst) {
    ({ artist, song } = labelFirstSplit(content, startsWithWord, labelLead));
  } else if (bracketed !== null) {
    // bracketArtist channels: "SONG - Karaoke Nada Pria ( ARTIST ) lyric hook".
    song = content[0];
    artist = bracketed;
  } else if (content.length === 1) {
    const style = /^(.+?)\s+in the style of\s+["“]?(.+?)["”]?$/i.exec(content[0]);
    if (style) {
      song = style[1];
      artist = style[2];
    } else {
      song = content[0];
    }
  } else if (channel?.order) {
    if (channel.order === "artist-first") {
      artist = content[0];
      song = content.slice(1).join(" - ");
    } else {
      artist = content[content.length - 1];
      song = content.slice(0, -1).join(" - ");
    }
  } else if (profile?.sideCues && content.length === 2) {
    // "Waktu Yang Salah - Fiersa Besari (Tami Aulia Cover)": the covered artist comes second.
    const cover = /\s*\([^()]*\bcover\b[^()]*\)\s*$/i;
    const side = cover.test(content[1]) ? "b" : (artistSide(content[0], content[1]) ?? "a");
    const [a, b] = [content[0], content[1].replace(cover, "")];
    [artist, song] = side === "a" ? [a, b] : [b, a];
  } else if (profile) {
    if (profile.order === "artist-first") {
      artist = content[0];
      song = content.slice(1).join(" - ");
    } else if (profile.order === "song-first-last") {
      artist = content[content.length - 1];
      song = content.slice(0, -1).join(" - ");
    } else {
      song = content[0];
      artist = content.slice(1).join(" - ");
    }
  } else if (content.length === 2) {
    const [a, b] = content;
    if (brand.full && norm(b) === brand.full) [song, artist] = [a, b];
    else if (brand.full && norm(a) === brand.full) [artist, song] = [a, b];
    else if (THAI.test(joined))
      [song, artist] = [a, b]; // Thai uploads are "เพลง - ศิลปิน"
    else song = joined; // English channels disagree on the order: don't guess
  } else {
    song = joined;
  }

  return finish(raw, artist, song, tags, channel);
}

function finish(
  raw: string,
  artistIn: string | null,
  songIn: string,
  tags: VersionTag[],
  channel: TitleContext | undefined,
): ParsedTitle {
  let song = cleanEdges(songIn);
  let artist = artistIn === null ? null : cleanEdges(artistIn) || null;
  if (artist && (THAI.test(raw) || channel?.channelLanguage === "th"))
    artist = stripThaiLabels(artist);
  if (!song) {
    // Never return an empty song: fall back to the raw title minus emoji and hashtags.
    song =
      cleanEdges(raw.replace(/\p{Extended_Pictographic}/gu, " ").replace(HASHTAG, " ")) ||
      raw.trim();
    artist = null;
  }

  return {
    artist,
    song,
    versionTags: sortTags(tags),
    language: detectLanguage(raw, `${song} ${artist ?? ""}`, channel),
  };
}
