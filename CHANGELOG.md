# Changelog

All notable changes to Encore are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## 0.1.0 (2026-11-30)

The first public release.

### The party

- The TV page shows the video, the queue and a QR code; every phone that scans it is a remote. No app and no guest accounts (every device signs in anonymously).
- Search a bundled catalogue of about 45,000 karaoke songs (English, Thai and Indonesian) with a language filter; versions of the same song fold into one row, with your best-ranked channels first. Song lists and theme picks when nothing is typed.
- Paste a YouTube link to queue a song that isn't in the catalogue (works without a YouTube API key). With a key, "Search YouTube" looks on all of YouTube, capped per phone and per day.
- The queue: your own songs marked, remove your own, "You're up next", a 30-second warning and "You're up now!".
- Reactions (six emoji, floating beside the video on the TV), a five-star crowd score for each song, and "Report a problem" for a bad video.
- A song that can't play is skipped with a reason, and the singer's phone offers other versions.
- The TV survives reloads and dropped Wi-Fi ("Carry on the party"), can be re-paired from the host's phone, and warns when it is opened at a bare IP address, where YouTube refuses most karaoke videos.

### Hosting

- Become host by scanning the TV's host QR, or host from the TV computer itself. A wide console on laptops and tablets; a Host tab on phones.
- Pause, resume, restart and skip; reorder by dragging; play next; remove any song; lock the queue.
- Add a song for someone in the room (it becomes theirs) or under any typed name.
- Remove a guest, add or remove hosts, issue a new host code.
- End the night: a recap with awards (Crowd favourite, First on the mic, Most songs, Top-rated singer, Most reactions, Most-sung artist) on the TV and every phone.

### Themes

- Stage, Christmas and New Year, with their own colours, animations and synthesised party sounds (applause, stings, countdown ticks), and a "Party sounds" switch.
- Christmas: a carol round sung by "Everyone", and closing the night with a carol, after which the TV ends the night itself.
- New Year: a countdown clock, a midnight song kept back by the server until the moment, a held song before midnight, a full-screen 60-second countdown and a "Happy New Year" moment, then the party carries on.

### Admin area (`/admin`)

- Username and password sign-in, changed on the Account page or with `pnpm admin:password`; a default `admin` / `admin` only on request, only at home and only for the Account page.
- Library: search, preview, edit artist and song (edits are kept against later syncs), hide, re-parse, bulk actions, keyboard shortcuts.
- Song lists, including theme lists that replace a theme's built-in picks and carols. `pnpm worker --seed-theme-lists --apply` makes them from your catalogue.
- Duplicates, guests' reports (ban, dismiss, reopen), Add songs and Channels (with a YouTube key), Files, Playback check, Rooms (live and recent parties, end or delete one) and Status (quota, worker, catalogue, live rooms).
- With no YouTube key, the pages that need one say so.

### Catalogue and YouTube

- The catalogue ships in the repository (`data/encore-catalogue.ndjson.gz`) and is loaded with `pnpm worker --import-catalogue`, which needs no YouTube key, never deletes and is safe to repeat. `pnpm worker --export-catalogue` writes your own.
- With a YouTube Data API key: channel sync (resumable, quota-guarded), a nightly refresh of each channel's new uploads, re-checks of songs a TV reported failing, a rolling monthly re-check of the whole catalogue, and `pnpm worker --add-channel`.
- A karaoke title parser with per-channel patterns; `pnpm worker --reparse` re-runs it over the catalogue at no quota cost.
- A daily unit budget (`ENCORE_UNITS_BUDGET`) shared by the worker, the admin area and guests, with guests stopped at two thirds of it.

### Your own MP3+CDG files

- A library folder of `.mp3` + `.cdg` pairs and zips, scanned by the worker every 15 minutes or on request; artist and song read from file names; a safety valve against an unmounted folder.
- Files play only on screens you allow in Admin → Files, only on your home network, through short-lived signed links; strangers never see their titles.
- An in-house CD+G decoder and player, drawn sharp at a whole-number scale.

### Lighting (experimental)

- An optional bridge that drives Home Assistant lights from the party (room open, singer up, song playing, countdown, midnight), with per-light rate limits, no-flash mode by default, and the lights put back afterwards. Tested against a simulated Home Assistant only.

### Setup and operations

- `pnpm encore:setup`: guided first-time setup (checks, `.env.local`, Supabase checks, migrations, catalogue import, theme lists, admin password, build and start); `pnpm encore:setup --check` to check an install.
- Plain SQL migrations applied by `supabase/apply.sh`, each in one transaction and recorded the Supabase CLI's way, with a down file for each.
- A PM2 ecosystem file for the app, the worker and the optional bridge, and `pnpm deploy:local`: build into a spare folder, switch over only when the new app answers, roll back if it doesn't.
- Everything about your install is a setting: your home addresses (`ENCORE_KNOWN_HOSTS`), time zone (`ENCORE_TZ`), ports and bind address (`ENCORE_PROD_PORT`, `ENCORE_PORT`, `ENCORE_PROD_HOST`), the worker's PM2 name (`ENCORE_WORKER_NAME`) and lights that must never be touched (`deny` in `bridge/lights.json`).
