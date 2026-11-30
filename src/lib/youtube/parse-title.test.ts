import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTitle, type TitleContext } from "./parse-title";

// Every title below is a real upload, copied from the channel (Nov 2026).
const SING_KING: TitleContext = {
  channelId: "UCwTRjvjVge51X-ILJ4i22ew",
  channelTitle: "Sing King",
  audioLanguage: "en",
};
const KARAFUN: TitleContext = {
  channelId: "UCbqcG1rdt9LMwOJN4PyGTKg",
  channelTitle: "KaraFun Karaoke",
};
const ZOOM: TitleContext = {
  channelId: "UCrk8mp-ugqtAbjif6JARjlw",
  channelTitle: "Zoom Karaoke Official",
};
const STINGRAY: TitleContext = {
  channelId: "UCYi9TC1HC_U2kaRAK6I4FSQ",
  channelTitle: "Stingray Karaoke",
};
const GMM: TitleContext = {
  channelId: "UCHmKRqvKPYVx23RJ8uF6AtA",
  channelTitle: "GMM Karaoke",
  channelLanguage: "th",
};
const SONAR: TitleContext = {
  channelId: "UCAIl_wGwpNAe0YIgZvf66jg",
  channelTitle: "Sonar Karaoke Thailand",
  channelLanguage: "th",
};
const ch = (channelTitle: string): TitleContext => ({ channelTitle });
// Indonesian channels (30 Nov 2026), added with channels.language = 'id'.
const CAPLEO: TitleContext = {
  channelId: "UCsQEBUYZjxSFNqC7bc-VqBg",
  channelTitle: "Capleo Music",
  channelLanguage: "id",
};
const TANGGA: TitleContext = {
  channelId: "UCnZRbeKxkL6A8RLT_1wB4Eg",
  channelTitle: "Tangga Music Studio",
  channelLanguage: "id",
};
const DUNIA: TitleContext = {
  channelId: "UCQ6Pl5cI_eRNQEICp3aeYqw",
  channelTitle: "Dunia Bernyanyi",
  channelLanguage: "id",
};
const KASTIL: TitleContext = {
  channelId: "UCJqzHqZD2nqPF6eGFePO2KA",
  channelTitle: "Kastil Music",
  channelLanguage: "id",
};
const KEYBOARD: TitleContext = {
  channelId: "UCwfT0ehINRqIeRUjTzi_fFA",
  channelTitle: "Musik Keyboard Karaoke",
  channelLanguage: "id",
};
const XG: TitleContext = {
  channelId: "UCnhGGwKnazXyAJkyfQ-4KGQ",
  channelTitle: "XG KARAOKE MUSIC",
  channelLanguage: "id",
};
const PLAYER: TitleContext = {
  channelId: "UCYtkWIV3ds8qFj8k_Ov0yXA",
  channelTitle: "PLAYER KARAOKE",
  channelLanguage: "id",
};
const ALENCI: TitleContext = {
  channelId: "UC6V2t6ndmhK2LjlZOWZfeaQ",
  channelTitle: "ALENCI Chanel",
  channelLanguage: "id",
};

type Row = [
  ctx: TitleContext | undefined,
  raw: string,
  artist: string | null,
  song: string,
  tags?: string[],
];

