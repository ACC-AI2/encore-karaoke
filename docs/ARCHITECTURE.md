# Encore — architecture

How Encore is put together, for anyone changing it: what runs where, the decisions behind it and why, the routes, the data model, the room contract and the limits that keep untrusted clients in check. How to install it is in [SETUP.md](SETUP.md); every database function is in [supabase/README.md](../supabase/README.md).

Built: the party core (rooms, QR join, search, queue, TV playback, host controls), the Stage, Christmas and New Year themes with their specials, reactions, crowd score, awards and recap, the admin area, your own MP3+CDG files, and the optional lighting bridge. Not built: household members with sign-in, favourites, personal playlists, fair rotation and duets; the schema leaves room for them.

## Shape

```
 phones (/join, /room, /host)          TV (/tv)
        │  RPC + Realtime                 │  RPC + Realtime + YouTube IFrame player
        │                                 │  CD+G player: POST /api/media/ticket, GET /media/…
        └──────────────┬──────────────────┘
                       ▼
                 Supabase (Postgres, Realtime, anonymous Auth)
                       ▲                         ▲
     worker (pnpm worker, PM2 encore-worker)  lighting bridge (pnpm bridge, optional)
     syncs channels from YouTube,             follows the household's party (read only),
     re-checks, scans the library folder,     drives Home Assistant
     ends idle rooms
     Next.js /api/*: live-search fallback, link resolve, media tickets; /admin
```

- Phones never talk to the TV. Every action is a Postgres function call; every screen redraws from the same rows.
- One Next.js app (App Router, TypeScript strict, Tailwind v4, pnpm). One Supabase project.
- The worker and the lighting bridge are separate small Node processes in `worker/` and `bridge/`. Nothing in the party depends on either being up.

## Decisions

