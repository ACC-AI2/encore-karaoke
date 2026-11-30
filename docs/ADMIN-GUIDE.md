# Encore — admin guide

The admin area (`/admin`) is where the song library is kept: which songs and channels are in it, how they are named, the song lists, guests' reports, your own karaoke files and the screens allowed to play them. Hosting a party never needs it; see `USER-GUIDE.md` for that.

The words in **bold** are the labels on the page.

## Signing in

- Open `/admin` at your Encore address, for example `http://192.168.1.50.nip.io:4001/admin`. The home page and the TV's start screen also have a small **Admin** link at the bottom (anyone who reaches the home page can see it; the admin area still needs the password).
- You are sent to **Encore admin**. Type the **Username** and **Password** and press **Sign in**.
- A session lasts 24 hours. **Sign out** is at the top right.
- The message never says whether the username or the password was wrong.
- Through a Cloudflare tunnel the admin area answers "not found" on purpose, unless `ENCORE_ADMIN_PUBLIC` is set. Leave it off ([SECURITY.md](../SECURITY.md)).
- Commands below are run on the computer running Encore, in the repository folder.

### The first time

- If you chose a password during `pnpm encore:setup`, sign in with it.
- If you didn't, the admin area stays off until you set one with `pnpm admin:password --prod` (below). Or allow the default sign-in for the production app by putting `ENCORE_ADMIN_ALLOW_DEFAULT=1` in `.env.production.local` (the production app reads that file; `pnpm dev` doesn't) and restarting it: it then accepts `admin` / `admin` until you choose your own. That only works at one of your home addresses with its port: the `NEXT_PUBLIC_APP_URL` address when it is http and plainly at home (such as the `http://192.168.1.50.nip.io:4001` the setup suggests; never an https, `localhost` or `.ts.net` address), or a name in `ENCORE_KNOWN_HOSTS`. With neither, the default sign-in is refused everywhere. From another name on the home network the page says which address to use. From the internet it is answered like any wrong password.
- Signed in with `admin` / `admin`, only the **Account** page opens, with a yellow notice; every other admin page sends you there. That session lasts an hour at most. Choose your own password (below) and the whole admin area opens.

### Changing the username or password

- Click **Account** at the top right.
- Type the **Current password** (`admin` the first time), the **New username** (1 to 32 characters; keep the same one if you only want a new password), the **New password** (at least 8 characters, and not `admin`), and the same again in **Repeat new password**. Press **Save username and password**.
- If something is wrong, nothing is saved and the box that needs fixing says why.
- When it is saved you stay signed in on this device; every other device and browser is signed out and needs the new password.
- If it was changed somewhere else at the same moment (another browser, or on the command line), nothing is saved and the page says so: reload and try again.
- A changed password works from any address the admin area allows, not just at home.

### Too many wrong tries

- Each browser that has signed in successfully before is remembered (for 180 days) and has its own count: ten wrong tries in five minutes, then it waits until the oldest try is five minutes old.
- Every other browser on the home network shares **one** count of ten per five minutes. If someone keeps guessing, that shared count stays full for as long as they keep going. Your own phone or laptop, if it has signed in before, is not affected.
- To clear every count at once, restart the app (`pm2 restart encore-prod` if you run it under PM2).
- Wrong **Current password** tries on the Account page count the same way.

### Forgot the password?

- **Set a new one directly:** `pnpm admin:password --prod` (it asks for the new password twice; add `--user <name>` to change the username too).
- **Or go back to admin / admin** (only where the server allows the default): `pnpm admin:password --prod --reset`, then sign in at home and choose a new password under **Account**.

Either way it counts at once (no restart) and signs every session out. This works even when the admin area can't be opened in a browser. `--prod` writes `~/.config/encore/admin-credentials.json`, the production server's default file; `--file <absolute path>` writes another one (`pnpm admin:password --help` lists the options). The **Account** page shows which file the server uses. It holds the username and a scrambled form of the password (a salted hash), never the password itself.

### If it says "Not available"

The admin area is switched off and the server log says why (`pm2 logs encore-prod --lines 50` under PM2; the first `[admin]` line after a start also says which sign-in file is in use and whether admin / admin is active). The causes:

