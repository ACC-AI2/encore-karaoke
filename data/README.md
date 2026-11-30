# The bundled song catalogue

`encore-catalogue.ndjson.gz` is a ready-made list of YouTube karaoke videos, so a new install has songs on day one **without a YouTube API key**. `pnpm encore:setup` loads it into your database; you can also load it yourself:

```bash
pnpm worker --import-catalogue data/encore-catalogue.ndjson.gz [--dry-run]
pnpm worker --seed-theme-lists --apply      # then build the theme song lists from it
```

The import adds what is missing and never deletes. Running it again changes nothing, and it never touches a song you have hidden, locked or added by hand.

## What is in it

Format `encore-catalogue`, version 1: gzip-compressed NDJSON (one JSON object per line, UTF-8). Line 1 is a header with the format, version, export date and counts; then one line per channel; then one line per video. The fields are defined, with zod schemas, in [`src/lib/youtube/catalogue-transfer.ts`](../src/lib/youtube/catalogue-transfer.ts).

Exported on **30 November 2026**. 3.1 MB.

| Language   | Videos     |
| ---------- | ---------- |
| English    | 32,083     |
| Thai       | 9,391      |
| Indonesian | 3,889      |
| Other      | 80         |
| **Total**  | **45,443** |

From 12 karaoke channels: KaraokeOnVEVO (17,372), Zoom Karaoke Official (10,631), GMM Karaoke (9,310), Stingray Karaoke (3,467), ALENCI Chanel (1,190), XG KARAOKE MUSIC (1,142), Musik Keyboard Karaoke (803), KaraFun Karaoke (480), Tangga Music Studio (390), Capleo Music (365), Sing King (212), Sonar Karaoke Thailand (81).

Each video line holds the public YouTube video id, its title as published, the artist and song read from that title, the length, the language, a thumbnail address and the date it was last seen playable. Apart from each video's own upload time, the file carries dates, not times of day. Only videos that were embeddable and not hidden when exported are in it. There is nothing about any party, room, guest, rating, report or person, and no notes.

## Please note

- This is a list of **public YouTube video ids and titles from third-party karaoke channels**. Encore doesn't host or copy any video: the TV plays them with YouTube's own embedded player.
- Videos can disappear, or stop allowing embedding, at any time. Encore skips a video that won't play and lets guests report it. With a YouTube API key, the worker also re-checks the catalogue and turns off videos that are gone.
- You are responsible for using YouTube in line with [YouTube's Terms of Service](https://www.youtube.com/t/terms) and the channels' own terms.

## Keeping it fresh

With a YouTube API key (`YOUTUBE_API_KEY` in `.env.local`), the worker (`pnpm worker`, or PM2's `encore-worker`) keeps syncing the channels and adds new uploads by itself. You don't need a newer copy of this file.

To make a new copy from a database that has a fuller or newer catalogue (this reads only; it never changes the database):

```bash
pnpm worker --export-catalogue data/encore-catalogue.ndjson.gz
```

Then update the date and the counts above. The worker prints them when it finishes.