| # | Decision | Why |
|---|---|---|
| 1 | **Every device signs in anonymously** (Supabase anonymous auth). `auth.uid()` is the device identity. | No login for guests, yet row-level security still has a real user to check. A refresh or dropped connection keeps the same identity. Household members, if they are ever added, can upgrade the same user, so nothing is reworked. The identity lives in the browser's storage for that address: the same computer at another address is another device. |
| 2 | **All writes go through Postgres functions** (`security definer` RPCs). Tables have no insert/update/delete policies for clients. | Rules such as "guests remove only their own songs" and "only the TV advances the queue" live in one place and are testable in SQL. |
| 3 | **Reads are direct selects under RLS**, limited to rooms the caller has joined. Live updates use Realtime `postgres_changes` filtered by `room_id`. Every screen refetches a full snapshot (`room_snapshot`) on subscribe, reconnect and tab focus. | The snapshot-then-stream pattern is what makes the queue survive refreshes and bad Wi-Fi. |
| 4 | **The TV is the only player and the only device that advances the queue.** `advance_queue` takes the item the TV believes is current, so a double call is a no-op. | One source of truth for "what is playing"; skips from the host are just a state change the TV obeys. |
| 5 | **Keys live on your own server, not in Supabase Edge Functions**: the worker and Next.js route handlers (live-search fallback, link resolve, media tickets). | The keys never reach a browser, and everything runs and is tested on one machine, with no Docker and no local Edge Functions. |
| 6 | **Search is our own catalogue.** Phones call a Postgres function, `search_catalogue`, directly: full-text plus trigram over artist, song and raw title, starred channels ranked first. YouTube is called only when someone taps "Search YouTube", once per query, and those results are saved into the catalogue. "Paste a YouTube link" (keyless oEmbed past a daily cap) also adds a single video, searchable only by the curator's choice. | Instant, unlimited, karaoke-only results; the 100-a-day search bucket is barely touched. One round trip from phone to Postgres keeps search under half a second. |
| 6a | **The worker is a small Node process in `worker/`, under PM2**, sharing `src/lib/`. Starring or syncing a channel (Admin → Channels, or `pnpm worker --add-channel`) inserts a `sync_state` row; the worker picks it up, pages the uploads playlist, enriches in batches of 50, parses titles, and saves its page token after every page so it resumes after a crash or a quota stop. Its other jobs are listed under "Worker". Every call is counted in `api_usage`; the worker pauses for the day at `ENCORE_UNITS_BUDGET` (9,000 units). | Resumable and quota-safe by construction. It runs beside the app on the same machine, and the app works without it. |
| 6b | **Title parsing is a pure, tested function** (`parseTitle(raw, channel) → { artist, song, versionTags, language }`), with per-channel patterns and a safe fallback of "song = cleaned raw title". The raw title is always kept and always searched. File names go through the same function after `parseFileName` strips disc and track ids. | Channels format titles differently, and a wrong split must never hide a song. Re-parsing the whole catalogue costs no quota. |
| 6c | **Thai search leans on trigram matching; full-text uses the `simple` configuration.** | Postgres has no Thai word-breaking, so stemmed full-text search would miss. Supabase's default collation supports it (checks in `supabase/README.md`). |
| 7 | **Themes are config objects validated by zod**, in `src/themes/`. A theme names its palette, background animation, interstitial, sounds, featured songs, special feature and light palette. Animations are registered components referenced by key; sounds are synthesised with WebAudio, no files. | "Themes are data, not code" without building a theme editor now. Moving configs into the `themes` table for custom themes later changes the loader only. |
| 7a | **A theme's songs come from the curator's theme list.** The room client's `getSongs(theme.featured)` prefers the first published, non-empty song list tagged with that theme; the featured ids in the config are the fallback. The carol round uses the same list. `pnpm worker --seed-theme-lists` makes those lists from your catalogue and never touches one a curator has edited. | The configs' ids are a fallback; the curator keeps the lists in step with the catalogue without a release. |
| 8 | **Nothing is drawn over a playing YouTube video.** Queue, reactions and theme art sit beside it; interstitials replace it between songs; the New Year countdown covers the stage only while the song is paused. This is YouTube's embed rule; the CD+G player is ours, but it follows the same layout. | YouTube's embed rules. |
| 9 | **Household columns exist from day one, with a single seeded household.** | Leaves room for several households in one database later, at almost no cost. |
| 10 | **SQL is tested with PGlite** (Postgres compiled to WASM) and an embedded Postgres 17 in vitest, with a stub `auth` schema. Playwright end-to-end tests run TV, host and guest browser contexts against the dev server on the in-browser mock. `pnpm test:integration` runs the Supabase client against a real project; it is opt-in. | The tests need no Docker and no local Supabase stack. |
| 11 | **The household's own MP3+CDG files are catalogue rows** (`source = 'library'`, channel `encore-library`, "My karaoke files") whose id is `file:` plus 16 base32 characters of the CDG's SHA-256. | One song model for search, queue, lists, reports and the recap. The id comes from the lyrics' content, so moving or renaming a file keeps its song, and the same CDG loose and zipped is one song. |
| 12 | **Files play only on trusted screens, on the home network.** A screen is one browser's anonymous user, allowed from that browser in Admin → Files (`trusted_tv_devices`). The media routes also refuse any request not addressed to one of the home host names you list, or carrying Cloudflare's headers. | Anyone can create a room and be its TV, so "the room's TV" proves nothing. The household's files must never be served to the internet. Fail closed: a host not on the list is refused. |
| 13 | **Media URLs carry a short-lived signed token**, not the session. `POST /api/media/ticket` (the TV's bearer token; `media_item_for_tv` decides) returns `/media/<token>/audio` and `/media/<token>/cdg`, valid 30 minutes, signed with `ENCORE_MEDIA_SECRET`. | An `<audio>` element can't send an Authorization header. A token names one song, not a path, and expires inside a long song's retry. |
| 14 | **Our own CD+G decoder and player** (`src/lib/cdg/`, `src/components/tv/cdg-player.tsx`), drawn at the largest whole-number scale. | The library we tried first (`cdgraphics` 7.0.0) lost pixels and threw on some packets (`src/lib/cdg/decoder.test.ts` keeps those cases). Ours skips junk packets as real discs need, keeps a keyframe every 10 seconds so seeking and restart are cheap, and integer scaling keeps the 288 × 192 picture sharp (4× at 1080p). |
| 15 | **Special songs are stamped by the server.** `queue_items.special` (`everyone`, `closing_carol`, `midnight`) is set only when the host or TV passes it to `add_to_queue`; the server names the carol's singer. Nothing infers a special from a name. | A guest typing "Everyone" must not end the night or move to midnight. |
| 15a | **The server keeps the midnight song back** (migration 0016). `start_next` passes over `special = 'midnight'` items unless the tv's `advance_queue(..., p_allow_midnight_song)` allows it; with only midnight songs waiting the room goes idle. `skip_song` never starts one. The TV decides when to allow it (`midnightSongAllowed` in `src/themes/midnight.ts`): from three minutes before midnight on 31 December under the New Year theme (it then holds the song paused until after the moment), and at any time when the theme isn't New Year or the day isn't 31 December. | Moving the song out of the way from the TV failed when it was the only song waiting, and raced a start from idle. The server is the one place every start goes through; the TV only knows the time. Allowing it whenever midnight can't come means a marked song is never stranded. |
| 16 | **Host keys rotate.** `rotate_host_key` ("New host code"), `demote_host` (the TV demotes any host; a host may only step down, not as the last host) and the TV removing a host all change the key and stamp `rooms.host_key_rotated_at`; the TV re-reads the key when the stamp moves, so its host QR follows. Keys travel in the URL fragment and are stripped after use. | The reusable host QR was the weak point once a link could reach the wrong people. |

## Routes

| Route | Device | Purpose |
|---|---|---|
| `/` | any | Landing: start a party on this screen, or enter a code |
| `/tv` | TV | Pick a theme, create the room; playback check; whether this screen may play the household's files |
| `/tv/[code]` | TV | Lobby (guest QR, host QR), player, reactions lane, queue rail, interstitials, midnight screens, recap. `#key=` re-pairs a TV (`claim_tv`) |
| `/join`, `/join/[code]` | phone | Enter code, name, avatar; then on to `/room/[code]` |
| `/room/[code]` | guest | Search, add, queue, my turn, react, rate, report |
| `/host/[code]` | host | Everything a guest has, plus the host panel; the wide console on a laptop or iPad. `#key=` claims host from the TV's host QR |
| `/admin/login`, `/admin` and `/admin/{lists,lists/[id],duplicates,reports,add,channels,files,playback,rooms,rooms/[id],status,account}` | owner | The library keeper's area ([ADMIN-GUIDE.md](ADMIN-GUIDE.md)). Username and password session; 404 through a Cloudflare tunnel |
| `/api/search/youtube` | server | Live-search fallback; saves results to the catalogue, counts quota |
| `/api/songs/resolve` | server | YouTube link or video ID to a catalogue row |
| `/api/media/ticket` | server | POST: the TV's short-lived URLs for the library song playing now |
| `/api/media/screen` | server | GET: is this browser a trusted screen, may this network fetch media |
| `/media/[token]/[kind]` | TV | GET or HEAD: a library song's `audio` (MP3) or `cdg`, with byte ranges. Home network only |

Starring and syncing channels is in Admin → Channels (owner only), not open to a room's host: a host is whoever scanned a QR code.

## Roles

| Role | Who | Can |
|---|---|---|
| `tv` | The device that created the room (or re-paired with the host key) | Advance the queue, report playback errors, get media tickets (on a trusted screen), demote any host, remove a host, everything a host can |
| `host` | A device that claimed with the host key | Skip, pause, restart, reorder, remove any song, lock, change theme, queue for someone in the room or under any name, queue specials, remove guests, rotate the host key, step down, end the room |
| `guest` | Anyone who joined by QR or code | Add songs (unless locked), remove own songs and songs queued for them, react, rate others' songs, report a song |

## Data model

Features not built yet (members, favourites, playlists) would add tables; these are shaped so they need no rework. Full column lists are in the migrations; access rules in `supabase/README.md`.

| Table | Key columns |
|---|---|
| `households` | `id`, `name`, `settings jsonb`, `default_theme` |
| `rooms` | `id`, `code` (4 letters, unique among live rooms, no lookalike letters), `household_id`, `theme_id`, `status` (`lobby`, `open`, `ended`), `locked`, `current_item_id`, `playback` (`idle`, `playing`, `paused`), `restart_nonce`, `host_key_rotated_at`, `last_activity_at`, `created_by`, timestamps |
| `room_secrets` | `room_id`, `host_key`. No client access at all |
| `participants` | `id`, `room_id`, `user_id` (auth uid), `display_name`, `avatar`, `colour`, `role`, `joined_at`, `removed_at` (the row stays for history; the device can't rejoin); unique on (`room_id`, `user_id`) |
| `channels` | `channel_id` (pk), `title`, `handle`, `language`, `thumbnail_url`, `starred` (ranking only; a `sync_state` row is what makes a channel sync), `kids_safe`, `household_id`. `encore-library` is built in and can never sync |
| `video_failure_reports` | `id`, `video_id`, `room_id`, `reported_by`, `reported_at`, `checked_at`. Service only |
| `room_code_misses` | Failed code and host-key attempts per device, for the rate limit. Service only |
| `catalogue_videos` | `video_id` (pk; a YouTube id or `file:…`), `channel_id`, `raw_title`, `artist`, `song`, `version_tags[]`, `duration_seconds`, `language`, `embeddable`, `thumbnail_url`, `source` (`sync`, `search`, `link`, `manual`, `library`), `published_at`, `last_checked`, `recheck_missing_since`, curator-owned `hidden`, `locked`, `note`; generated `search_vector`; GIN indexes for full-text and trigram |
| `sync_state` | `channel_id`, `uploads_playlist_id`, `next_page_token`, `status` (`pending`, `syncing`, `synced`, `error`), `videos_seen`, `last_full_sync`, `last_refresh`, `last_error` |
| `songs` | A view over `catalogue_videos` where `embeddable` and not hidden, so queue, favourites and playlists refer to one thing |
| `queue_items` | `id`, `room_id`, `video_id`, `participant_id` (who added it), `singer_name`, `singer_participant_id` (the participant it was queued for, if any: they get the turn, may remove it, can't rate it), `special` (`everyone`, `closing_carol`, `midnight`, server-stamped), `position` (numeric, fractional for cheap reorder), `status` (`queued`, `playing`, `done`, `skipped`, `failed`, `removed`), `started_at`, `ended_at`, `crowd_score` (numeric(2,1)) and `rating_count` (a broadcast trigger and cache; snapshots compute both from `song_ratings`) |
| `reactions` | `id`, `room_id`, `participant_id`, `item_id` (playing when sent), `emoji` (the fixed six), `created_at`. Inserted only by `send_reaction`; in Realtime; rows older than 2 minutes are swept |
| `queue_item_reactions` | `item_id`, `emoji`, `count`: per-song totals, bumped by `send_reaction`, kept after the sweep. Snapshots give finished items `reactionCounts`. Service only |
| `song_ratings` | `item_id`, `participant_id` (primary key together), `score` 1-5. Written only by `rate_song`; no client access |
| `rating_events` | One row per accepted rating change, for the rate limit and the room's broadcast ceiling. Service only |
| `song_reports` | `video_id`, `user_id` (one per device per video), `room_id`, `reason`, `note` (up to 200), `state` (`open`, `dismissed`, `actioned`), timestamps. Written only by `report_song`; resolved by the admin |
| `song_lists` | `id`, `household_id`, `title`, `description`, `theme_id` (featured first in rooms wearing that theme, and the theme's picks), `published`, `position`, timestamps. Made in the admin area; no client access |
| `song_list_items` | `list_id`, `video_id` (both cascade on delete), `position`; at most 500 per list |
| `library_files` | One row per pair or zip on disk: `path` (unique), `container` (`pair`, `zip`), `audio_path`, `cdg_path`, sizes, `mtime`, `cdg_sha256`, `video_id`, `duration_seconds`, `status` (`ok`, `missing`, `error`), `error`, `missing_since`, `last_seen_at`. Service only |
| `library_scans` | `requested_by`, `status` (`requested`, `running`, `done`, `failed`, `aborted`), `summary jsonb` (counts, problems, the first parsed names), `cursor`, `heartbeat_at`, `claimed_by`. At most one requested and one running; the row is the scan's lock. Service only |
| `trusted_tv_devices` | `user_id` (a browser's anonymous user), `label`, `created_by`, `revoked_at`. Service only |
| `search_fallbacks` | `query_norm`, `language`, `video_ids[]`, `fetched_at`: live searches already paid for, never repeated |
| `api_usage`, `api_user_usage` | The daily unit and search log (Pacific quota day) and per-device daily counters: the quota guard |

### RPCs

`search_catalogue(query, language, limit)`, `get_songs(ids)`, `create_room(theme)`, `peek_room(code)`, `join_room(code, name, avatar, colour)`, `claim_host(code, key, …)`, `claim_tv(code, key)`, `get_membership(code)`, `room_snapshot(room)`, `get_host_key(room)`, `rotate_host_key(room)`, `demote_host(room, participant)`, `get_song_lists(room)`, `get_song_list(list)`, `add_to_queue(room, video, singer_name?, singer_participant_id?, special?)`, `remove_queue_item(item)`, `remove_participant(room, participant)`, `move_queue_item(item, before_item)`, `set_playback(room, state)`, `restart_song(room)`, `skip_song(room, expected?)`, `advance_queue(room, expected_item, outcome, allow_midnight_song?)`, `set_locked(room, locked)`, `set_theme(room, theme)`, `open_room(room)`, `end_room(room)`, `send_reaction(room, emoji)`, `rate_song(item, score)`, `report_song(room, video, reason, note?)`.

Each checks the caller's role itself and raises a named error the UI can show. Server routes check membership with the service-role `is_live_participant(user)`, never their own query; the media ticket route asks `media_item_for_tv(user, item)`. The admin pages and the worker use service-role `admin_*` and `library_*` functions. Full list: `supabase/README.md`.

### The room contract

`src/lib/room/types.ts`. UI code uses only this; the mock and the Supabase client both implement it, so a change here changes both.

- `RoomClient`: `createRoom`, `joinRoom`, `claimHost`, `claimTv`, `getMembership`, `open(code, listener)` (snapshot, connection state, errors, and reactions for the TV), `peekRoom`, `getSongs`, `getSongLists`, `getSongList`, `searchCatalogue`, `searchYouTube`, `resolveLink`.
- `RoomActions` (from `open`): `addToQueue(videoId, { singerName?, singerParticipantId?, special? })`, `removeFromQueue`, `reportSong`, `react`, `rateSong`, `moveInQueue`, `setPlayback`, `restartSong`, `skipSong(expected?)`, `setLocked`, `setTheme`, `openRoom`, `endRoom`, `removeParticipant`, `rotateHostKey`, `demoteHost`, `getHostKey`, `advanceQueue(expectedItemId, outcome, { allowMidnightSong? })` (the TV only; the midnight song starts only with the flag, decision 15a; the TV sets it only when a midnight song is waiting, and the Supabase client sends `p_allow_midnight_song` only when true), `getMedia(itemId)` (library songs, the TV only).
- `RoomSnapshot`: `room` (with `hostKeyRotatedAt`), `me`, `participants`, `queue`, `history` (latest 100). `QueueItem` carries `song`, `singerName`, `singerParticipantId`, `special`, `startedAt`, `finishedAt`, `crowdScore`, `ratingCount`, `myRating`, `ratingOpen` (the server's rule for this caller) and, once finished, `reactionCounts`.
- `Song.source` is `sync`, `search`, `link`, `manual` or `library`. Errors are `RoomError` with a `RoomErrorCode`, including `tv_not_trusted` and `media_unavailable` for files.

`getRoomClient()` (`src/lib/room/index.ts`) returns the in-browser mock when `NEXT_PUBLIC_ROOM_CLIENT=mock`, or in development without Supabase settings; otherwise the Supabase client. A production build without Supabase settings refuses to run on the mock and says so.

## Abuse limits

The app may sit on a public URL and anyone can sign in anonymously, so every client is treated as untrusted.

- **No client function changes shared catalogue state.** A room's `tv` is just whoever created the room. Playback failures are reports; the worker decides.
- **Room codes are short, so guessing is rate-limited**: 10 wrong codes or host keys per device in 10 minutes, then `too_many_attempts`. Supabase's own per-IP limit on anonymous sign-ins stops an attacker minting fresh identities to get around it. Host keys are at least 128 bits.
- **Room creation is capped** per device (`too_many_rooms`, 20 a day), and a new room ends that device's earlier ones.
- **Routes that spend YouTube quota require a participant of a live room** and are capped per device per day: 5 live searches, 30 key-backed link resolves (then keyless oEmbed, also capped). Live search stops globally at 90 of the day's 100; guest routes stop at 6,000 units.
- **Clients cannot query the catalogue tables directly.** Search is a function, open only to participants of a live room, with bounded input. Library songs are left out for anyone who isn't in a live room whose TV is a trusted screen, so a stranger never sees the household's titles.
- **A room holds at most 50 people and 200 waiting songs; a guest at most 10 waiting** (`room_full`, `queue_full`).
- **Reactions: 4 per participant in any 2 seconds, and 20 per room in any second** (`too_fast`), counted from `reactions` rows, open rooms only. They update no published row, and rows older than 2 minutes are swept. Only the TV listens; phones show their own tap locally.
- **Ratings: one per participant per song, at most 3 changes per participant in any 3 seconds** (`too_fast`, that caller only), only within the rating window, never your own song (as adder or as the participant it was queued for) or the tv's (`rating_closed`). Over a room's broadcast ceiling (10 updates in 2 seconds) a vote is stored without a broadcast and shows on the next snapshot. Nothing at room level ever refuses a vote.
- **Song reports: one per device per video, 20 new videos per device per 24 hours** (`too_many_reports`). A report never changes the library; only the curator hides a video. Not in Realtime.
- **Media: 60 tickets per user an hour; at most 32 open streams per server and 6 per token**; a stalled reader is closed after 30 seconds. A file over 60 MiB (audio) or 20 MiB (CDG) is refused (413), and the TV's CD+G player stops reading past 20 MiB (`src/lib/library/limits.ts`).
- **Realtime volume is the limit to watch** (Supabase Free: 100 messages a second, 200 concurrent connections, 2 million messages included; every Postgres change costs one message per listening client). With only the TV listening, reactions cost at most 20 messages a second per room. Ratings reach every screen and the broadcast ceiling caps them at 5 updates a second.
- **Rooms expire.** A room idle for 12 hours counts as ended, which frees its code; the worker ends such rooms hourly (`admin_sweep_idle_rooms`).
- **Removing a song is a status change (`removed`), not a delete**, because Realtime cannot filter or access-check delete events.
- **The TV role can be re-claimed with the host key** (`claim_tv`), for TV browsers that wipe storage on power-off.
- **A host can remove a guest** (`remove_participant`); the TV can also remove a host. Their waiting songs (and songs queued for them) go, their ratings on songs still open are withdrawn, and that identity can no longer rejoin, read the room, search or spend quota. It is per anonymous identity: clearing browser storage mints a new one. Locking the room stops their adds.
- **Names given now are checked**: 1 to 30 characters, something visible, no control, hidden or bidi characters; guests can't take the carol or midnight marker names. Stored names are never re-checked.
- Not built: a CAPTCHA on anonymous sign-in. Supabase supports one, if strangers ever find a public URL.

## Playback loop (TV)

1. One click on "Start the party" (or "Carry on the party" after a reload) unlocks sound for the browser session.
2. The TV watches `rooms.current_item_id`, `playback` and `restart_nonce`, and drives the player to match: the YouTube IFrame player, or for a library song the CD+G player (an `<audio>` element plus a canvas drawn in step with its clock).
3. Before each song: the interstitial (next singer, theme animation, the last song's score and reactions) for 8 seconds, with the theme's sting. On video end: `advance_queue(..., 'done')`, applause, then the next interstitial.
4. On player error (removed, embedding refused, a file that won't load, a watchdog timeout): a card for 5 seconds saying why and naming the next song, and `advance_queue(..., 'failed')`, which marks the item `failed` and files a `video_failure_reports` row. The worker re-checks reported YouTube videos and only then sets `embeddable = false`; library songs are checked by the scanner instead. Until checked, that room cannot re-queue the video. After two YouTube refusals in a row at a number address, the TV explains the address problem.
5. Empty queue: idle screen with the QR code and room code; the next song starts the moment one is added.
6. Christmas: when a `closing_carol` has been sung (`done`), the TV ends the room itself. One that failed or was skipped leaves the room open; the TV and the host's phone say so (`missedClosingCarol` in `src/themes/specials.ts`), and the host picks another carol or ends the night.
7. New Year (`src/themes/midnight.ts` and `src/components/tv/use-midnight.ts`, from the TV's own clock; `useTvLoop` wires it to the playback loop): on 31 December the server keeps the midnight song back (decision 15a) and the queue plays around it; idle with only the midnight song reads "Saved for midnight". From 3 minutes before midnight the TV moves it to the front and allows it; it becomes current and is held paused, as is a song that wouldn't finish in time; the last 60 seconds are a full-screen countdown (a playing song is paused); 30 seconds of "Happy New Year"; then the TV resumes what it paused, resending every 3 seconds until the room shows it playing (then it never fights a host's pause). The TV's midnight memory is kept in localStorage per room and New Year, so a reload after midnight still resumes. Resumes wait for the sound click; the countdown screens don't. A host changing the theme away from New Year during the window releases the hold. The hook ticks every 30 seconds until five minutes before midnight, then four times a second until just after the moment.
8. The TV asks for a screen wake lock (only granted on HTTPS). A failed `advance_queue` for a finished song is retried with backoff, then every 30 seconds for as long as that item is still current in an open room, and at once when the connection is live again. Starting from idle is retried the same way.

## Library (your own MP3+CDG files)

- **The folder** is `ENCORE_LIBRARY_DIR` (default `~/encore-library`), read only. Zips unpack into `ENCORE_LIBRARY_CACHE` (default `~/.cache/encore/library`), never inside the library.
- **The scanner** (`src/lib/library/`, run by the worker every 15 minutes and on request) walks one directory at a time in a fixed order, so a scan can resume from its cursor. It pairs `.mp3` and `.cdg` by name (Unicode NFC, case-insensitive), takes each `.zip` holding exactly one pair, skips symlinks, dotfiles and partial downloads, and leaves files modified in the last minute alone. Unchanged files (path, size, mtime) cost a `stat`. New or changed ones are hashed, their MP3 duration read and their names parsed. One bad file is a problem in the scan's report, never a failed scan.
- **The safety valve**: only a scan that walked the whole library marks files missing, and never more than a quarter of the known files (at least five); beyond that it marks nothing and reports the folder as looking unmounted. A missing folder is "not available". A song with no `ok` file is turned off, never deleted; it comes back with its file. Every scan ends by reconciling `embeddable` with "has an ok file".
- **Playing**: the TV asks `POST /api/media/ticket`; `media_item_for_tv` requires the room's TV, a trusted screen, an open room, the item playing now, and a library song with an `ok` file. The URLs stream the files with byte ranges, resolved with `realpath` inside their root and opened without following links.
- **Network gate** (`src/lib/library/media-network.ts`): the request's `Host` (with its port) must be one of the media hosts, with no Cloudflare headers, and not the https public name. The media hosts are `ENCORE_MEDIA_HOSTS` when set; otherwise they are derived, never guessed: every name in `ENCORE_KNOWN_HOSTS` (`src/lib/known-hosts.ts`) and its address, on the production and dev ports (`ENCORE_PROD_PORT`, default 4003; `ENCORE_PORT`, default 4001), plus `NEXT_PUBLIC_APP_URL`'s exact host and port when it is http and plainly a home address (a private IPv4, a nip.io or sslip.io name for one, a `.local`, `.lan`, `.home.arpa` or `.internal` name, or a one-word name). An https, public-looking, `localhost` or `.ts.net` app URL adds nothing (Tailscale Funnel can put `.ts.net` names on the internet; list them in `ENCORE_KNOWN_HOSTS` to use them). Nothing configured means no media hosts: files don't play. Never `localhost` by default: a reverse proxy that rewrites `Host` to its upstream would pass. The first admin sign-in (`src/lib/admin/origin.ts`) uses the same list, entries with a port only. `ENCORE_MEDIA_ALLOW_INTERNET=1` lifts the gate for media; it should stay off.
- **YouTube first**: in a song's versions, a playable YouTube version comes before a file, and a file before a YouTube version that failed here or this phone reported. Replacement offers follow the same order and always include the file when there is one.

## Worker

`worker/main.ts` under PM2 as `encore-worker`; plain Node 24, no build step (`worker/register.mjs`). One loop, a pass a minute:

| Job | Schedule |
|---|---|
| Channel full syncs | Whenever a `sync_state` row waits; 2-second passes while pages remain |
| Nightly refresh | After 04:00 in the household time zone (`ENCORE_TZ`, default the server's): each channel's newest page, stopping at the first known video |
| Failure re-checks | Every pass; videos checked in the last 24 hours or hidden are stamped without asking; at most 200 units a day |
| Rolling re-check | Once per Pacific quota day, 02:00 to 08:00 local time, when the sync is idle: the thirtieth of the YouTube catalogue checked longest ago (about 20 units, at most 40). Off only when missing two nights running; a mostly-empty answer is not believed |
| Library scans | Every 15 minutes, a requested one within a minute; resumes after a restart; under its own lock (the `library_scans` row) |
| Idle-room sweep | Hourly, `admin_sweep_idle_rooms` |

A cross-process lock means the PM2 worker and a manual `pnpm worker --once` never spend units at the same time. Without a YouTube key the loop still scans the library and sweeps rooms. One-shot commands: `--once`, `--status`, `--check`, `--add-channel`, `--reparse [--dry-run]`, `--scan-library [--dry-run]`, `--prune-library-cache [--dry-run]`, `--seed-theme-lists [--apply]`, `--export-catalogue <file>`, `--import-catalogue <file> [--dry-run]`. The catalogue file format and the import rules are in `src/lib/youtube/catalogue-transfer.ts`.

## Code layout

```
src/app/                 routes above
src/lib/env.ts           validated public env; env.server.ts holds server-only values
src/lib/supabase/        browser + server (service-role) clients
src/lib/room/types.ts    the room contract (RoomClient, RoomSnapshot, RoomActions)
src/lib/room/            mock client (in-browser), Supabase client, useRoom(), name rules, song groups
src/lib/youtube/         Data API client, channel sync, rolling re-check, title parser, oEmbed, budget, route handlers
src/lib/library/         scanner, file-name parser, zip reader, ids, media routes, network gate, tokens, trusted screens
src/lib/cdg/             CD+G decoder and integer-scale layout
src/lib/admin/           admin session, guard, server actions, imports, theme-list seed, idle sweep
src/lib/lighting/        the bridge's logic: cues, plans, rate-limited engine, Home Assistant client, roles
worker/                  the worker process (PM2 encore-worker)
bridge/                  the lighting bridge process (PM2 encore-bridge) and its roles template
src/themes/              theme schema, configs, animations, sounds, specials, midnight logic
src/components/          shared UI; tv/, phone/, host/, admin/, reactions/, recap/, playback-check/
supabase/migrations/     SQL, the schema's source of truth; rollbacks/ beside it
supabase/tests/          PGlite and embedded-Postgres tests for RLS and RPCs
e2e/                     Playwright
```

UI code talks to `src/lib/room/` only, never to Supabase directly. That boundary is what lets screens be built and tested against the mock.

## Lighting (optional, experimental)

Everything goes through Home Assistant (`ENCORE_HA_URL`); the bridge never talks to light hardware directly. The bridge (`bridge/main.ts`, PM2 `encore-bridge`) reads room and queue changes with the service key (it never writes), follows one room, maps it to cues (`room_open`, `singer_up`, `song_playing`, `song_ends`, `idle`, `countdown`, `midnight`, `house_lights`) and calls Home Assistant's `light.*` and `scene.*` services by role (`backlight`, `room`, `accent`, `member`, `leave_alone`) from `bridge/lights.json` (template: `bridge/lights.example.json`).

- **Only the household's party drives the lights**: a live room whose TV is a trusted screen; open before lobby, newest first (`ENCORE_LIGHTS_ROOMS=any` is for testing only).
- **Only listed lights are ever called**, and lights in the roles file's `deny` list never are: the parser refuses a denied light with any role but `leave_alone`, the gate checks every call, and a scene or group that includes a denied light is refused. Before the first command it reads what every listed scene and group switches (it refuses one that switches an unlisted or denied light, or doesn't say), and saves the lights' "before" state to put back when the night ends or the bridge stops. A light unavailable then is left alone all night.
- **Rate limits per light** (`max_per_minute`, `min_interval_seconds`). A slow, cloud-controlled light can be limited to a few commands a minute; it then changes between songs only, and a TV backlight can be handed back to its own mode during songs (`during_song`). No-flash mode is on by default; with it off, at most 3 flashes a second.
- Bridge down means no lights and nothing else. Status: tested against a simulated Home Assistant only, not on real lights.