- `ENCORE_ADMIN_SESSION_SECRET` is missing from `.env.local`, or shorter than 32 characters. Changing it signs every session out.
- The sign-in file is damaged (not readable, edited by hand, or replaced by a link). It never quietly falls back to `admin` / `admin`; run `pnpm admin:password --prod --reset` to start again, or set a password straight away with `pnpm admin:password --prod`.
- No password has been set on a server that doesn't allow admin / admin: `pnpm admin:password --prod`.

The bar at the top has the pages (**Library**, **Lists**, **Duplicates**, **Reports**, **Add songs**, **Channels**, **Files**, **Playback**, **Rooms**, **Status**), a badge on **Reports** when there are open reports, a meter of today's YouTube units (for example **1,234 / 9,000 units**), then **Account** and **Sign out**.

## The YouTube quota

This section matters only if you have added a YouTube API key ([SETUP.md](SETUP.md), "Adding a YouTube API key"). YouTube gives each key a daily allowance. The day is Pacific time: it resets at midnight in California, which is 08:00 UTC in winter (07:00 UTC in summer).

| Pool | Google's limit | Encore stops at | What uses it |
|---|---|---|---|
| Units | 10,000 a day | 9,000 (`ENCORE_UNITS_BUDGET`) | Listing a channel's uploads, looking up videos, resolving a channel: 1 unit per call of up to 50 videos |
| Live searches | 100 a day | 90 | Only guests' **Search YouTube** button |

What spends units, roughly:

| Job | Cost |
|---|---|
| Syncing a channel for the first time | About 2 units per 50 videos (a channel of 5,000 videos: about 200) |
| The nightly refresh | Usually 2 per channel |
| The nightly re-check of older songs | About 20, never more than 40 a night |
| Re-checking songs a TV reported failing | At most 200 a day |
| **Add songs** | 1 per 50 videos looked up; a playlist adds 1 per 50 items read |
| **Add channel** | 1 |
| **Sample first** | 5 |
| A guest pasting a link to a video Encore doesn't know | 1 (at most 30 a phone and 300 in all a day; after that a free lookup is used) |

Guests' actions stop at 6,000 units, so the worker and the admin area always keep the rest. **Search YouTube** is capped at 5 a phone a day. Your own karaoke files never touch YouTube.

**Status** shows both meters and when the day resets.

## Library

The whole catalogue, YouTube songs and your files alike.

![The Library page: a search box, channel, language and state filters, and a table of songs with how each YouTube title was read as artist and song, the channel, language, length, state and the Preview, Edit, Hide, Re-parse and YouTube actions](images/admin-library.png)

- **Search** artist, song or YouTube title. Narrow it with the channel, language and state lists. States: **Everything**, **Playable**, **Can't play**, **Hidden**, **Hand-edited**, **Under 1 min or over 15**, **Pasted by guests**.
- **Marks** on each row: **Playable**, **Can't play** (YouTube won't let Encore embed it), **File missing** (a file song the scanner can't find any more), **Hidden**, **Locked** (hand-edited), **N reports** (TVs reported it failing and the worker hasn't checked yet), **Added by hand**, **Pasted by a guest**.
- **Preview** plays it beside the list. **YouTube** opens it on YouTube; file songs say **File** instead.

### Curation

| Action | What it does |
|---|---|
| **Edit** | Change **Song**, **Artist**, **Version tags, comma separated**, **Language** and **Note (only you see it)**, then **Save**. Editing locks the row: syncs and re-parses never change those fields again |
| **Hide** / **Unhide** | Hidden songs leave search, song lists and the theme picks. The row stays, so a later sync can't bring it back. A hidden song already in a queue still plays |
| **Re-parse** | Reads artist and song again from the YouTube title (or, for a file, its file name) and unlocks the row |
| **Add to library** | Only on **Pasted by a guest** rows. A pasted link is in nobody's search but the guest who pasted it; this makes it searchable for everyone |

Tick rows to act on several: **Hide**, **Unhide**, **Language** with **Set language** (which also locks them), **Add to list…**, **Add pasted ones to library**, **Clear selection**.

Keys: `/` search, `j` `k` move, `e` edit, `p` preview, `h` hide or unhide, `x` select (shift for a range), `r` re-parse, `o` open on YouTube, `[` `]` page, `esc` close.

The parser can be re-run over the whole catalogue at no quota cost from the command line: `pnpm worker --reparse --dry-run` shows what would change, `pnpm worker --reparse` changes it. Locked rows and file songs are left alone.

## Add songs

For songs from channels Encore doesn't sync.