const cases: Record<string, Row[]> = {
  "Sing King (Artist - Song (Karaoke Version))": [
    [SING_KING, "Knox - Love Letter (Karaoke Version)", "Knox", "Love Letter"],
    [
      SING_KING,
      "Niña Pastori - Palillos y Panderos (Karaoke Version)",
      "Niña Pastori",
      "Palillos y Panderos",
    ],
    [
      SING_KING,
      "Redbone - Come and Get Your Love (Karaoke Version)",
      "Redbone",
      "Come and Get Your Love",
    ],
    [
      SING_KING,
      "My Chemical Romance - I'm Not Okay (I Promise) (Karaoke Version)",
      "My Chemical Romance",
      "I'm Not Okay (I Promise)",
    ],
    [
      SING_KING,
      "Daniel Caesar ft. H.E.R. - Best Part (Karaoke Version)",
      "Daniel Caesar ft. H.E.R.",
      "Best Part",
    ],
    [
      SING_KING,
      "Billie Eilish - lovely (with Khalid) (Karaoke Version)",
      "Billie Eilish",
      "lovely (with Khalid)",
    ],
    [
      SING_KING,
      `Jim Carrey - You're A Mean One Mr. Grinch - "How The Grinch Stole Christmas" (Karaoke Version)`,
      "Jim Carrey",
      "You're A Mean One Mr. Grinch - How The Grinch Stole Christmas",
    ],
    [SING_KING, "ILLIT - You’re Under Arrest (Karaoke Version)", "ILLIT", "You’re Under Arrest"],
    [
      SING_KING,
      "Anastacia - I'm Outta Love (Instrumental Visualizer)",
      "Anastacia",
      "I'm Outta Love",
    ],
    [SING_KING, "Faouzia - UNETHICAL (Mini Karaoke) 🎤", "Faouzia", "UNETHICAL", ["Short Version"]],
    [
      SING_KING,
      "Hard Songs to Sing Vol. 3 (Karaoke Compilation)",
      null,
      "Hard Songs to Sing Vol. 3",
      ["Compilation"],
    ],
    [
      SING_KING,
      "TV Classics (Vol.  2) - The Streaming Era (Karaoke Compilation)",
      null,
      "TV Classics (Vol. 2) - The Streaming Era",
      ["Compilation"],
    ],
    [
      SING_KING,
      "Thanksgiving Karaoke | Karaoke Compilation",
      null,
      "Thanksgiving",
      ["Compilation"],
    ],
  ],
  "KaraFun (Song - Artist | Karaoke Version | KaraFun)": [
    [KARAFUN, "Let It Snow - Jessie J | Karaoke Version | KaraFun", "Jessie J", "Let It Snow"],
    [
      KARAFUN,
      "High Hopes - Panic! At the Disco | Karaoke Version | KaraFun",
      "Panic! At the Disco",
      "High Hopes",
    ],
    [
      KARAFUN,
      "After the Fire Is Gone - Loretta Lynn & Conway Twitty | Karaoke Version | KaraFun",
      "Loretta Lynn & Conway Twitty",
      "After the Fire Is Gone",
    ],
    [
      KARAFUN,
      "Dans un autre monde - Frozen 2 (Charlotte Hervieux & AURORA) | Karaoke Version | KaraFun",
      "Frozen 2 (Charlotte Hervieux & AURORA)",
      "Dans un autre monde",
    ],
    [
      KARAFUN,
      "Can't Help Falling in Love (duet) - Andrea Bocelli & Katharine McPhee | Karaoke Version | KaraFun",
      "Andrea Bocelli & Katharine McPhee",
      "Can't Help Falling in Love",
      ["Duet"],
    ],
    [
      KARAFUN,
      "Golden Slumbers / Carry That Weight - The Beatles | Karaoke Version | KaraFun",
      "The Beatles",
      "Golden Slumbers / Carry That Weight",
    ],
    [
      KARAFUN,
      "'O sole mio - Andrea Bocelli | Karaoke Version | KaraFun",
      "Andrea Bocelli",
      "'O sole mio",
    ],
    [
      KARAFUN,
      "Something (live) - Elvis Presley | Karaoke Version | KaraFun",
      "Elvis Presley",
      "Something",
      ["Live"],
    ],
    [KARAFUN, "Amargura - Karol G | Versión Karaoke | KaraFun", "Karol G", "Amargura"],
    [
      KARAFUN,
      "Money for Nothing (Album Version) - Dire Straits | Karaoke Version | KaraFun",
      "Dire Straits",
      "Money for Nothing (Album Version)",
    ],
    // Recognised from the title alone, e.g. when it arrives through a search result
    [
      undefined,
      "Out of My Head - Fastball | Karaoke Version | KaraFun",
      "Fastball",
      "Out of My Head",
    ],
  ],
  "Zoom Karaoke": [
    [
      ZOOM,
      "Mariah Carey - All I Want For Christmas Is You (Karaoke Version) with Lyrics On Screen",
      "Mariah Carey",
      "All I Want For Christmas Is You",
    ],
    [
      ZOOM,
      "Michael Bublé - Christmas (Baby Please Come Home) (No BVs) (Karaoke Version)",
      "Michael Bublé",
      "Christmas (Baby Please Come Home)",
      ["No Backing Vocals"],
    ],
    [
      ZOOM,
      "Olivia Rodrigo - Take Me Home (4 Christmas) (No BVs) (Karaoke Version)",
      "Olivia Rodrigo",
      "Take Me Home (4 Christmas)",
      ["No Backing Vocals"],
    ],
    [
      ZOOM,
      "The Hollies - I Can't Let Go (Four Semitones Down) (Karaoke Version)",
      "The Hollies",
      "I Can't Let Go",
      ["Lower Key"],
    ],
    [
      ZOOM,
      "Status Quo - Rockin' All Over The World (-4 Semitones) (Karaoke Version)",
      "Status Quo",
      "Rockin' All Over The World",
      ["Lower Key"],
    ],
    [
      ZOOM,
      "Chris Farlowe - Out Of Time (Two Semitones Down - End Cut) (Karaoke Version)",
      "Chris Farlowe",
      "Out Of Time",
      ["Lower Key", "Short Version"],
    ],
    [
      ZOOM,
      "Elvis Presley - (Let's Have A) Party (Without Backing Vocals) (Karaoke Version)",
      "Elvis Presley",
      "(Let's Have A) Party",
      ["No Backing Vocals"],
    ],
    [
      ZOOM,
      "The Beatles - All My Loving (Karaoke Version without Backing Vocals)",
      "The Beatles",
      "All My Loving",
      ["No Backing Vocals"],
    ],
    [
      ZOOM,
      "BJ Thomas - (Hey Won't You Play) Another Somebody Done Somebody Wrong Song (Karaoke Version)",
      "BJ Thomas",
      "(Hey Won't You Play) Another Somebody Done Somebody Wrong Song",
    ],
    [
      ZOOM,
      "Charlie Puth feat Selena Gomez - We Don't Talk Anymore - Karaoke Version from Zoom Karaoke",
      "Charlie Puth feat Selena Gomez",
      "We Don't Talk Anymore",
    ],
    [
      ZOOM,
      "Celine Dion and Peabo Bryson - Beauty And The Beast (Duet) - Karaoke Version from Zoom Karaoke",
      "Celine Dion and Peabo Bryson",
      "Beauty And The Beast",
      ["Duet"],
    ],
    [
      ZOOM,
      "Jay Z feat Alicia Keys - Empire State Of Mind (Duet Version) - Karaoke Version from Zoom Karaoke",
      "Jay Z feat Alicia Keys",
      "Empire State Of Mind",
      ["Duet"],
    ],
    [
      ZOOM,
      "Simon And Garfunkel - The Sound Of Silence (Karaoke Version with Harmony) with Lyrics On Screen",
      "Simon And Garfunkel",
      "The Sound Of Silence",
      ["Harmony"],
    ],
    [
      ZOOM,
      "Taylor Swift - The Fate Of Ophelia (Acoustic Version) (Karaoke Version)",
      "Taylor Swift",
      "The Fate Of Ophelia",
      ["Acoustic"],
    ],
  ],
  "Stingray Karaoke": [
    [STINGRAY, "Semisonic - Closing Time (Karaoke Version)", "Semisonic", "Closing Time"],
    [
      STINGRAY,
      "Katy Perry feat Juicy J - Dark Horse (Karaoke Version)",
      "Katy Perry feat Juicy J",
      "Dark Horse",
    ],
    [
      STINGRAY,
      "The Rocky Horror Picture Show (Movie Version) - Science Fiction Double Feature (Karaoke Version)",
      "The Rocky Horror Picture Show (Movie Version)",
      "Science Fiction Double Feature",
    ],
    [
      STINGRAY,
      "Alicia Keys - If I Ain't Got You (Karaoke with Lyrics)",
      "Alicia Keys",
      "If I Ain't Got You",
    ],
    [
      STINGRAY,
      "Scorpions - Still Loving You (Karaoke With Lyrics) @StingrayKaraoke",
      "Scorpions",
      "Still Loving You",
    ],
    [
      STINGRAY,
      `Love Song in the Style of "Adele" karaoke video with lyrics (no lead vocal)`,
      "Adele",
      "Love Song",
    ],
    [
      STINGRAY,
      "Your Man - Josh Turner (Karaoke video with lyrics- No Lead Vocal)",
      "Josh Turner",
      "Your Man",
    ],
    [STINGRAY, "Hello : Adele | Karaoke with Lyrics", "Adele", "Hello"],
    [
      STINGRAY,
      "TOP 10 KARAOKE OF ALL TIME (VOL. 15) FEAT. WHITNEY HOUSTON, GLORIA GAYNOR & MORE",
      null,
      "TOP 10 OF ALL TIME (VOL. 15) FEAT. WHITNEY HOUSTON, GLORIA GAYNOR & MORE",
    ],
  ],
  "GMM Karaoke (คาราโอเกะ เพลง (Romanised) - ศิลปิน [ Original Karaoke ])": [
    [GMM, "คาราโอเกะ ใจสั่งมา (Jai-Sung-Mah) - LOSO [ Original Karaoke ]", "LOSO", "ใจสั่งมา"],
    [GMM, "คาราโอเกะ ซมซาน (Som-Sarn) LOSO [ Official 4K Karaoke ]", "LOSO", "ซมซาน"],
    [
      GMM,
      "คาราโอเกะ Cosplay (Cos-Play) - The Mousses [ Original Karaoke ]",
      "The Mousses",
      "Cosplay",
    ],
    [GMM, "คาราโอเกะ ว่าว (Wao) - มีนตรา [ มีเสียงร้อง ]", "มีนตรา", "ว่าว", ["Guide Vocal"]],
    [
      GMM,
      "คาราโอเกะ ออนซอนอีสาน (On-Son-Isan) - ศร สินชัย, ดอกอ้อ, ก้านตอง [ Original Karaoke ]",
      "ศร สินชัย, ดอกอ้อ, ก้านตอง",
      "ออนซอนอีสาน",
    ],
    [
      GMM,
      "คาราโอเกะ  จนกว่าจะถึงวันนั้น (Chon-Kwa-Cha-Thueng-Wan-Nan) - ต่าย อรทัย [ Original Karaoke ]",
      "ต่าย อรทัย",
      "จนกว่าจะถึงวันนั้น",
    ],
    [
      GMM,
      "คาราโอเกะ Yours Ever - COCKTAIL feat.Q.FLURE [ Original Karaoke ]",
      "COCKTAIL feat.Q.FLURE",
      "Yours Ever",
    ],
    [
      GMM,
      "คาราโอเกะ ไกลแค่ไหน คือ ใกล้ (Glai-Kae-Nai-Keu-Glai) - getsunova [ Original Karaoke ]",
      "getsunova",
      "ไกลแค่ไหน คือ ใกล้",
    ],
    [GMM, "ร้องเกะกันน #คนใช่ที่ใกล้กัน #gmmkaraoke #คาราโอเกะ #เสถียรทำมือ", null, "ร้องเกะกันน"],
    [
      GMM,
      "BIG ASS ก่อนตาย Hits [Longplay Karaoke] คนไม่เอาถ่าน, ฝุ่น,ไม่เดียงสา, เท่าที่มี, เล่นของสูง",
      null,
      "BIG ASS ก่อนตาย Hits คนไม่เอาถ่าน, ฝุ่น,ไม่เดียงสา, เท่าที่มี, เล่นของสูง",
      ["Compilation"],
    ],
    [
      undefined,
      "คาราโอเกะ แพ้ใจ (Pae-Jai) - ใหม่ เจริญปุระ [ Original Karaoke ]",
      "ใหม่ เจริญปุระ",
      "แพ้ใจ",
    ],
  ],
  "Sonar Karaoke Thailand (เพลง คาราโอเกะ 🎤 ศิลปิน)": [
    [SONAR, "คนกระจอก คาราโอเกะ 🎤 บุ๊ค ศุภกาญจน์", "บุ๊ค ศุภกาญจน์", "คนกระจอก"],
    [SONAR, "17 นาที คาราโอเกะ 🎤 MILLI ft. mints", "MILLI ft. mints", "17 นาที"],
    [SONAR, "บทร้าย คาราโอเกะ 🎤 สแน็ก SNACK [Cover Version]", "สแน็ก SNACK", "บทร้าย"],
    [
      SONAR,
      "แค่เธอ คาราโอเกะ 🎤 Jeff Satur - OST. KinnPorsche The Series",
      "Jeff Satur - OST. KinnPorsche The Series",
      "แค่เธอ",
    ],
    [
      SONAR,
      "คาถาขุนแผน (หลวงพ่อกวย) คาราโอเกะ 🎤 คีย์ผู้หญิงร้อง",
      null,
      "คาถาขุนแผน (หลวงพ่อกวย)",
      ["Female Key"],
    ],
    [
      SONAR,
      "คาถาขุนแผน คาราโอเกะ คีย์ผู้หญิง 🎤 กานต์ ทศน Feat. นุ่น เกินร้อย",
      "กานต์ ทศน Feat. นุ่น เกินร้อย",
      "คาถาขุนแผน",
      ["Female Key"],
    ],
    [SONAR, "ฮักกันบ่ได้ดอก คาราโอเกะ 🎤 แสดงสด โชค ไทรถแห่", "โชค ไทรถแห่", "ฮักกันบ่ได้ดอก", ["Live"]],
    [SONAR, "เบื่อเมีย คาราโอเกะ - พ็อก บิ๊กอายส์【COVER VERSION】", "พ็อก บิ๊กอายส์", "เบื่อเมีย"],
    [SONAR, "ธาตุทองซาวด์ -YOUNGOHM ft. SONOFO : คาราโอเกะ", "YOUNGOHM ft. SONOFO", "ธาตุทองซาวด์"],
    [SONAR, "พิจารณา : Musketeers Ft. MAIYARAP คาราโอเกะ", "Musketeers Ft. MAIYARAP", "พิจารณา"],
    [
      SONAR,
      "เมดเลย์ พุ่มพวง #2 คาราโอเกะ 🎤 เมดเลย์ พุ่มพวง ดวงจันทร์",
      "เมดเลย์ พุ่มพวง ดวงจันทร์",
      "เมดเลย์ พุ่มพวง #2",
    ],
    [SONAR, "คนมันไม่ใช่ คาราโอเกะ 🎤 แป๊ก​ พันธ์​ครุฑ", "แป๊ก พันธ์ครุฑ", "คนมันไม่ใช่"],
    [
      SONAR,
      "ความหวัง คาราโอเกะ 🎤 ไก่ / พงศ์ / นิล / ธีเดช / กล้วย",
      "ไก่ / พงศ์ / นิล / ธีเดช / กล้วย",
      "ความหวัง",
    ],
  ],
  "Thai uploaders without a profile (song first)": [
    [
      ch("ดนตรี Karaoke"),
      "ล่องเรือหารัก(คาราโอเกะลดคีย์)ยอดรัก|ดนตรีCover คีย์C",
      "ยอดรัก",
      "ล่องเรือหารัก",
      ["Lower Key"],
    ],
    [
      ch("ดนตรี Karaoke"),
      "เสน่หา(คาราโอเกะคียผู้หญิง)นันทิดา แก้วบัวสาย|ดนตรีใหม่Cover คีย์Bb",
      "นันทิดา แก้วบัวสาย",
      "เสน่หา",
      ["Female Key"],
    ],
    [
      ch("ดนตรี Karaoke"),
      "คุณไม่รักทำไมไม่บอก(คาราโอเกะลดคีย์)สามช่า|ดนตรีใหม่ คีย์F",
      null,
      "คุณไม่รักทำไมไม่บอก",
      ["Lower Key"],
    ],
    [ch("ดนตรี Karaoke"), "ใครลืมใครก่อน(คาราโอเกะ)|ดนตรีใหม่Cover คีย์Bb", null, "ใครลืมใครก่อน"],
    [
      ch("Piano PedPed"),
      "เรา - COCKTAIL | คาราโอเกะ เปียโน | คีย์ผู้หญิง",
      "COCKTAIL",
      "เรา",
      ["Female Key", "Piano"],
    ],
    [
      ch("Tonx Piano"),
      "ช้ำคือเรา - นิตยา บุญสูงเนิน l คีย์ผู้ชาย คาราโอเกะ เปียโน [Tonx]",
      "นิตยา บุญสูงเนิน",
      "ช้ำคือเรา",
      ["Male Key", "Piano"],
    ],
    [
      ch("Tonx Piano"),
      "หยาดเพชร - ชรินทร์ นันทนาคร คีย์ผู้ชาย คาราโอเกะ 🎤 เปียโน by Tonx",
      "ชรินทร์ นันทนาคร",
      "หยาดเพชร",
      ["Male Key", "Piano"],
    ],
    [
      ch("POPNICE STUDIO PNS"),
      "รอเป็นคนถัดไป - ตั๊กแตน ชลดา ( คีย์ผู้ชาย ) | คาราโอเกะ | popnice |",
      "ตั๊กแตน ชลดา",
      "รอเป็นคนถัดไป",
      ["Male Key"],
    ],
    [ch("บ่าวไทนาคาราโอเกะ"), "เพราะพี่รักจริง คาราโอเกะ - หนึ่ง บีเคแบนด์", "หนึ่ง บีเคแบนด์", "เพราะพี่รักจริง"],
    [
      ch("บ่าวไทนาคาราโอเกะ"),
      "แผลใหม่ คาราโอเกะ - หมิว รัชฎาพร 【COVER VERSION】",
      "หมิว รัชฎาพร",
      "แผลใหม่",
    ],
    [
      ch("บ่าวไทนาคาราโอเกะ"),
      "พอได้เสียว คาราโอเกะ - น้ำทิพย์ กุสุมา [ รถแห่ทีมออดิโอหน่วยที่ 4 ]",
      "น้ำทิพย์ กุสุมา",
      "พอได้เสียว",
    ],
    [
      ch("Ban Karaoke by Bao-non"),
      "คาถามหานิยม - ยอดรัก สลักใจ 🎙️🎼 [คาราโอเกะ | Karaoke | ดนตรีแน่น 🔊] | บ้านคาราโอเกะ by Bao-non",
      "ยอดรัก สลักใจ",
      "คาถามหานิยม",
    ],
    [
      ch("คาราOK"),
      "ยินดีนำเสนอ - Boat Dr.Fuu คาราโอเกะ karaoke [ดนตรีจริง]",
      "Boat Dr.Fuu",
      "ยินดีนำเสนอ",
    ],
    [ch("ดีเจหลีคาราโอเกะ"), "ลม (คีย์หญิง) - คาราโอเกะ", null, "ลม", ["Female Key"]],
    [
      ch("Song Karaoke : คาราโอเกะ"),
      "ยอมจำนนฟ้าดิน - คาราโอเกะ คีย์หญิง 【Song Karaoke】",
      null,
      "ยอมจำนนฟ้าดิน",
      ["Female Key"],
    ],
    [
      ch("ร้องเพลง คาราโอเกะ"),
      "♫ • เกลียดห้องเบอร์ 5 • แสดงสด ลูกทุ่ง • สายัณห์ สัญญา「คาราโอเกะ」",
      "สายัณห์ สัญญา",
      "เกลียดห้องเบอร์ 5",
      ["Live"],
    ],
    [
      ch("Music&Journey:ST"),
      "นึกเสียว่าสงสาร อ้อย กะท้อน #คาราโอเกะ #karaoke",
      null,
      "นึกเสียว่าสงสาร อ้อย กะท้อน",
    ],
    [ch("Oke Online"), "มหาลัยวัวชน คาราโอเกะ", null, "มหาลัยวัวชน"],
    [
      ch("Boyzd"),
      "ใจนักเลง พงษ์พัฒน์ คีย์ผู้หญิง F# คาราโอเกะ ดนตรีสด ( Karaoke cover by Boyzd )",
      null,
      "ใจนักเลง พงษ์พัฒน์",
      ["Female Key", "Live"],
    ],
    [
      ch("Replay Now"),
      "ใจสั่งมา - โลโซ (คีย์ผู้หญิง) [Karaoke - Backing Track] คาราโอเกะ",
      "โลโซ",
      "ใจสั่งมา",
      ["Female Key"],
    ],
  ],
  "Non-karaoke uploads (search results, pasted links): video noise goes": [
    [
      ch("Rick Astley"),
      "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)",
      "Rick Astley",
      "Never Gonna Give You Up",
    ],
    [undefined, "Adele - Hello (Official Music Video)", null, "Adele - Hello"],
    [undefined, "Queen - Bohemian Rhapsody (Remastered 2011)", null, "Queen - Bohemian Rhapsody"],
    [undefined, "Rare Vibes - Adele - Hello (Lyric Video)", null, "Rare Vibes - Adele - Hello"],
    [ch("GMM GRAMMY OFFICIAL"), "ใจสั่งมา - LOSO 【OFFICIAL MV】", "LOSO", "ใจสั่งมา"],
    [
      undefined,
      "Video Killed The Radio Star (Karaoke Version)",
      null,
      "Video Killed The Radio Star",
    ],
    [undefined, "Official - Some Band (Audio)", null, "Official - Some Band"],
  ],
  "Thai label names after the artist": [
    [SONAR, "ล้านอสงไขยกับหนึ่งหัวใจที่รอคอย คาราโอเกะ 🎤 ธัญญ่า RSIAM", "ธัญญ่า", "ล้านอสงไขยกับหนึ่งหัวใจที่รอคอย"],
    [SONAR, "เยฮี้เย คาราโอเกะ 🎤 อ๊อฟ ดอกฟ้า Rsiam", "อ๊อฟ ดอกฟ้า", "เยฮี้เย"],
    [SONAR, "กรุณาอย่าเถียงเมีย คาราโอเกะ 🎤 ยิว เจน ได้หมดถ้าสดชื่น", "ยิว เจน", "กรุณาอย่าเถียงเมีย"],
    [
      SONAR,
      "เลิกคุยทั้งอำเภอเพื่อเธอคนเดียว คาราโอเกะ 🎤  ลิลลี่ ได้หมดถ้าสดชื่น Feat.เก้า เกริกพล",
      "ลิลลี่ Feat.เก้า เกริกพล",
      "เลิกคุยทั้งอำเภอเพื่อเธอคนเดียว",
    ],
    [SONAR, "DM มาแล้วจ้า คาราโอเกะ 🎤 รวมศิลปิน ค่ายเพลงได้หมดถ้าสดชื่น", "รวมศิลปิน", "DM มาแล้วจ้า"],
    // A label alone is left as the artist rather than emptied.
    [SONAR, "เพลงหนึ่ง คาราโอเกะ 🎤 Rsiam", "Rsiam", "เพลงหนึ่ง"],
    // Not on English titles.
    [STINGRAY, "Some Band Rsiam - Song (Karaoke Version)", "Some Band Rsiam", "Song"],
  ],
  "English uploaders without a profile (order unknown: don't guess)": [
    [
      ch("Musisi Karaoke"),
      "Hello - Adele (Karaoke Songs With Lyrics - Original Key)",
      null,
      "Hello - Adele",
    ],
    [ch("EdKara"), "Hello - Adele Karaoke【With Guide Melody】", null, "Hello - Adele"],
    [
      ch("Pinoy Karaoke 2019"),
      "Hello by Adele ( Karaoke : Male Key)",
      null,
      "Hello by Adele",
      ["Male Key"],
    ],
    [
      ch("Piano Karaoke"),
      "Hello (LOWER -3) - Adele - Piano Karaoke Instrumental",
      null,
      "Hello - Adele",
      ["Lower Key", "Piano"],
    ],
    [
      ch("Piano Karaoke"),
      "Adele - Hello (Piano Karaoke Version) (HIGHER +3)",
      null,
      "Adele - Hello",
      ["Higher Key", "Piano"],
    ],
    [ch("In Tune"), "Adele • Hello || Karaoke with Backing Vocals", null, "Adele - Hello"],
    [
      ch("Sing2Piano | Piano Karaoke Instrumentals"),
      "Sienna Spiro - Die On This Hill (Lower Key) Piano Karaoke",
      "Sienna Spiro",
      "Die On This Hill",
      ["Lower Key", "Piano"],
    ],
    [
      ch("KaraoKeysPH | Piano Karaoke Instrumentals"),
      "When I Was Your Man - Bruno Mars (Lower Key - Piano Karaoke)",
      "Bruno Mars",
      "When I Was Your Man",
      ["Lower Key", "Piano"],
    ],
    [
      ch("ACOUSTIOKE"),
      "Best Part - Daniel Caesar(Lower Key Acoustic Karaoke)",
      "Daniel Caesar",
      "Best Part",
      ["Lower Key", "Acoustic"],
    ],
    // The channel's own name identifies the artist side.
    [
      ch("Bryan Adams"),
      "Please Forgive Me - Bryan Adams (Karaoke version - lower key)",
      "Bryan Adams",
      "Please Forgive Me",
      ["Lower Key"],
    ],
    // "Piano" in a song name is not a tag unless it sits next to karaoke wording.
    [undefined, "Billy Joel - Piano Man", null, "Billy Joel - Piano Man"],
    [undefined, "Live And Let Die (Karaoke Version)", null, "Live And Let Die"],
  ],
  "Indonesian pop (Artist - Song (Karaoke))": [
    [CAPLEO, "Raim Laode – IQRO (Karaoke Version)", "Raim Laode", "IQRO"],
    [
      CAPLEO,
      "Tenxi, Naykilla & Jemsii – Garam & Madu (Sakit Dadaku) (Karaoke Version)",
      "Tenxi, Naykilla & Jemsii",
      "Garam & Madu (Sakit Dadaku)",
    ],
    [CAPLEO, "Iwan Fals - IBU (Karaoke Version)", "Iwan Fals", "IBU"],
    [
      TANGGA,
      "TRIAD ft. Ifan Seventeen - Selir Hati (Karaoke)",
      "TRIAD ft. Ifan Seventeen",
      "Selir Hati",
    ],
    [
      TANGGA,
      "Once - Aku Mau (Kucinta Kau Apa Adanya) KARAOKE",
      "Once",
      "Aku Mau (Kucinta Kau Apa Adanya)",
    ],
    [
      TANGGA,
      "Ungu - Cinta Gila  (Karaoke) Ost. Sang Pemimpi",
      "Ungu",
      "Cinta Gila Ost. Sang Pemimpi",
    ],
    [DUNIA, "Noah - Menunggumu | KARAOKE VERSION", "Noah", "Menunggumu"],
    [
      DUNIA,
      "NPD - Sempurnanya Aku | KARAOKE VERSION nada wanita",
      "NPD",
      "Sempurnanya Aku",
      ["Female Key"],
    ],
    [DUNIA, "Raim Laode - Iqro' | KARAOKE FEMALE VERSION", "Raim Laode", "Iqro'", ["Female Key"]],
    [
      KASTIL,
      "Krisdayanti - Pilihlah aku | Low key Karaoke",
      "Krisdayanti",
      "Pilihlah aku",
      ["Lower Key"],
    ],
    [KASTIL, "Firman - Kehilangan | Nada wanita Karaoke", "Firman", "Kehilangan", ["Female Key"]],
    [
      KASTIL,
      "Rani - Setangkai anggrek bulan (low key) - Karaoke no vocal",
      "Rani",
      "Setangkai anggrek bulan",
      ["Lower Key"],
    ],
    // No profile: the order isn't guessed for Latin titles; the noise still goes.
    [
      ch("Danker Studio"),
      "Jamrud - telat 3 bulan (karaoke version) tanpa vokal",
      null,
      "Jamrud - telat 3 bulan",
    ],
  ],
  "Indonesian dangdut (Song - Karaoke Nada Pria ( Artist ))": [
    [KEYBOARD, "Asmara - Karaoke Nada Pria ( EVIE TAMALA )", "EVIE TAMALA", "Asmara", ["Male Key"]],
    [KEYBOARD, "Apa Kabar - Karaoke Duet ( Rhoma Irama )", "Rhoma Irama", "Apa Kabar", ["Duet"]],
    [KEYBOARD, "Tanda Cinta Karaoke Nada Pria ( MEGGY Z )", "MEGGY Z", "Tanda Cinta", ["Male Key"]],
    [
      KEYBOARD,
      "Patah Arang Karaoke Keyboard Nada Pria | LEO WALDY",
      "LEO WALDY",
      "Patah Arang",
      ["Male Key"],
    ],
    [
      KEYBOARD,
      "Bunga Dahlia - Karaoke Dangdut (Nada Wanita) | Musik Keyboard Karaoke",
      null,
      "Bunga Dahlia",
      ["Female Key"],
    ],
    [KEYBOARD, "Sasaran Emosi Karaoke Tanpa Vokal", null, "Sasaran Emosi"],
    [
      XG,
      "DAHLIA - Karaoke Koplo Nada Wanita ( DENNY CAKNAN )",
      "DENNY CAKNAN",
      "DAHLIA",
      ["Female Key"],
    ],
    // The lyric hook after the artist is dropped (the raw title is still searched).
    [
      XG,
      "JANGAN PAKSA RINDU - Karaoke Koplo Nada Pria ( Ifan Seventeen ) Bila memang kau tak bisa bersama",
      "Ifan Seventeen",
      "JANGAN PAKSA RINDU",
      ["Male Key"],
    ],
    [
      PLAYER,
      "TAMU MALAM MINGGU - Karaoke Nada Wanita [ ENDANG TRISWATI ]",
      "ENDANG TRISWATI",
      "TAMU MALAM MINGGU",
      ["Female Key"],
    ],
    [
      PLAYER,
      "NADA NADA CINTA - Karaoke Nada Wanita [ EVIE TAMALA ]",
      "EVIE TAMALA",
      "NADA NADA CINTA",
      ["Female Key"],
    ],
  ],
  "Indonesian regional songs (KARAOKE NADA PRIA - Song - Artist)": [
    [
      ALENCI,
      "KARAOKE NADA WANITA - UMANG DI KALBU - Serunting Jaya",
      "Serunting Jaya",
      "UMANG DI KALBU",
      ["Female Key"],
    ],
    [
      ALENCI,
      "KARAOKE DANGDUT NADA WANITA TEMPO CEPAT - DERITA - Rhoma irama",
      "Rhoma irama",
      "DERITA",
      ["Female Key"],
    ],
    [
      ALENCI,
      "KARAOKE NADA WANITA LAGU JAMBI - MALANG BACINTO - Yogi Saputra",
      "Yogi Saputra",
      "MALANG BACINTO",
      ["Female Key"],
    ],
    [ALENCI, "KARAOKE LAGU DAERAH JAMBI - KASIH KA ADIK", null, "KASIH KA ADIK"],
    [
      ALENCI,
      "KARAOKE LAGU KERINCI - PURAJO DAK JADI - NADA WANITA",
      null,
      "PURAJO DAK JADI",
      ["Female Key"],
    ],
    [
      ALENCI,
      "KARAOKE DAERAH BENGKULU NADA WANITA - INDUI BATAON TAON - Nokawita",
      "Nokawita",
      "INDUI BATAON TAON",
      ["Female Key"],
    ],
    // A region in a song name is not a label.
    [
      ch("KRISNA MUSIK KARAOKE"),
      "GADIS MANIS KALIMANTAN  KARAOKE DANGDUT KOPLO NADA WANITA",
      null,
      "GADIS MANIS KALIMANTAN",
      ["Female Key"],
    ],
  ],
  "Indonesian words never touch other titles": [
    // "Nada" alone is a word ("nothing"); "Minus One" is a band outside brackets.
    [undefined, "Nada - Zoé (Karaoke Version)", null, "Nada - Zoé"],
    [undefined, "Minus One - Alter Ego (Karaoke)", null, "Minus One - Alter Ego"],
    [
      undefined,
      "Key West Intermezzo - John Mellencamp (Karaoke)",
      null,
      "Key West Intermezzo - John Mellencamp",
    ],
  ],
};

