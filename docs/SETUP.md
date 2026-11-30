# Setting up Encore

This guide takes you from nothing to a karaoke night: a free Supabase project, the code, the guided setup, the address your TV will use, and keeping it running. Later sections cover the optional extras (a YouTube API key, your own MP3+CDG files, lights) and what to do when something goes wrong.

You don't need to be a developer, but you will type commands into a terminal. Copy them exactly. Commands are run in the folder you cloned Encore into, unless a step says otherwise.

## Contents

1. [What you need](#1-what-you-need)
2. [Create the Supabase project](#2-create-the-supabase-project)
3. [Get the code](#3-get-the-code)
4. [Run the guided setup](#4-run-the-guided-setup)
5. [Choosing the address](#5-choosing-the-address)
6. [The same by hand](#6-the-same-by-hand)
7. [Keeping it running](#7-keeping-it-running)
8. [Updating](#8-updating)
9. [Putting it on the internet](#9-putting-it-on-the-internet)
10. [Adding a YouTube API key](#10-adding-a-youtube-api-key)
11. [Adding channels](#11-adding-channels)
12. [Exporting your own catalogue](#12-exporting-your-own-catalogue)
13. [Your own MP3+CDG files](#13-your-own-mp3cdg-files)
14. [Lighting bridge (optional, experimental)](#14-lighting-bridge-optional-experimental)
15. [Backups](#15-backups)
16. [Troubleshooting](#16-troubleshooting)
17. [Uninstalling](#17-uninstalling)

## 1. What you need

- **A computer that stays on during parties**, on your home network. It runs Encore; it can also be the computer plugged into the TV, but doesn't have to be. Encore is developed and tested on Linux. macOS should work; on Windows, use WSL.
- **On that computer:**
  - [Node.js](https://nodejs.org/) 24 or newer.
  - pnpm. With Node 24 run `corepack enable` once; if your Node has no `corepack` command, run `npm install -g pnpm@12.21.0` instead.
  - git.
  - `psql`, the PostgreSQL command-line client, and `python3`. The script that sets up the database uses both. To install `psql`: `sudo apt install postgresql-client` (Debian, Ubuntu), `sudo dnf install postgresql` (Fedora), `brew install libpq && brew link --force libpq` (macOS).
- **A free [Supabase](https://supabase.com/) account.** Supabase hosts the database and keeps every screen in step. The free plan is enough for a household.
- **A computer for the TV with Chrome**: a laptop on HDMI is the safest, or a computer casting a Chrome tab to the TV. See [USER-GUIDE.md](USER-GUIDE.md), "What you need".
- **Phones** for the guests, on the same Wi-Fi.
- **Optional: a YouTube Data API key.** Not needed to start: Encore ships with a catalogue of about 45,000 karaoke songs. A key lets it keep adding songs (section 10).

## 2. Create the Supabase project

Use a **new, empty project** for Encore. The guided setup refuses a database that already has other tables in it.

1. Sign in at [supabase.com](https://supabase.com/dashboard) and press **New project**.
2. Pick your organization, type a name (for example `encore`), and set a **database password**. Use the **Generate a password** button, or choose one of letters and digits only (other characters must be URL-encoded in the connection string later). **Save the password somewhere safe**: you need it in a minute, and Supabase won't show it again.
3. Pick the region closest to you and press **Create new project**. It takes a minute or two.

### Turn on anonymous sign-ins (required)

Every phone and TV signs in to Supabase anonymously; without this, nothing works.

1. In the project, open **Authentication** → **Sign In / Providers**.
2. Turn on **Allow anonymous sign-ins** and press **Save changes**.
3. On the same page, leave **Allow new users to sign up** on (the default): turning it off also stops anonymous sign-ins.

### Lower the anonymous sign-in rate limit (recommended)

1. Open **Authentication** → **Rate Limits**.
2. Set the limit for **anonymous sign-ins** (per hour, per IP address) to between 30 and 50, and save.

Room codes are four letters, and Encore limits wrong guesses per device; this limit stops someone creating new "devices" to keep guessing. Keep it above the number of phones at a party: all phones on your Wi-Fi share one public IP address.

Leave everything else as it is (in particular, **Data API** → exposed schemas stays `public` only).

### The four values you will need

Keep the dashboard open; the setup asks for these. Supabase rearranges its dashboard from time to time, so if a menu has moved, look for the same names.

| Value | Where in the dashboard | Looks like |
|---|---|---|
| **Project URL** | **Project Settings** → **Data API** (also under the **Connect** button at the top) | `https://<project-ref>.supabase.co` |
| **Publishable key** | **Project Settings** → **API Keys** → **Publishable key** | `sb_publishable_...` |
| **Secret key** | **Project Settings** → **API Keys** → **Secret keys** (press the eye icon to reveal, then copy) | `sb_secret_...` |
| **Connection string** | The **Connect** button at the top → **Connection String** → Type **URI**, Method **Session pooler** | `postgresql://postgres.<project-ref>:[YOUR-PASSWORD]@aws-0-<region>.pooler.supabase.com:5432/postgres` |

- In the connection string, replace `[YOUR-PASSWORD]` (brackets included) with the database password from step 2.
- Use the **session pooler** string (port 5432), not the transaction pooler (port 6543). The direct connection string only works where your network has IPv6.
- The **secret key** and the **connection string** are full-access credentials. Never paste them into a chat, an issue or a commit. The publishable key is safe to expose: row-level security protects the data.
- If the **API Keys** page only shows legacy `anon` and `service_role` keys, create the new publishable and secret keys on that page.

## 3. Get the code

```bash
git clone https://github.com/ACC-AI2/encore-karaoke.git
cd encore-karaoke
corepack enable
pnpm install
```

## 4. Run the guided setup

```bash
pnpm encore:setup
```

(The script is named `encore:setup` because pnpm has a built-in command called `setup` that does something else.)

It walks you through everything below, says what it did at each step, and skips whatever is already done, so you can run it again at any time. Nothing it asks for is ever printed back.

1. **Checks** Node 24 or newer, pnpm, `psql`, `python3`, and that the dependencies are installed (it offers to run `pnpm install`).
2. **Creates `.env.local`** from `.env.example` if there isn't one (readable only by you; an existing file is never overwritten), then asks for each value that is still missing:
   - the Supabase **Project URL**, **publishable key**, **secret key** (typed hidden) and **connection string** (typed hidden) from section 2;
   - the **port** Encore listens on (any free one; default 4001) and the **address** phones, QR codes and the TV will use (`NEXT_PUBLIC_APP_URL`; the default is your computer's network address as a nip.io name, for example `http://192.168.1.50.nip.io:4001`; see section 5). It also writes `ENCORE_PROD_PORT` with the same port;
   - the **time zone** (`ENCORE_TZ`; default: this computer's);
   - a **YouTube API key** (optional; press Enter to skip; section 10).

   It generates the two signing secrets (`ENCORE_ADMIN_SESSION_SECRET`, `ENCORE_MEDIA_SECRET`) itself.
3. **Checks Supabase**: the keys work, anonymous sign-ins (and new sign-ups) are on, the connection string reaches the same project, and the database is empty or already Encore's. It stops with what to fix if not, and changes nothing.
4. **Sets up the database**: applies the migrations with `supabase/apply.sh`.
5. **Loads the songs**: imports the bundled catalogue (`data/encore-catalogue.ndjson.gz`, about 45,000 songs; a minute or two) and makes the Christmas, New Year and Stage song lists from it. No YouTube key needed.
6. **Sets the admin sign-in** for the admin area (`/admin`, where you manage songs, lists and parties): it asks for a username (default `admin`) and a password, twice. If you skip it, the admin area stays off until you run `pnpm admin:password --prod`, or until you put `ENCORE_ADMIN_ALLOW_DEFAULT=1` in `.env.production.local`, which lets `admin` / `admin` in from your home addresses (section 5) just long enough to choose a password on the Account page. See [SECURITY.md](../SECURITY.md).
7. **Builds** the app if you say yes (a few minutes), shows the two ways to run it (section 7), and ends with the address to open on the TV.

To check an install later without changing anything:

```bash
pnpm encore:setup --check
```

It reports what is configured and what is missing. `pnpm encore:setup --help` lists every option. For a scripted install, `pnpm encore:setup --yes` never asks: it takes each value from the environment (the names in `.env.example`) or from flags (`--port`, `--app-url`, `--env-file`, `--build` or `--no-build`, `--skip-songs`), reads the admin sign-in from `ENCORE_SETUP_ADMIN_USER` and `ENCORE_SETUP_ADMIN_PASSWORD`, and stops with the names still missing.

**Then:** on the TV computer, open the TV address in Chrome (for example `http://192.168.1.50.nip.io:4001/tv`), press **Start a party on this screen**, and scan the QR code with a phone. [USER-GUIDE.md](USER-GUIDE.md) takes it from there.

## 5. Choosing the address

The TV must open Encore **by name, not by number**. At a bare IP address such as `http://192.168.1.50:4001`, YouTube refuses to play most karaoke videos; at a name that points to the same computer, they play. Your own MP3+CDG files, and the first admin sign-in, also work only at names you have listed. Phones may use either.

Two settings in `.env.local` describe your addresses:

- **`NEXT_PUBLIC_APP_URL`**: the address phones open from the QR code, with the port, for example `http://192.168.1.50.nip.io:4001`.
- **`ENCORE_KNOWN_HOSTS`**: every other name, comma-separated, that reaches this computer at home (no `http://`, no port). The TV offers to "reopen by name" using these, and your own files may be fetched only at these names (and at the `NEXT_PUBLIC_APP_URL` name when it is a home address). Each entry is either a name, or `address=name` when the name doesn't show its address.

Both are built into the app: after changing either, build again and restart (section 7).

**Which addresses count as "home".** Unless you set `ENCORE_MEDIA_HOSTS` yourself, the addresses where your own files play and the first admin sign-in works are worked out from these two settings, never guessed:

- every name in `ENCORE_KNOWN_HOSTS`, and its address, on the production port and the dev port (`ENCORE_PROD_PORT`, default 4003; `ENCORE_PORT`, default 4001);
- `NEXT_PUBLIC_APP_URL`, exactly as written (name and port), **if it is `http` and plainly a home address**: a private IP, a nip.io or sslip.io name for one, a name ending in `.local`, `.lan`, `.home.arpa` or `.internal`, or a one-word name.

An `https` address, a public-looking name, `localhost` and a Tailscale `.ts.net` name never count from `NEXT_PUBLIC_APP_URL` (a `.ts.net` name can be put on the internet with Tailscale Funnel); list a `.ts.net` name in `ENCORE_KNOWN_HOSTS` to use it. So the setup's default, `http://<your address>.nip.io:<port>`, works as it is. If the setup found no network address and suggested `http://localhost:4001`, or you set an https address, your own files won't play and the default `admin` / `admin` sign-in is refused everywhere until you add a home name to `ENCORE_KNOWN_HOSTS`.

**First, find your computer's address on the home network**: `hostname -I` on Linux (the first one, usually `192.168.x.x` or `10.x.x.x`), `ipconfig getifaddr en0` on macOS. Then give that computer a fixed address in your router (often called a "DHCP reservation"), so the address and the name keep working after a restart.

Pick one of these:

| Option | Example | Notes |
|---|---|---|
| **nip.io name** (the default) | `192.168.1.50.nip.io` | A free public DNS service: `192.168.1.50.nip.io` answers with `192.168.1.50`. Nothing to set up. Needs internet DNS, and some routers block such answers ("DNS rebinding protection"); see Troubleshooting. `sslip.io` works the same way |
| **A name on your network** | `karaoke.lan`, `encore-box.local` | A name your router's DNS, or your computer's own mDNS (`.local`), already answers. List it as `192.168.1.50=karaoke.lan` so the TV knows which address it stands for |
| **Tailscale MagicDNS** | `100.64.0.7=karaoke-box.example.ts.net` | If the TV computer and the phones are on your [Tailscale](https://tailscale.com/) network, the computer's MagicDNS name. Useful away from home |

A full example in `.env.local`:

```bash
NEXT_PUBLIC_APP_URL=http://192.168.1.50.nip.io:4001
ENCORE_KNOWN_HOSTS=192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net
```

Never list a name the internet can reach in `ENCORE_KNOWN_HOSTS`: those names may fetch your own files and use the first admin sign-in.

## 6. The same by hand

Everything `pnpm encore:setup` does, step by step, if you prefer to see each command or need to redo one part.

1. **Create `.env.local`** from the template, readable only by you, and fill it in. Each variable has a one-line explanation in the file.

   ```bash
   cp .env.example .env.local
   chmod 600 .env.local
   ```

   Required: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_DB_URL` (section 2), `NEXT_PUBLIC_APP_URL` (section 5), and two secrets of at least 32 characters, which you can generate with `openssl rand -hex 32`: `ENCORE_ADMIN_SESSION_SECRET` (without it the admin area is off) and `ENCORE_MEDIA_SECRET` (without it your own files can't play). Recommended: `ENCORE_KNOWN_HOSTS`, `ENCORE_TZ`, `ENCORE_PROD_PORT`.

2. **Apply the migrations** (in a subshell, so the secrets don't stay in your shell):

   ```bash
   ( set -a; . ./.env.local; set +a; supabase/apply.sh --dry-run )   # lists what it would apply
   ( set -a; . ./.env.local; set +a; supabase/apply.sh )             # applies it
   ```

   Each migration runs in one transaction and is recorded, so a failed run changes nothing for that file and the next run resumes there. Details: [supabase/README.md](../supabase/README.md).

3. **Import the bundled catalogue** and make the theme song lists. Neither needs a YouTube key.

   ```bash
   pnpm worker --import-catalogue data/encore-catalogue.ndjson.gz --dry-run   # what it would add; writes nothing
   pnpm worker --import-catalogue data/encore-catalogue.ndjson.gz
   pnpm worker --seed-theme-lists --apply
   ```

   The import never deletes and is safe to repeat. `--seed-theme-lists` without `--apply` only prints its picks.

4. **Set the admin password** (asks twice; add `--user <name>` for a username other than `admin`):

   ```bash
   pnpm admin:password --prod
   ```

5. **Build and start** the app and the worker: section 7.

## 7. Keeping it running

Encore is two processes: **the app** (the web server the TV and phones open) and **the worker** (it ends idle parties, scans your own files, and with a YouTube key syncs channels and re-checks songs). The party works without the worker for a while, but run both.

### Simple: two terminals

Good for a first try. Both stop when you close the terminals.

```bash
pnpm build && pnpm start        # the app, on the port in .env.local (ENCORE_PORT, 4001 by default)
```

```bash
pnpm worker                     # the worker, in a second terminal
```

If you chose another port than 4001, `pnpm start` takes it from `ENCORE_PORT` in `.env.local`.

### Long-running: PM2 (recommended)

[PM2](https://pm2.keymetrics.io/) keeps both running after you log out, restarts them if they crash, and can start them when the computer boots. `ecosystem.config.cjs` defines them: `encore-prod` (the app), `encore-worker` (the worker) and `encore-bridge` (the optional lighting bridge, section 14).

```bash
npm install -g pm2                                                 # once
pnpm deploy:local                                                  # build the app and start it under PM2
pm2 start ecosystem.config.cjs --only encore-worker && pm2 save    # start the worker; remember both
pm2 startup                                                        # once: prints a command that starts PM2 at boot; run it
```

`pnpm deploy:local` builds into a spare folder while the running app keeps serving, switches over only when the build succeeded, and switches back if the new app doesn't answer on its port. Use it again for every update. It reads `NEXT_PUBLIC_APP_URL` from `.env.production.local` if you made one, otherwise from `.env.local`.

Under PM2 the app listens on `ENCORE_PROD_PORT` (the setup sets it to the port in your address; default 4003) on every network interface (`ENCORE_PROD_HOST`, default `0.0.0.0`, so phones and the TV can reach it). Both are read from the environment, then `.env.production.local`, then `.env.local`.

Useful commands: `pm2 status`, `pm2 logs encore-prod`, `pm2 logs encore-worker`, `pm2 restart encore-worker`.

### After changing `.env.local`

- `NEXT_PUBLIC_*`, `ENCORE_KNOWN_HOSTS` and `ENCORE_TZ` are built into the app: build again (`pnpm deploy:local` under PM2, or `pnpm build` and restart `pnpm start`).
- Other values the app reads (keys, secrets): restart it (`pm2 restart encore-prod`).
- `ENCORE_PROD_PORT` or `ENCORE_PROD_HOST`: `pnpm deploy:local` again, which reloads the app with the new settings.
- Values the worker reads: `pm2 restart encore-worker`.

## 8. Updating

```bash
git pull
pnpm install
( set -a; . ./.env.local; set +a; supabase/apply.sh )   # new migrations, if any
pnpm deploy:local                                        # under PM2; otherwise pnpm build, then restart pnpm start
pm2 restart encore-worker
pnpm encore:setup --check                                # optional: confirm everything is in place
```

Always apply new migrations before starting the new build: the app expects the database functions its migrations add. Read [CHANGELOG.md](../CHANGELOG.md) for anything that needs doing by hand. After an update, reload the TV tab at the next pause in a party (then press **Carry on the party**): an open TV page keeps running the old code.

## 9. Putting it on the internet

You don't have to. On the home Wi-Fi everything works. Put Encore on the internet only if you want guests to join from mobile data. **Your own karaoke files and the admin area stay home-only either way.**

**Never forward the app's port on your router.** Use a reverse proxy or tunnel that gives you an HTTPS address, such as a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), which needs no open ports. The app recognises requests that came through Cloudflare (they carry `CF-Connecting-IP`) and treats them as internet requests.

1. **Point the tunnel at the app**, for example a public name `karaoke.example.com` to `http://127.0.0.1:4001`, with a final catch-all rule that answers 404.
   - Don't rewrite the `Host` header (leave `httpHostHeader` and `originServerName` unset): the app checks that form posts come from the same host.
   - Let `CF-Connecting-IP` and `X-Forwarded-Proto` reach the app unchanged.
   - No login wall (Cloudflare Access) in front of it: guests must reach `/`, `/join`, `/room`, `/host`, `/tv` and `/api/*` without signing in.
   - Use the port the app listens on (`ENCORE_PROD_PORT` under PM2). Keep `ENCORE_PROD_HOST` at its default (`0.0.0.0`) so the TV and phones at home still reach the app directly, and let your firewall allow that port from your home network only. Set `ENCORE_PROD_HOST=127.0.0.1` only if the tunnel is to be the only way in; your own files and the admin area then stop working from the TV, because both are home-only.
2. **Block the private paths at the edge** (for example a Cloudflare WAF custom rule with the action Block), for your public name:

   ```
   (http.host eq "karaoke.example.com" and (
     starts_with(lower(http.request.uri.path), "/admin")
     or starts_with(lower(http.request.uri.path), "/media")
     or starts_with(lower(http.request.uri.path), "/api/media/ticket")))
   ```

3. **HTTPS settings at the edge**: always use HTTPS, HSTS on (the app doesn't send HSTS itself, because at home it is plain http), TLS 1.2 or newer. Turn off anything that injects scripts into pages (Cloudflare's Rocket Loader, Email Address Obfuscation, automatic analytics, Zaraz): the app's Content Security Policy blocks them and they break the pages. Don't add a "cache everything" rule.
4. **Set the public address** in `.env.local` as `NEXT_PUBLIC_APP_URL=https://karaoke.example.com` (the QR codes use it), keep your home names in `ENCORE_KNOWN_HOSTS`, then `pnpm build` and restart.
5. **Keep the TV on its home name.** Your own files are refused at the public name, so the TV keeps opening Encore at home as before; phones can use either.

What the app enforces by itself:

- `/admin` and everything under it answer 404 to requests that came through Cloudflare, unless `ENCORE_ADMIN_PUBLIC=1` (leave it off).
- `/media/…` and `/api/media/ticket` answer only requests addressed to your listed home names, never Cloudflare requests or the https public name, unless `ENCORE_MEDIA_ALLOW_INTERNET=1` (leave it off). Even then, only an allowed screen playing that song gets a link, and links expire after 30 minutes.
- The default `admin` / `admin` sign-in never works from the internet.
- Every client is untrusted anyway: [SECURITY.md](../SECURITY.md).

**With a proxy other than Cloudflare** (Caddy, nginx and others), the app can't tell internet requests from home ones by itself: **you must block `/admin*`, `/media*` and `/api/media/ticket` at the proxy**, and keep the proxy's public name out of `ENCORE_KNOWN_HOSTS`.

Once `NEXT_PUBLIC_APP_URL` is `https`, the admin session cookie is marked Secure, and browsers don't keep Secure cookies on plain-http addresses, so signing in to the admin area at a home `http://` name may stop working. You can still manage the password with `pnpm admin:password --prod`.

## 10. Adding a YouTube API key

Without a key, Encore plays the bundled catalogue, your own files and pasted YouTube links. A key adds:

- **Channel sync**: the worker reads every upload of the channels you add (section 11).
- **The nightly refresh**: new uploads of every synced channel, once a night. The imported channels count as synced as of the catalogue's export, so the first refresh reads only what they uploaded since.
- **Re-checks**: songs a TV reported failing are checked with YouTube and turned off if YouTube has removed them or blocks embedding; and every night a thirtieth of the catalogue is re-checked, so every song is seen about once a month.
- **Search YouTube** on the phones, when a song isn't in the catalogue (capped per phone and per day).
- **Add songs** and **Channels** in the admin area (look up links and playlists, sample and add channels).

### Get a key

1. Open the [Google Cloud console](https://console.cloud.google.com/) and create a project (for example "encore").
2. **APIs & Services** → **Library** → search for **YouTube Data API v3** → **Enable**.
3. **APIs & Services** → **Credentials** → **Create credentials** → **API key**.
4. **Restrict the key**: under **API restrictions**, choose **Restrict key** and tick only **YouTube Data API v3**. (Application restrictions by IP address are possible too, but a home connection's public address usually changes.)
5. Put it into `.env.local` as `YOUTUBE_API_KEY=...`, then restart the app and the worker (`pm2 restart encore-prod encore-worker`). Or run `pnpm encore:setup` again: it asks for it when it is missing.

### Quota, in one paragraph

A new key gets 10,000 units a day, free, reset at midnight Pacific time, plus 100 searches a day. Encore spends at most `ENCORE_UNITS_BUDGET` units a day (default 9,000) and stops guests' actions at two thirds of that, so the worker and the admin area always have room. Typical costs: syncing a channel for the first time is about 2 units per 50 videos (about 200 for a channel of 5,000 videos), the nightly refresh about 2 per channel, the nightly re-check about 20 (never more than 40), a guest's "Search YouTube" one search (5 a phone, 90 in all a day). Admin → **Status** shows today's use. [ADMIN-GUIDE.md](ADMIN-GUIDE.md), "The YouTube quota", has the full table.

## 11. Adding channels

With a key, add a karaoke channel from the admin area (**Channels** → **Sample first**, then **Add channel**) or from the command line:

```bash
pnpm worker --add-channel @somekaraokechannel                # a handle, a channel link or a UC… id
pnpm worker --add-channel <url> --language th --no-star        # language en, th, id or other; --no-star: don't rank it first
pnpm worker --status                                           # every channel's sync state and today's units; no YouTube calls
```

Adding costs 1 unit. The worker then syncs the channel in the background, saving its place after every page, so a restart or the daily quota limit only pauses it. **Sample first** (5 units, admin area) tells you how many of a channel's newest videos can actually play in Encore: some large karaoke channels block embedding on almost everything, and those videos can't play in any embedded player.

## 12. Exporting your own catalogue

To move your catalogue to another install, or share it:

```bash
pnpm worker --export-catalogue ~/encore-export/my-catalogue.ndjson.gz
```

It reads only, and writes the YouTube part of the catalogue (channels and playable songs, with your corrections to artist and song names) as one compressed file in the same format as the bundled one. It never includes your own files, guests' pasted links, hidden songs, notes, parties, people, scores, reports or song lists. Import it elsewhere with `pnpm worker --import-catalogue <file>`. Format and rules: [ADMIN-GUIDE.md](ADMIN-GUIDE.md), "Catalogue export and import".

## 13. Your own MP3+CDG files

Encore can also play karaoke files you own: an `.mp3` with a `.cdg` of the same name, or a `.zip` holding one pair. They play only on the home network, only on screens you allow.

1. **The library folder** is `~/encore-library` unless you set `ENCORE_LIBRARY_DIR` to another folder (an absolute path, or one starting with `~/`). Create it and copy your files in; Encore only reads it. It can be on a plugged-in disk or a synced cloud-drive folder.
2. Make sure `ENCORE_MEDIA_SECRET` is set (the setup generates it) and that the TV's home name is in `ENCORE_KNOWN_HOSTS` or `NEXT_PUBLIC_APP_URL` (section 5), with the app on its usual port.
3. Restart the worker and the app (`pm2 restart encore-worker encore-prod`). The worker scans the folder every 15 minutes; **Rescan now** in Admin → **Files** starts one at once. To see what a scan would find without writing anything: `pnpm worker --scan-library --dry-run`.
4. **Allow the TV screen**, once, from the TV computer's own browser at the address used for parties: [USER-GUIDE.md](USER-GUIDE.md), "Allowing the TV screen".

Other settings (all optional, in `.env.local`): `ENCORE_LIBRARY_ORDER` (`artist-first` or `song-first` when a whole collection is named the other way round; default `auto`), `ENCORE_LIBRARY_CACHE` (where zips are unpacked; default `~/.cache/encore/library`; clean it with `pnpm worker --prune-library-cache --dry-run`, then without `--dry-run`), `ENCORE_LIBRARY_PUBLISHED_AT=mtime` (date new songs by the file's time). How names are read, zips, and the Files page: [USER-GUIDE.md](USER-GUIDE.md), section 9, and [ADMIN-GUIDE.md](ADMIN-GUIDE.md), "Files".

## 14. Lighting bridge (optional, experimental)

A small extra process that changes your lights with the party (between songs, during songs, the New Year countdown) through [Home Assistant](https://www.home-assistant.io/). **It has only been tested against a simulated Home Assistant, never real lights.** If it is down, the party carries on without lights.

1. In Home Assistant, create a new user (for example `encore-bridge`) that is **not** an administrator. Sign in as that user, open the profile → **Security** → **Long-lived access tokens** → **Create token**.
2. In `.env.local`: `ENCORE_HA_TOKEN=<the token>`, and `ENCORE_HA_URL` if Home Assistant isn't at `http://127.0.0.1:8123`. Check `ENCORE_TZ`: the New Year cue uses it.
3. Describe your lights, then try them:

   ```bash
   pnpm bridge --check                                          # loads, no network
   cp bridge/lights.example.json bridge/lights.json
   pnpm bridge --list-entities                                  # your light.* and scene.* ids, groups and what scenes switch
   # edit bridge/lights.json: give each light a role (backlight, room, accent, member, leave_alone);
   # the notes at the top of the file explain them, and rate limits for slow cloud-controlled lights
   pnpm bridge --test-cue room_open --theme christmas --dry-run   # logs the calls only
   pnpm bridge --test-cue room_open --theme christmas             # real lights: holds 5 s, then puts them back
   ```

4. Start it with the others: `pm2 start ecosystem.config.cjs --only encore-bridge && pm2 save`.

Only lights you list with an active role are ever called, and lights under `deny` in `bridge/lights.json` (say, one that shows up in your Home Assistant but isn't yours to drive) are never called, not even through a group or scene. The bridge follows only a party whose TV is an allowed screen (Admin → Files), keeps no-flash mode on by default (`ENCORE_LIGHTS_NO_FLASH=0` allows flashes, at most 3 a second), and puts the lights back when the night ends or the bridge stops. Every setting is in `.env.example`.

## 15. Backups

Supabase's free plan has no automatic backups. What is worth keeping:

| What | Where | How |
|---|---|---|
| Your curation: song lists, hidden and edited songs, channels, reports, allowed screens, party history | The Supabase database | `pg_dump` (below). The songs themselves can always be re-imported from the bundled catalogue |
| Your settings and keys | `.env.local` | A copy in a password manager. Never in git |
| The admin sign-in | `~/.config/encore/admin-credentials.json` | Not needed: `pnpm admin:password --prod` sets a new one |
| Your lights setup | `bridge/lights.json` | A copy anywhere (no secrets in it) |
| Your karaoke files | The library folder | Their own backup. Encore only reads them |

A database dump needs `pg_dump` of the same major version as the project's Postgres (Supabase shows it under **Project Settings** → **Infrastructure**; new projects run Postgres 17, so the `postgresql-client-17` package or newer):

```bash
( set -a; . ./.env.local; set +a; pg_dump -Fc --schema=public --schema=private --schema=supabase_migrations -d "$SUPABASE_DB_URL" -f "encore-$(date +%F).dump" )
```

Keep a copy off the computer. On a computer shared with other users, note that the connection string is visible in the process list while `pg_dump` runs. Try restoring a dump into a spare Supabase project before you rely on it. Paid Supabase plans include daily backups.

## 16. Troubleshooting

`pnpm encore:setup --check` reports most configuration problems. Admin → **Status** shows whether the worker runs and how the quota stands. The app's log: `pm2 logs encore-prod`; the worker's: `pm2 logs encore-worker`.

**The TV says "YouTube wouldn't let this video play here", song after song.** The TV page is open at a number address. Open it by name (section 5); the TV offers to move itself when it knows a name for that address. An occasional refusal is normal: some uploads block embedding.

**The nip.io name doesn't open, but the number does.** Your router or DNS filter (Pi-hole, AdGuard and the like) is blocking DNS answers that point to home addresses ("DNS rebinding protection"). Allow `nip.io` there, or use a name your router answers (section 5).

**No phone can open the address.** Check, in order: the computer's own browser opens it; the app listens on the network and not only on `127.0.0.1` (`ENCORE_PROD_HOST`, default `0.0.0.0`); the computer's firewall allows the port from your home network (for example `sudo ufw allow from 192.168.1.0/24 to any port 4001 proto tcp`); the phones are on the same Wi-Fi, not a guest network or one with "client isolation", which keeps devices apart.

**The party pages say Encore isn't connected to a database.** The app was built without the Supabase values. Fill them in `.env.local`, then `pnpm build` and restart. `NEXT_PUBLIC_*` values only take effect after a rebuild.

**"Anonymous sign-ins are disabled", or the screens say Encore isn't set up.** Turn on **Allow anonymous sign-ins**, and leave **Allow new users to sign up** on (section 2).

**`supabase/apply.sh` can't connect.** Use the session pooler string (port 5432), not the direct one (IPv6 only) or the transaction pooler (6543). Check that `[YOUR-PASSWORD]` was replaced, brackets included, and that special characters in the password are URL-encoded (`@` is `%40`, `#` is `%23`, `/` is `%2F`), or reset the database password to letters and digits (**Project Settings** → **Database**) and update `SUPABASE_DB_URL`.

**The setup says the database isn't empty.** It only installs into a new project, or one that already holds Encore. Create a new project for Encore.

**Search finds nothing.** Search starts at three letters (two Thai characters). If nothing is ever found, the catalogue wasn't imported: run the import (section 6, step 3). Admin → **Status** shows how many songs the catalogue holds.

**The admin area says "Not available".** The log says why: usually `ENCORE_ADMIN_SESSION_SECRET` is missing or shorter than 32 characters, or no password has been set (`pnpm admin:password --prod`). [ADMIN-GUIDE.md](ADMIN-GUIDE.md), "If it says Not available".

**`admin` / `admin` is refused, or the sign-in page names another address.** The default sign-in works only when `ENCORE_ADMIN_ALLOW_DEFAULT=1` is in `.env.production.local`, before a password is set, and only at a home address with its port (section 5, "Which addresses count as home"). Set a password instead: `pnpm admin:password --prod`.

**Forgot the admin password.** `pnpm admin:password --prod`.

**Your own files don't play.** The TV screen isn't allowed (Admin → Files, from the TV's browser), the TV isn't open at a listed home name, or `ENCORE_MEDIA_SECRET` is missing. Admin → Files lists problems with the files themselves.

**Admin → Status says the worker isn't running.** Start it (section 7) and look at its log. Without the Supabase secret it logs what is missing and waits. If you run `pnpm worker` in a terminal instead of PM2, the page says **Worker status unknown: not run under PM2 on this computer**: that is expected; check the terminal. If you renamed the PM2 process, set `ENCORE_WORKER_NAME` to its name.

**Songs stop syncing in the middle of the day.** The daily YouTube quota is used up; the worker carries on after midnight Pacific time. Admin → **Status** shows it.

**Nothing works after a few quiet weeks.** Supabase pauses free projects after a period of inactivity. Restore it from the Supabase dashboard. The worker's regular database calls usually keep it active, so check that the worker runs.

**A change in `.env.local` has no effect.** `NEXT_PUBLIC_*` and `ENCORE_KNOWN_HOSTS` need `pnpm build` and a restart; everything else needs a restart of the process that reads it (section 7).

More, from the party side: [USER-GUIDE.md](USER-GUIDE.md), "When something goes wrong".

## 17. Uninstalling

1. Stop and remove the processes: `pm2 delete encore-prod encore-worker` (and `encore-bridge` if you started it), then `pm2 save`.
2. Delete the folder you cloned Encore into.
3. Delete Encore's own files outside it: `~/.config/encore` (the admin sign-in) and `~/.cache/encore` (unpacked zips). Your library folder is yours; Encore never wrote to it.
4. Delete the Supabase project: **Project Settings** → **General** → **Delete project**.
5. If you made a YouTube API key, delete it in the Google Cloud console (**APIs & Services** → **Credentials**), or delete the whole Google Cloud project.