1. Paste YouTube links or video ids, one per line, or a playlist link (up to 500 lines, 5 playlists, 500 items a playlist, 1,000 videos).
2. The page counts them, says how many are **already in the library (no cost)**, and what the look-up will cost. Press **Look up on YouTube (N units)**, or **Show them (free)** when they are all known already.
3. The table says for each **Can Encore play it?**: **Yes, new**, **Already in the library**, **Already in the library, hidden**, **Can't be played in Encore: the owner has switched off embedding**, **Not available: deleted, private or still processing**, **A live stream or premiere, not a song yet**. Fix song and artist names in the table if you like.
4. Tick the ones to keep and press **Add N songs**. They are marked **Added by hand** and are searchable at once.

## Channels

Each channel with its language, sync state and how many of its videos are **Playable** and **Usable** (playable, song length, not hidden). The heading says: a channel is worth keeping when most of its videos are usable.

**Add a channel:** paste a channel link or `@handle`, pick its language, tick **Star (ranked first in search)** and **Sync all its videos** as wanted.

- **Sample first (5 units)** reads the newest 100 uploads and says how many are song length and how many Encore can play. Use it before adding a big channel: some well-known karaoke channels (KaraFun and Sing King, for example) block embedding on almost every video, so Encore can't play them.
- **Add channel (1 unit)** saves it. The page never syncs itself; the worker does, in the background.

On each row:

| Button | What it does |
|---|---|
| **Star** / **Unstar** | Starred channels rank first in search. Starring and syncing are separate: a channel can be searchable without being ranked first |
| **Sync it** | Asks the worker to read every video. Shown for a channel that isn't synced |
| **Retry sync** | After a failed sync |
| **Stop syncing…** then **Stop syncing** (or **Keep**) | The worker stops looking for new uploads; the channel's videos stay in the library |

**My karaoke files** is the built-in channel for your own files. It can be starred, never synced: the library scanner fills it, not YouTube.

From the command line, `pnpm worker --add-channel <url|@handle|UC…> [--no-star] [--language en|th|id|other]` does the same as **Add channel**, and `pnpm worker --status` lists every channel's sync state and today's units without calling YouTube.

## Duplicates

Songs with more than one playable version (same artist and song once karaoke words are ignored), most copies first. **Preview** any version; **Keep this one** hides the others. Unhide them from the Library any time.

## Lists

Song lists are what guests and hosts see under **Song lists** on the add screen when nothing is typed.