describe("parseTitle", () => {
  for (const [group, rows] of Object.entries(cases)) {
    describe(group, () => {
      it.each(rows)("%#: %s", (ctx, raw, artist, song, tags = []) => {
        const p = parseTitle(raw, ctx);
        expect({ artist: p.artist, song: p.song, versionTags: p.versionTags }).toEqual({
          artist,
          song,
          versionTags: tags,
        });
      });
    });
  }

  it("has at least 60 real titles in the table", () => {
    expect(Object.values(cases).flat().length).toBeGreaterThanOrEqual(60);
  });

  describe("language", () => {
    it("is Thai when the song or artist has Thai script", () => {
      expect(
        parseTitle("คาราโอเกะ ใจสั่งมา (Jai-Sung-Mah) - LOSO [ Original Karaoke ]", GMM).language,
      ).toBe("th");
    });
    it("trusts a Thai channel over its (often wrong) audio language", () => {
      // GMM labels this one "en"
      expect(
        parseTitle("คาราโอเกะ Cosplay (Cos-Play) - The Mousses [ Original Karaoke ]", {
          ...GMM,
          audioLanguage: "en",
        }).language,
      ).toBe("th");
    });
    it("uses the audio language for Latin titles", () => {
      expect(
        parseTitle("Amargura - Karol G | Versión Karaoke | KaraFun", {
          ...KARAFUN,
          audioLanguage: "es",
        }).language,
      ).toBe("other");
      expect(
        parseTitle("Semisonic - Closing Time (Karaoke Version)", {
          ...STINGRAY,
          audioLanguage: "en-US",
        }).language,
      ).toBe("en");
    });
    it("is Indonesian from the audio language ('id', 'id-ID', the old 'in', 'ind')", () => {
      for (const audioLanguage of ["id", "id-ID", "in", "IND"])
        expect(
          parseTitle("Dewa 19 – Lagu Cinta (Karaoke Version)", { audioLanguage }).language,
        ).toBe("id");
      // Not a prefix match: "inh" (Ingush) and "ia" are other languages.
      expect(parseTitle("Song - Artist (Karaoke)", { audioLanguage: "inh" }).language).toBe(
        "other",
      );
    });
    it("is Indonesian on an Indonesian channel, unless the audio language says otherwise", () => {
      expect(parseTitle("Peterpan - Di Balik Awan (Karaoke)", TANGGA).language).toBe("id");
      expect(
        parseTitle("Shania Twain – You’re Still The One (Karaoke Version)", {
          ...CAPLEO,
          audioLanguage: "en",
        }).language,
      ).toBe("en");
      // Thai script still wins.
      expect(parseTitle("คาราโอเกะ ฝากไว้ - เบิร์ด ธงไชย", { channelLanguage: "id" }).language).toBe(
        "th",
      );
    });
    it("falls back to script detection", () => {
      expect(parseTitle("Hello - Adele (Karaoke Version)").language).toBe("en");
      expect(parseTitle("아이유 - 좋은 날 (Karaoke Version)").language).toBe("other");
    });
  });

  it("never returns an empty song, even for a title that is all noise", () => {
    expect(parseTitle("Karaoke").song).toBe("Karaoke");
    expect(parseTitle("   ").song).toBe("");
    expect(parseTitle("#karaoke #คาราโอเกะ").song).not.toBe("");
  });
});

