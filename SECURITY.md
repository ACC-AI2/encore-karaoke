# Security

Encore is built to run at home, but its guest pages are meant to be reachable by anyone with the room code, so it treats every browser as untrusted. This page says what the app enforces, what you must set up yourself, and how to report a problem.

## How the app treats clients

Every phone and TV signs in to Supabase anonymously: there are no guest accounts, and anyone can create a room and be its TV. So no client is trusted with anything shared:

- Clients can't write to any table. Every change goes through a Postgres function (`security definer`, `search_path = ''`) that checks the caller's role in the room itself; reads are limited by row-level security to rooms the caller has joined. The anonymous `anon` role can execute none of them.
- Room codes are short, so guesses are rate-limited per device (10 wrong codes or host keys in 10 minutes). Room creation, queue length, reactions, ratings and song reports are capped too. Supabase's per-IP limit on anonymous sign-ins is what stops someone minting new devices to get around the per-device limits: lower it (see [docs/SETUP.md](docs/SETUP.md)).
- Anything that spends YouTube quota needs a participant of a live room and is capped per device and per day; the worker and the admin area always keep most of the daily budget.
- A TV reporting that a video failed only files a report. Nothing a client does can hide a song or change the shared catalogue; the worker re-checks with YouTube, and only the admin hides songs.
- Your own MP3+CDG files are served only to screens you have allowed in the admin area, only for the song playing now, through 30-minute signed links, and only to requests addressed to a host name you listed for your home network. Strangers don't see their titles in search.
- The Supabase secret key, the YouTube key and the signing secrets stay on the server. Server-only settings are read through `src/lib/env.server.ts`, which fails the build if client code imports it.

The full list of limits is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ("Abuse limits"), and every database function with who may call it is in [supabase/README.md](supabase/README.md).

## The admin sign-in

The admin area (`/admin`) has its own username and password, kept on the server as a salted scrypt hash in a file outside the repository (`ENCORE_ADMIN_CREDENTIALS_FILE`). It is switched off unless `ENCORE_ADMIN_SESSION_SECRET` is set.

**The default sign-in, `admin` / `admin`, is a first-run convenience with tight limits.** It works only when `ENCORE_ADMIN_ALLOW_DEFAULT=1` is set for that server and no password file exists yet; only for requests addressed to one of your listed home host names with an explicit port; never through a tunnel or for your public host name; and once signed in it opens only the Account page, for an hour at most. Anyone on your home network could use it in that window, so **set your own password during setup** (`pnpm encore:setup` asks for one) or straight afterwards with `pnpm admin:password --prod`. A damaged or replaced password file switches the admin area off rather than falling back to the default.

Sign-in attempts are limited (ten wrong tries in five minutes per known browser, and one shared count for all other browsers), and the answer never says whether the username or the password was wrong.

## Never expose to the internet

- **`.env.local` and its values**, especially `SUPABASE_SECRET_KEY` (it bypasses all row-level security), `SUPABASE_DB_URL`, `YOUTUBE_API_KEY`, `ENCORE_ADMIN_SESSION_SECRET`, `ENCORE_MEDIA_SECRET` and a Home Assistant token. Never commit them; `.env*` files other than `.env.example` are ignored by git.
- **`/admin*`.** Requests that arrive through a Cloudflare tunnel (they carry `CF-Connecting-IP`) get a 404 unless you set `ENCORE_ADMIN_PUBLIC=1`; don't. Block the path at your proxy or tunnel as well.
- **`/media*` and `/api/media/ticket`**, which serve your own karaoke files. They answer only home host names, never tunnel requests, unless you set `ENCORE_MEDIA_ALLOW_INTERNET=1`; don't. Block them at the edge as well.
- **The development server** (`pnpm dev`). It talks to the same database with the same keys; keep it on your home network.
- **Raw ports.** Don't forward the app's port on your router. If you want guests to join from mobile data, put the app behind a reverse proxy or tunnel with HTTPS, as [docs/SETUP.md](docs/SETUP.md) describes ("Putting it on the internet").
- `ENCORE_LIGHTS_ROOMS=any` (testing only): it lets anyone's room drive your lights.

## Reporting a problem

- **A security problem:** please don't open a public issue. Report it privately through GitHub: [Report a vulnerability](https://github.com/ACC-AI2/encore-karaoke/security/advisories/new) (the repository's **Security** tab). If that isn't available, [open an issue](https://github.com/ACC-AI2/encore-karaoke/issues/new) that asks for a private contact and leaves out the details.
- **Anything else:** [open an issue](https://github.com/ACC-AI2/encore-karaoke/issues) with what you did, what you expected and what happened. Never paste keys, connection strings or the contents of `.env.local`.

There is no bounty and no guaranteed response time; this is a home project maintained in spare time.