- **New list**, type a title, **Create**. It starts as a **Draft** (only you see it).
- On the list's page:
  - **Title**, **Theme**, **Published**, **Description (guests see it)**, then **Save details**.
  - **Add songs** searches the library (tick **Playable only** to hide what can't play), tick songs, **Add N songs**. At most 500 songs a list.
  - Reorder with **↑**, **↓** and **Top** (or the arrow keys on a row); **Remove** takes a song out.
- On the lists page: the order (arrows) is the order phones show; **Delete** (then **Delete list**) removes a list but never its songs.
- A list only reaches phones when it is **Published** and has at least one playable song. The **Songs** column says how many are playable; a list with none warns **Nothing in it can play yet: guests will see it empty.**

### Theme lists

Give a list a **Theme** (Stage, Christmas or New Year) and two things follow:

1. Rooms wearing that theme show the list first, highlighted.
2. It replaces the theme's built-in picks: **Picks for Christmas** on the phones, and the carols the host is offered for the **Carol round** and the closing carol, come from the first published, non-empty list tagged Christmas. With no such list, the theme's own built-in song ids are used.

Three theme lists, **Christmas**, **New Year** and **Stage**, are made from your catalogue by `pnpm worker --seed-theme-lists --apply` (`pnpm encore:setup` runs it after importing the catalogue; without `--apply` it only prints its picks). Running it again changes nothing unless the catalogue changed. Once you edit a seeded list (rename, reorder, add, remove, unpublish, rewrite the description) it is yours and the seed leaves it alone. The seed writes a short line as the description ("Songs for the Christmas theme.") followed by its marker, `(seed …)`, which is how it knows the list is still its own. Phones and the host never show the marker; it shows here in the admin only. Writing your own description makes the list yours.

**Status** warns under **Theme picks missing from the catalogue** when a theme's built-in picks aren't playable and no theme list covers them.

## Reports

What guests and hosts reported with **Report a problem**, most-reported first. Tabs: **Open**, **Dismissed**, **Banned**, **All**.

Each video shows its reasons (**Wrong song**, **Advert**, **Didn't play**, **Bad sound or lyrics**, **Not karaoke**, **Other**) with counts, and the latest notes.

| Action | What it does |
|---|---|
| **Ban** | Hides the video (as **Hide** in the Library) and moves its reports to Banned. Songs already in a queue still play |
| **Dismiss** | Keeps the video; its reports move to Dismissed |
| **Reopen** | Puts dismissed or banned reports back to Open. It does not unhide the video |

Tick several videos to act on them together. A report never changes the library by itself. Reports are separate from the TV's automatic failure reports, which the worker checks with YouTube.

## Files

Your own MP3+CDG karaoke files. How to name and add them, for hosts, is in `USER-GUIDE.md`, section 9.

- **Library folder**: the folder this server reads (`~/encore-library` unless `ENCORE_LIBRARY_DIR` says otherwise; [SETUP.md](SETUP.md), "Your own MP3+CDG files"). **Rescan now** asks the worker for a scan; it starts within about a minute and the page keeps itself up to date. The worker also scans by itself every 15 minutes.
- **Files**: **playable**, **missing**, **with errors**, **in all**.
- **Recent scans**: **When**, **Status** (**Waiting for the worker**, **Scanning**, **Done**, **Failed**, **Stopped**), **Took**, **New**, **Changed**, **Unchanged**, **Missing**, **Restored**, **Problems**, **Cache** (space used by unpacked zips). "part way, resumes" means the worker stopped mid-scan and carries on from there.
- If a scan has been silent for over 5 minutes the page says the worker may have stopped.
- **Problems in the last scan**, grouped, each with what to do. Problems never stop a scan.
- **How file names were read**: the first new or changed songs, as artist, song and tags. If they come out the wrong way round, set `ENCORE_LIBRARY_ORDER` (`artist-first` or `song-first`) on the server, or **Edit** them in the Library.

### The safety valve

If a full scan finds more than a quarter of the known files gone (and at least five), it marks nothing missing and the page says **The library folder looks empty or unmounted**. If the folder can't be opened at all: **The library folder couldn't be opened**. Either way every song stays as it was. Check the disk or the folder, then **Rescan now**.

A song whose file has gone is turned off (**File missing** in the Library), never deleted; it comes back when the file does. Moving or renaming a file keeps the song (a song is known by its lyrics file's content, not its name), and so do its edits, list places and history.

### Screens allowed to play your files

Your files only play on screens listed here, and only on the home network. Allow a screen from its own browser:

1. On the TV computer, open the TV page once at the address used for parties (for example `http://192.168.1.50.nip.io:4001/tv`).
2. Open `/admin/files` in that browser and sign in.
3. **Name this screen**, then **Allow this screen**. Then **Sign out of admin** if others use that computer.

The page tells you whether the screen you are on is allowed. **Allowed screens** lists them all; **Remove** (then **Yes, remove**) takes one off. Its file songs waiting in a queue are then skipped; a song already playing finishes.

A screen is one browser at one address: the same computer at another address, or after its browser data is cleared, is a new screen.

### From the command line

| Command | What it does |
|---|---|
| `pnpm worker --scan-library --dry-run` | A scan that writes nothing; prints what it found and how it read the names |
| `pnpm worker --scan-library` | One real scan now (or leaves it to the worker if one is running) |
| `pnpm worker --prune-library-cache --dry-run`, then without `--dry-run` | Deletes unpacked zips nothing uses any more. Never automatic |

## Playback

**Playback on this device** checks the browser you are in. Open it on the TV computer.

- **What decides whether songs play here**: **Address** (a number address is a fault, with a button to reopen by name), **Keeping the screen awake**, **Starting songs with sound**, **YouTube Premium (no ads)**. Each is **Fine**, **Needs a fix** or **Can't tell**.
- **Playback check**: the same check as **Check playback** on the TV start screen. Sign in to YouTube with the Premium account, play test videos, answer whether an ad played. The answer is saved in that browser for that address. See `USER-GUIDE.md`, section 10.

## Rooms

Every party that hasn't ended, the people in it and its songs.

![The Rooms page: totals of active rooms, people and songs waiting, and one active room with its code, theme, Playing state, the song playing and its singer, people, songs waiting and sung, a paired TV, when it was made, and the End party and Delete actions](images/admin-rooms.png)

The page refreshes itself every 15 seconds while the tab is open (untick **Every 15 s** to stop it; it also waits while you are confirming something), and **Refresh** reloads it at once.

- **Totals**: active rooms, the people in them (hosts and guests, not the TV, not guests the host removed) and the songs waiting.
- **Active**: newest activity first. Code, theme, state (**In the lobby**, **Playing**, **Paused**, **Open, nothing playing**, or **Idle**: quiet for 12 hours, ended at the worker's next hourly sweep; **Locked** when the host has closed the queue to guests), what's playing (song, singer, roughly how far in: counted from when the song started, so a pause or restart isn't taken off), people, songs waiting, songs sung, whether a TV has been paired (Encore doesn't record whether it's connected right now), when it was made and the last activity.
- **Ended in the last 7 days** (folded): code, theme, when it ended, songs sung, people.
- Click a code for the room's page: the people (TV, hosts, guests, with when they joined; removed guests marked), the waiting songs in play order (singer, who added them, **Midnight song**, **Closing carol** and **Everyone sings** marked), and the history (**Sung**, **Skipped**, **Couldn't play**, **Taken off the list**) with the crowd score and how many rated it. "Last change" is when that person's details last changed, not when they were last seen.

Two actions, each asks first and names the room:

- **End party…**: the same as the host's End. The song playing counts as sung, the waiting songs stay for the recap, and the phones and the TV show the end-of-party screen. It can't be undone.
- **Delete…**: removes the room for good, with its people, songs, reactions and crowd scores (the database deletes them along with the room). Song reports and TV failure reports stay, without the room. A live room is ended first and deleted about 3 seconds later, so the phones and the TV get the end-of-party screen. A phone that opens the party afterwards sees "No party with that code"; a TV still showing it sees "This party has been closed".

Not here: removing one person or one waiting song. Those stay on the host's phone (the database only lets the room's host do them).

### Checking it by hand

Parties on the in-browser mock (`NEXT_PUBLIC_ROOM_CLIENT=mock`) never reach the database, so this page only shows parties run against Supabase.

1. On the TV page (`/tv`) make a room; join it from a phone; add two songs; start the party.
2. **Rooms**: the room is there, **Playing**, 1 person, the song and singer, 1 waiting, TV **Paired**. The totals match. Wait 15 s: **As of** moves on by itself.
3. Open the room: the TV, the host and the guest are listed; the waiting song shows who added it; nothing in history yet.
4. **End party…** → **End party CODE**: within a few seconds the phone and the TV show the end-of-party screen; the room moves to **Ended in the last 7 days** with 1 song sung.
5. Make a second room, join from a phone, then **Delete…** → **Delete CODE** while it's live: the phone and the TV show the end-of-party screen, the room is gone from both lists, and reloading the phone says "No party with that code".
6. **Delete…** the ended room from step 4: it disappears from the ended list.
7. Sign out, open `/admin/rooms`: you land on the sign-in page.

## Status

- **YouTube quota today**: units and live searches, with the quota day and when it resets.
- **Sync worker**: whether the worker is running, its last log line, the last library scan and the last sync progress saved. The page looks for the worker's PM2 process (`encore-worker`, or `ENCORE_WORKER_NAME`) on this computer:
  - **Running under PM2**, with its process id.
  - **Registered with PM2 but not running**: nothing syncs or re-checks until you start it again.
  - **Not running: there is no encore-worker process in PM2 on this computer**: PM2 is used here, but the worker was never started; the page gives the command.
  - **Worker status unknown: not run under PM2 on this computer**: PM2 isn't used here (for example you run `pnpm worker` in a terminal). Check it where it runs; the last catalogue write on this page shows whether it is working.
- **Catalogue**: videos, hidden, hand-edited, added by hand, and library files.
- **Live rooms**: code, theme, state, people, songs waiting, started, last activity. **End room…** then **End it for everyone** ends a party from here (for a room left open by mistake). More on the **Rooms** page.
- **Theme picks missing from the catalogue**: see Lists.

## What the worker does by itself

The worker (`worker/main.ts`: `pnpm worker`, or under PM2 as `encore-worker`) runs these on its own. It needs `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Without `YOUTUBE_API_KEY` (optional) it still scans the library (when the folder exists) and ends idle rooms, and says once in its log that channel sync is off; channel sync, the nightly refresh and both re-checks need the key.

| Job | When | What |
|---|---|---|
| Channel sync | Checks every minute (every 2 s while a sync has more pages) | Reads every upload of a channel waiting to sync, 50 at a time, and saves its place after every page, so a restart or a quota stop resumes there |
| Nightly refresh | Once a night, after 04:00 local time (`ENCORE_TZ`, default the server's time zone) | Reads each synced channel's newest page and stops at the first video it already has |
| Failure re-checks | Every pass | Asks YouTube about videos a TV reported failing. A video YouTube says is gone or blocks embedding is turned off; one checked in the last 24 hours, or hidden, isn't asked again. At most 200 units a day |
| Rolling re-check | Once a quota day, between 02:00 and 08:00 local time, when the sync has nothing waiting | Re-checks the thirtieth of the YouTube catalogue checked longest ago, so every song is seen about once a month. A video missing twice in a row is turned off; an answer that leaves out most of a batch isn't believed. At most 40 units |
| Library scans | Every 15 minutes, and within a minute of **Rescan now** | Finds new, changed and gone files. Unchanged files cost a glance, not a read. A scan cut short by a restart resumes |
| Idle-room sweep | Every hour | Ends rooms with no activity for 12 hours |

At 9,000 units it pauses YouTube work until the quota day resets; the same if Google says the quota is used up. If YouTube refuses the key, it waits 30 minutes and tries again. It never sends a file song to YouTube.

`pnpm worker --once` runs one pass and exits; `pnpm worker --check` loads everything without touching the network. A manual run and the PM2 worker never spend units at the same time.

## Catalogue export and import

The YouTube part of the catalogue can travel as one file, so a new install has songs on day one **without a YouTube API key**. Encore ships one: `data/encore-catalogue.ndjson.gz` (about 45,000 songs in English, Thai and Indonesian), which `pnpm encore:setup` imports. From the command line (the Supabase secret is all either needs; neither calls YouTube):

```bash
pnpm worker --export-catalogue ~/encore-export/my-catalogue.ndjson.gz   # reads only
pnpm worker --import-catalogue data/encore-catalogue.ndjson.gz --dry-run  # what would change; writes nothing
pnpm worker --import-catalogue data/encore-catalogue.ndjson.gz            # then: pnpm worker --seed-theme-lists --apply
```

**The file** (`encore-catalogue`, version 1) is gzip NDJSON: a header line (format, version, export date, counts by language), then one line per channel, then one per video, in a fixed order, so two exports of the same catalogue on the same day are identical. It carries dates, not times of day (only each video's own upload time is exact). The fields and rules are in `src/lib/youtube/catalogue-transfer.ts`. About 3.1 MB for 45,000 songs.

**What is in it:** the channels the catalogue syncs (title, handle, picture, language, starred, kids-safe, and "synced as of" for each), and every YouTube song that plays, isn't hidden, and wasn't missing at the last re-check: video id, channel, title, artist, song, version tags, length, language, published and last-checked dates, source. Your fixes to artist and song names travel (they are improvements).
**What never is:** your own karaoke files and their channel, songs pasted by guests, hidden or dead songs, the hidden / hand-edited flags and notes, rooms, people, queues, scores, reactions, reports, usage, screens and your song lists. Theme lists are made again after an import with `--seed-theme-lists --apply`, which needs no key.

**Importing is safe to repeat.** It never deletes. A channel already here stays exactly as it is (its star, title and sync). A song already here is updated only when you haven't touched it (not hand-edited, hidden or added by hand) and the file saw it on a later day than this install last checked it; otherwise it's kept. Identical songs are left alone, so a second import changes nothing. Each line is checked on its own: a bad line is reported with its number and skipped (the exit code is then 2); a file of another format or a newer version is refused before anything is written. A file cut short stops with an error; what was written stays, and running it again finishes the job.

**Channels land "synced as of the export"**, so nothing tries a full sync. With no key nothing syncs at all; once a key is set, the worker's first nightly refresh reads only what each channel uploaded since the export date (usually a couple of units a channel). The five starting channels count as untouched until their first sync starts, and the import marks them synced too.

**Without a YouTube API key**, an install with an imported catalogue can: search and play every imported song, queue, theme lists, the TV, phones, host and admin curation, your own karaoke files, and songs added by pasting a YouTube link (looked up without a key). It can't: add or sync channels, refresh them, look up links or playlists in **Add songs**, re-check songs that stop playing (a song that fails on a TV is still skipped in that party), or search all of YouTube from a phone (the phone then says it isn't set up and offers the link box). **Add songs**, **Channels** and **Status** say so at the top.