// Properties over every real title captured from the API (fixtures, Nov 2026).
describe("parseTitle over all captured titles", () => {
  const dir = join(__dirname, "__fixtures__");
  const titles: { raw: string; ctx: TitleContext }[] = [];
  for (const f of readdirSync(dir).filter((n) => n.startsWith("videos."))) {
    const body = JSON.parse(readFileSync(join(dir, f), "utf8")).body;
    for (const v of body.items ?? [])
      titles.push({
        raw: v.snippet.title,
        ctx: {
          channelId: v.snippet.channelId,
          channelTitle: v.snippet.channelTitle,
          audioLanguage: v.snippet.defaultAudioLanguage,
        },
      });
  }

  it("covers several hundred titles", () => {
    expect(titles.length).toBeGreaterThan(700);
  });

  it("always yields a non-empty song with no karaoke wording", () => {
    for (const { raw, ctx } of titles) {
      const p = parseTitle(raw, ctx);
      expect(p.song, raw).not.toBe("");
      expect(`${p.song} ${p.artist ?? ""}`, raw).not.toMatch(/\bkaraoke\b|คาราโอเกะ/i);
      expect(p.versionTags, raw).not.toContain("Karaoke");
    }
  });

  it("never invents text: every word of song and artist comes from the raw title", () => {
    const words = (s: string) =>
      s
        .normalize("NFKC")
        .toLowerCase()
        .split(/[\s\-–—|:•·,;/()[\]"“”'’!?.&+]+/)
        .filter(Boolean);
    for (const { raw, ctx } of titles) {
      const p = parseTitle(raw, ctx);
      const rawNorm = raw
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[​‌⁠﻿]/g, "");
      for (const w of [...words(p.song), ...words(p.artist ?? "")])
        expect(rawNorm, `${w} in ${raw}`).toContain(w);
    }
  });

  it("splits artist from song for nearly every song upload of the five seeded channels", () => {
    const seeded = new Set([
      "UCwTRjvjVge51X-ILJ4i22ew",
      "UCYi9TC1HC_U2kaRAK6I4FSQ",
      "UCbqcG1rdt9LMwOJN4PyGTKg",
      "UCHmKRqvKPYVx23RJ8uF6AtA",
      "UCAIl_wGwpNAe0YIgZvf66jg",
    ]);
    const mine = titles.filter((t) => seeded.has(t.ctx.channelId ?? ""));
    const split = mine.filter((t) => parseTitle(t.raw, t.ctx).artist !== null).length;
    expect(split / mine.length).toBeGreaterThan(0.9);
  });
});

describe("KaraokeOnVEVO", () => {
  const ch = { channelId: "UCQHthJbbEt6osR39NsST13g", channelTitle: "KaraokeOnVEVO" };
  it.each([
    ["Paula Abdul - Straight Up (Karaoke EZ Sing)", "Paula Abdul", "Straight Up", []],
    ["The Beatles - Paperback Writer (Backing Track)", "The Beatles", "Paperback Writer", []],
    ["Cher - If I Could Turn Back Time (Karaoke)", "Cher", "If I Could Turn Back Time", []],
    ["ABBA - Waterloo (Karaoke Vocal Guide)", "ABBA", "Waterloo", ["Guide Vocal"]],
  ])("%s", (raw, artist, song, tags) => {
    const p = parseTitle(raw, ch);
    expect([p.artist, p.song, p.versionTags]).toEqual([artist, song, tags]);
  });
});

describe("Indonesian channels (videos.indonesia.json: 50 latest uploads each, 30 Nov 2026)", () => {
  const PROFILED: Record<string, TitleContext> = Object.fromEntries(
    [CAPLEO, TANGGA, DUNIA, KASTIL, KEYBOARD, XG, PLAYER, ALENCI].map((c) => [c.channelId, c]),
  );
  const body = JSON.parse(
    readFileSync(join(__dirname, "__fixtures__", "videos.indonesia.json"), "utf8"),
  ).body;
  const uploads = (
    body.items as { snippet: { title: string; channelId: string; defaultAudioLanguage?: string } }[]
  ).map((v) => ({
    raw: v.snippet.title,
    ctx: { ...PROFILED[v.snippet.channelId], audioLanguage: v.snippet.defaultAudioLanguage },
  }));

  it("are all Indonesian, with no key or 'no vocal' wording left in song or artist", () => {
    expect(uploads).toHaveLength(400);
    for (const { raw, ctx } of uploads) {
      const p = parseTitle(raw, ctx);
      expect(p.language, raw).toBe("id");
      expect(`${p.song} | ${p.artist ?? ""}`, raw).not.toMatch(
        /\bnada\s+(?:pria|wanita|cowok|cewek)\b|\btanpa\s+vo[ck]al\b|\bno\s+vocal|\blagu\s+daerah\b/i,
      );
    }
  });

  it("split artist from song wherever the title names one", () => {
    // Musik Keyboard's "Song Karaoke Tanpa Vokal" uploads and some of ALENCI's name no artist.
    const named = uploads.filter(
      ({ raw }) =>
        !/^[^-|([]+karaoke tanpa vokal$/i.test(raw) && !/^karaoke[^-]*-[^-]+$/i.test(raw),
    );
    const split = named.filter(({ raw, ctx }) => parseTitle(raw, ctx).artist !== null);
    expect(split.length / named.length).toBeGreaterThan(0.9);
  });
});

// Older uploads of the five Indonesian channels, from the full catalogue (3,890 titles,
// 30 Nov 2026). Where nothing says which side is the artist, the title stays whole as the
// song (WAK UDIN, BLACK BROTHERS, Fauzana & Aprilian): no guess.
describe("Indonesian channels: every layout in the real catalogue", () => {
  it.each([
    [
      XG,
      "Karaoke Dawai Asmara (Rhoma Irama Ft Noerhalimah) VERSI DANGDUT KOPLO",
      "Rhoma Irama Ft Noerhalimah",
      "Dawai Asmara",
      [],
    ],
    [
      XG,
      "Dawai Asmara Karaoke Duet Dangdut (Rhoma Irama Ft Noerhalimah)",
      "Rhoma Irama Ft Noerhalimah",
      "Dawai Asmara",
      ["Duet"],
    ],
    [
      XG,
      "DENNY CAKNAN X NDX AKA - ROPANG - KARAOKE KOPLO NADA WANITA",
      "DENNY CAKNAN X NDX AKA",
      "ROPANG",
      ["Female Key"],
    ],
    [XG, "KERINDUAN KARAOKE DUET (VERSI RIDHO RHOMA)", null, "KERINDUAN", ["Duet"]],
    [
      XG,
      "PERPISAHAN KARAOKE NADA PRIA - CAMELIA MALIK (VERSI DANGDUT KOPLO",
      "CAMELIA MALIK",
      "PERPISAHAN",
      ["Male Key"],
    ],
    [
      XG,
      "Doel Sumbang & Nini Carlina - Rindu Aku Rindu Kamu KARAOKE KOPLO  COVER YAMAHA PSR S S775",
      "Doel Sumbang & Nini Carlina",
      "Rindu Aku Rindu Kamu",
      [],
    ],
    [
      XG,
      "CAMELIA MALIK - PERPISAHAN KARAOKE NADA WANITA (DANGDUT KOPLO)",
      "CAMELIA MALIK",
      "PERPISAHAN",
      ["Female Key"],
    ],
    [
      XG,
      "Mirnawati - Sebotol Minuman Karaoke Koplo (Nada Wanita)",
      "Mirnawati",
      "Sebotol Minuman",
      ["Female Key"],
    ],
    [
      XG,
      "SEBERKAS SINAR KARAOKE KOPLO  NADA CEWEK - NIKE ARDILLA",
      "NIKE ARDILLA",
      "SEBERKAS SINAR",
      ["Female Key"],
    ],
    [
      XG,
      "Ikan Dalam Kolam Karaoke Koplo (El CORONA) Nada Wanita",
      "El CORONA",
      "Ikan Dalam Kolam",
      ["Female Key"],
    ],
    [
      XG,
      "Kupu Kupu Malam Karaoke Pop Rock - Titiek Puspa (Nada Pria)",
      "Titiek Puspa",
      "Kupu Kupu Malam",
      ["Male Key"],
    ],
    [
      XG,
      "JANGAN SALAH MENILAIKU KARAOKE KOPLO - TAGOR PANGARIBUAN (NADA COWOK) Mungkin Kau Selalu Menduga",
      "TAGOR PANGARIBUAN",
      "JANGAN SALAH MENILAIKU",
      ["Male Key"],
    ],
    [
      XG,
      "IYA MAKASIH KARAOKE KOPLO  NADA CEWEK - MIQBAL GA (YENI INKA VERSION)",
      "MIQBAL GA",
      "IYA MAKASIH",
      ["Female Key"],
    ],
    [
      XG,
      "PECAH SERIBU KARAOKE KOPLO - NADA WANITA (TEMPO SLOW ENAK BUAT NYANYI)",
      null,
      "PECAH SERIBU",
      ["Female Key"],
    ],
    [XG, "GALA GALA KARAOKE  RHOMA IRAMA (YAMAHA PSR - S 775)", "RHOMA IRAMA", "GALA GALA", []],
    [
      XG,
      "ARIF - TAK SEDALAM INI (KARAOKE POP ORIGINAL) - Nada Pria",
      "ARIF",
      "TAK SEDALAM INI",
      ["Male Key"],
    ],
    [
      XG,
      "Buat Apa Susah - Koes Plus (Karaoke Koplo) Nada Wanita",
      "Koes Plus",
      "Buat Apa Susah",
      ["Female Key"],
    ],
    [
      XG,
      "ROMANTIKA KARAOKE DANGDUT KOPLO (NADA WANITA) RHOMA IRAMA",
      "RHOMA IRAMA",
      "ROMANTIKA",
      ["Female Key"],
    ],
    [
      XG,
      "DENNY CAKNAN - KARAOKE TITENI LAN ENTENI (NADA WANITA) - Cipt : Latif Nur Rohman",
      "DENNY CAKNAN",
      "TITENI LAN ENTENI",
      ["Female Key"],
    ],
    [
      XG,
      "KARAOKE KOPLO  Yeni Inka - Hati Siapa Tak Luka (YAMAHA PSR -S 775) Di Selat Malaka Di Ujung Sumatera",
      "Yeni Inka",
      "Hati Siapa Tak Luka",
      [],
    ],
    [
      XG,
      "Lesti - Tirani | KARAOKE KOPLO ROCK VERSION - (NADA WANITA)",
      "Lesti",
      "Tirani",
      ["Female Key"],
    ],
    [
      XG,
      "KU CARI JALAN TERBAIK - Pance F Pondaag | KARAOKE KOPLO (NADA PRIA)",
      "Pance F Pondaag",
      "KU CARI JALAN TERBAIK",
      ["Male Key"],
    ],
    [
      XG,
      "SEBUJUR BANGKAI KARAOKE KOPLO (VERSI TASYA ROSMALA) CIPT: H RHOMA IRAMA",
      null,
      "SEBUJUR BANGKAI",
      [],
    ],
    [
      XG,
      "Fauzana & Aprilian - Satu Rasa Satu Cinta KARAOKE KOPLO  (YAMAHA PSR - S 775)",
      null,
      "Fauzana & Aprilian - Satu Rasa Satu Cinta",
      [],
    ],
    [
      XG,
      "PAMER BOJO KARAOKE KOPLO NADA COWOK |XG KARAOKE  (YAMAHA PSR - S 775)",
      null,
      "PAMER BOJO",
      ["Male Key"],
    ],
    [
      XG,
      "Nella Kharisma Sayang 02 Karaoke Koplo (Yamaha Psr-S775)",
      null,
      "Nella Kharisma Sayang 02",
      [],
    ],
    [
      XG,
      "OPO ISEH ONO - DIKE SABRINA VERSION (Karoake Koplo Nada Cowok ) TIK TOK",
      null,
      "OPO ISEH ONO",
      ["Male Key"],
    ],
    [
      XG,
      "KUNCUNG KARAOKE COWOK - VERSI WOKO CHANNEL FT ADELLA (ORI:DIDI KEMPOT)",
      "DIDI KEMPOT",
      "KUNCUNG",
      [],
    ],
    [KEYBOARD, "Jejaka - Rita Sugiarto Karaoke Tanpa Vokal", "Rita Sugiarto", "Jejaka", []],
    [KEYBOARD, "Sayang (Wawes) Karaoke Tanpa Vokal", "Wawes", "Sayang", []],
    [KEYBOARD, "Muskurane (Koplo) Karaoke Tanpa Vokal", null, "Muskurane", []],
    [
      KEYBOARD,
      "Jangan Nget Ngetan - Remix Koplo Karaoke Tanpa Vokal",
      null,
      "Jangan Nget Ngetan",
      [],
    ],
    [KEYBOARD, "Bekas Pacar Karaoke - Cover PSR S950 Manual Style", null, "Bekas Pacar", []],
    [KEYBOARD, 'Lagi Syantik "Koplo" Karaoke Tanpa Vokal', null, "Lagi Syantik", []],
    [KEYBOARD, "Karaoke Sabda Cinta - Nada Pria Tanpa Vokal", null, "Sabda Cinta", []],
    [
      KEYBOARD,
      "Style Kenangan Pop Nostalgia - Gratis Download",
      null,
      "Style Kenangan Pop Nostalgia - Gratis Download",
      [],
    ],
    [
      KEYBOARD,
      "Dendam Kebencian - Nada Wanita ( ELVY SUKAESIH )",
      "ELVY SUKAESIH",
      "Dendam Kebencian",
      ["Female Key"],
    ],
    [
      ALENCI,
      "Lagu Daerah Jambi - WAK UDIN - MANCARI MAKAN - KARAOKE",
      null,
      "WAK UDIN - MANCARI MAKAN",
      [],
    ],
    [ALENCI, "Lagu Daerah Kerinci - Saiful SE - ANAK - KARAOKE", "Saiful SE", "ANAK", []],
    [ALENCI, "Lagu Daerah Jambi Kerinci - BEDENG TUJUH - KARAOKE", null, "BEDENG TUJUH", []],
    [ALENCI, "Lagu palembang SUMSEL  - OMBAI AKAS - KARAOKE", null, "OMBAI AKAS", []],
    [ALENCI, "Lagu Dangdut - Rita Sugiarto  - HITAM - KARAOKE", "Rita Sugiarto", "HITAM", []],
    [
      ALENCI,
      "DANGDUT -  LAUTAN CINTA - Imam S Arifin - KARAOKE",
      "Imam S Arifin",
      "LAUTAN CINTA",
      [],
    ],
    [
      ALENCI,
      "KARAOKE NADA WANITA - AYIK LUPAK (Santet Balabuh)  - WO IN",
      "WO IN",
      "AYIK LUPAK (Santet Balabuh)",
      ["Female Key"],
    ],
    [ALENCI, "Lagu Daerah Pagar alam - GADIS TEKUNGKUNG - KARAOKE", null, "GADIS TEKUNGKUNG", []],
    [ALENCI, "Lagu Daerah Kerinci - Jambi -TITUMPAH SAYANG - Karaoke", null, "TITUMPAH SAYANG", []],
    [ALENCI, "LAGU  MELAYU - BATANG HARI - JAMBI", null, "BATANG HARI - JAMBI", []],
    [
      ALENCI,
      "Lagu Daerah SUMSEL - TUNGGU TUBANG - KARAOKE - Versi Organ Tunggal",
      null,
      "TUNGGU TUBANG",
      [],
    ],
    [
      ALENCI,
      "Lagu Daerah jambi - DI PIKIR PIKIR - Ada Vokal",
      null,
      "DI PIKIR PIKIR",
      ["Guide Vocal"],
    ],
    [ALENCI, "ribu-ribu-karouke", null, "ribu-ribu", []],
    [
      ALENCI,
      "BLACK BROTHERS - PUTUS DITENGAH KERINDUAN - KARAOKE",
      null,
      "BLACK BROTHERS - PUTUS DITENGAH KERINDUAN",
      [],
    ],
    [ALENCI, "Lagu Daerah Bangko - Jambi- BASO BASI - Karaoke", null, "BASO BASI", []],
    [TANGGA, "Terlanjur Cinta - Rossa ft Pasha (Karaoke)", "Rossa ft Pasha", "Terlanjur Cinta", []],
    [
      TANGGA,
      "Waktu Yang Salah - Fiersa Besari (Tami Aulia Cover) KARAOKE",
      "Fiersa Besari",
      "Waktu Yang Salah",
      [],
    ],
    [TANGGA, "Luka Disini - UNGU (Karaoke)", "UNGU", "Luka Disini", []],
    [TANGGA, "Last Child - Sekuat Hatimu (Karaoke)", "Last Child", "Sekuat Hatimu", []],
    [
      CAPLEO,
      'Ari Lasso – Arti Cinta, "Lower Key" (Karaoke Version)',
      "Ari Lasso",
      "Arti Cinta",
      ["Lower Key"],
    ],
    [
      CAPLEO,
      "God Bless – Rumah Kita “Indonesian Voice” (Karaoke Version)",
      "God Bless",
      "Rumah Kita “Indonesian Voice”",
      [],
    ],
    [
      CAPLEO,
      'Exist – Buih Jadi Permadani "Lower Key on D minor" (Karaoke Version)',
      "Exist",
      "Buih Jadi Permadani",
      ["Lower Key"],
    ],
    [
      CAPLEO,
      'Maudy Ayunda - Kamu & Kenangan, "Ost. Habibie Ainun 3" (Karaoke Version)',
      "Maudy Ayunda",
      'Kamu & Kenangan, "Ost. Habibie Ainun 3"',
      [],
    ],
    [
      CAPLEO,
      "Lady Gaga, Bruno Mars – Die With A Smile (Karaoke Version)",
      "Lady Gaga, Bruno Mars",
      "Die With A Smile",
      [],
    ],
  ] as [TitleContext, string, string | null, string, string[]][])(
    "%#: %s",
    (ctx, raw, artist, song, tags) => {
      const p = parseTitle(raw, ctx);
      expect({ artist: p.artist, song: p.song, versionTags: p.versionTags }).toEqual({
        artist,
        song,
        versionTags: tags,
      });
    },
  );

  it("knows a singer by name only to choose a side, never to invent one", () => {
    // "Lesti - Tirani |": a known singer on the left; "Tak Ingin Usai - Keisya Levronka": no cue.
    expect(parseTitle("Keisya Levronka - Tak Ingin Usai KARAOKE KOPLO", XG).artist).toBeNull();
    expect(parseTitle("Lesti - Tirani | KARAOKE KOPLO", XG)).toMatchObject({
      artist: "Lesti",
      song: "Tirani",
    });
  });
});
