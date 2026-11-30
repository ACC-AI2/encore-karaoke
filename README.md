<p align="center">
  <img src="docs/images/cover.png" width="100%" alt="Encore: home karaoke for the TV, every phone is the remote. A TV showing the party lobby with a QR code, and two phones: one searching for a song, one showing You're up now and the queue. 45,000 songs included; no app, no accounts; English, Thai and Indonesian; self-hosted.">
</p>

<h1 align="center">Encore</h1>

<p align="center">
  <b>Home karaoke for the TV. Every phone is the remote.</b><br>
  Free, self-hosted, and it comes with about 45,000 songs.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="docs/SETUP.md">Setup guide</a> ·
  <a href="docs/USER-GUIDE.md">Hosting a party</a> ·
  <a href="docs/ADMIN-GUIDE.md">Admin guide</a> ·
  <a href="#limits-honestly">Limits, honestly</a>
</p>

<p align="center">
  <img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-ffb23f">
  <img alt="Node 24 or newer" src="https://img.shields.io/badge/node-24%2B-3c873a">
  <img alt="Next.js 16" src="https://img.shields.io/badge/Next.js-16-1e1636">
  <img alt="YouTube API key: optional" src="https://img.shields.io/badge/YouTube%20API%20key-optional-8a7fb5">
</p>

Home karaoke for the TV, with every phone as the remote. The TV plays the song and shows the queue; guests scan a QR code, type a name and add songs from their own phones, with no app and no account. Songs are YouTube karaoke videos from a bundled catalogue of about 45,000 songs (English, Thai and Indonesian), plus your own MP3+CDG files if you have them. A host runs the night from a phone or a laptop, the crowd reacts and rates, and the night ends with a recap and awards. Christmas and New Year themes add a carol round and a midnight countdown.

## A look around

<table>
  <tr>
    <td width="33%"><img src="docs/images/phone-search.png" width="240" alt="A guest's phone searching for dance: matching karaoke songs with artist, channel and length, an Add button on each, and a Songs in language dropdown"></td>
    <td width="33%"><img src="docs/images/phone-queue.png" width="240" alt="A guest's phone showing You're up now for Dancing Queen, the queue of songs up next with each singer and roughly how long until their turn, and six reaction buttons"></td>
    <td width="33%"><img src="docs/images/phone-host-controls.png" width="240" alt="The host's phone: rate the current song, pause, restart and skip on the TV, lock the queue, and the people in the room"></td>
  </tr>
  <tr>
    <td align="center">Search the catalogue</td>
    <td align="center">The queue and your turn</td>
    <td align="center">Host controls</td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="docs/images/tv-start.png" alt="The TV start screen: pick tonight's theme from Stage, Christmas and New Year, with party sounds, the playback check and whether this screen may play your own files"></td>
    <td width="50%"><img src="docs/images/tv-christmas.png" alt="The Christmas theme's lobby: Christmas night, the QR code and room code, string lights, snow, and a note that the night opens and closes with a carol round"></td>
  </tr>
  <tr>
    <td align="center">Pick a theme on the TV</td>
    <td align="center">The Christmas theme</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/tv-recap.png" alt="The end-of-night recap on the TV: That's a wrap, with Crowd favourite, First on the mic and Top-rated singer awards and the set list with each song's crowd score"></td>
    <td width="50%"><img src="docs/images/admin-library.png" alt="The admin area's Library page: the catalogue of 45,453 songs in English, Thai and Indonesian, with how each YouTube title was read, channel, language, length, state and actions"></td>
  </tr>
  <tr>
    <td align="center">The recap and awards</td>
    <td align="center">Admin: the song library</td>
  </tr>
</table>

## What you need

- A computer on your home network that stays on during the party, and a screen for the TV: a laptop plugged into the TV, or a computer casting a Chrome tab to it. One computer can do both.
- On the computer that runs Encore: [Node.js](https://nodejs.org/) 24 or newer, pnpm (`corepack enable`, or `npm install -g pnpm` if your Node has no corepack), git, and the PostgreSQL client `psql` with `python3` (for setting up the database).
- A free [Supabase](https://supabase.com/) project (the database, and what keeps every screen in step).
- Phones on the same Wi-Fi.
- Optional: a YouTube Data API key, to keep adding songs. Encore works without one.

## Quick start

1. Create a free Supabase project and turn on anonymous sign-ins ([docs/SETUP.md](docs/SETUP.md), section 2 shows where everything is).
2. Get the code and run the guided setup:

   ```bash
   git clone https://github.com/ACC-AI2/encore-karaoke.git
   cd encore-karaoke
   corepack enable        # or: npm install -g pnpm
   pnpm install
   pnpm encore:setup
   ```

   It asks for your Supabase values, sets up the database, loads the song catalogue, sets an admin password, builds the app and tells you which address to open. (The script is named `encore:setup` because pnpm has a built-in command called `setup`.)

3. Start the app with `pnpm start`, and the background worker with `pnpm worker` in a second terminal. To keep both running after you log out, use PM2 ([docs/SETUP.md](docs/SETUP.md), "Keeping it running").
4. On the TV computer, open the address it gave you in Chrome, for example `http://192.168.1.50.nip.io:4001/tv`, and press **Start a party on this screen**.
5. Scan the QR code on the TV with a phone, type a name, and add a song.

The full guide, including doing each step by hand: [docs/SETUP.md](docs/SETUP.md).

## How it works

1. The TV page creates a room and shows its QR code and four-letter code.
2. Phones join anonymously and search the catalogue, which lives in your Supabase database.
3. Every action (add, skip, react, rate) is a database function call; Supabase Realtime pushes the change to every screen.
4. The TV is the only player: the YouTube embedded player, or a built-in CD+G player for your own files.
5. A small worker process ends idle parties, scans your own files and, with a YouTube key, keeps the catalogue up to date.

## Features

- **The party:** QR join with no app or account; search by song or artist with a language filter; versions of a song folded together; paste a YouTube link for anything missing; "You're up next" and a 30-second warning on the singer's phone; reports of bad videos; songs that won't play are skipped with other versions offered.
- **Themes:** Stage, Christmas and New Year, each with its own look, animations and party sounds. Christmas has a carol round sung by everyone and can close the night with a carol; New Year has a midnight song, a countdown and a "Happy New Year" moment.
- **Reactions, crowd score and awards:** six emoji that float beside the video on the TV, a five-star score for every song, and a recap with awards such as Crowd favourite and Top-rated singer.
- **Host controls:** from a phone or a wide console on a laptop or tablet: pause, skip, reorder, play next, lock the queue, add a song for someone else, remove a guest, add hosts, end the night.
- **Admin area** (`/admin`, password-protected): curate the library, song lists and theme lists, duplicates, guests' reports, channels and adding songs (with a YouTube key), your own files, a playback and ad check, live and recent parties, and the system's status.
- **Your own MP3+CDG files:** a folder of karaoke disc files, scanned automatically, played only on screens you allow and only on your home network.
- **Lighting bridge (experimental):** drives Home Assistant lights with the party. Tested against a simulated Home Assistant only, not on real lights.

## Limits, honestly

- **The TV must open Encore by name, not by IP address.** YouTube refuses most karaoke videos in a page opened at a bare address like `192.168.1.50`; a name such as `192.168.1.50.nip.io` that points to the same computer works. The setup suggests one; [docs/SETUP.md](docs/SETUP.md), "Choosing the address", has the options.
- **Some channels block embedding.** Their videos can't play in Encore (or any other embedded player). The bundled catalogue only holds videos that played at export time, but availability changes; the TV skips a song that fails and offers other versions.
- **It needs the internet.** YouTube videos stream from YouTube, and the database is Supabase's. Your own files play from your computer, but the party still needs Supabase.
- **Adverts:** the TV's player is YouTube's own. It skips adverts only if that browser is signed in to YouTube Premium, and Encore can't control that.
- **Not yet tried on real devices.** Encore is tested in desktop browsers with automated tests that run the TV, the host and guests together, but it has not yet been tried on a real TV computer, real phones, a cast tab, real karaoke disc files, real speakers, a real New Year's midnight or real Home Assistant lights. Try it before your party.
- **Without a YouTube API key**, the catalogue doesn't grow by itself and songs that stop playing aren't re-checked; you can still paste links and add your own files.
- Not built: household members with sign-in, favourites, personal playlists, fair rotation, duets.

## Adding a YouTube key and channels

Encore runs without a key. To keep adding songs, create a free YouTube Data API v3 key in the Google Cloud console, restrict it to that API, and add it to `.env.local` as `YOUTUBE_API_KEY` (or run `pnpm encore:setup` again). That turns on channel sync, a nightly refresh of new uploads, re-checks of songs that stop playing, "Search YouTube" on the phones, and the admin area's **Add songs** and **Channels** pages. Add a channel with:

```bash
pnpm worker --add-channel @somekaraokechannel
```

Step by step, with the quota explained: [docs/SETUP.md](docs/SETUP.md), sections 10 and 11.

## Documentation

| Guide                                        | For                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [docs/SETUP.md](docs/SETUP.md)               | Installing, the address, keeping it running, updating, the internet, YouTube key, own files, lights, backups, troubleshooting |
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md)     | Hosting a party: guests, host controls, themes, your own files, when something goes wrong                                     |
| [docs/ADMIN-GUIDE.md](docs/ADMIN-GUIDE.md)   | The admin area page by page, the quota, the worker, catalogue export and import                                               |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The design, for contributors: decisions, routes, data model, limits                                                           |
| [supabase/README.md](supabase/README.md)     | Migrations, rollbacks, and every database function with who may call it                                                       |
| [SECURITY.md](SECURITY.md)                   | How untrusted clients are handled, what never to expose, reporting a problem                                                  |
| [CONTRIBUTING.md](CONTRIBUTING.md)           | Running the tests, conventions                                                                                                |
| [CHANGELOG.md](CHANGELOG.md)                 | What changed in each version                                                                                                  |

Found a bug or have a question? [Open an issue](https://github.com/ACC-AI2/encore-karaoke/issues). Security problems: [SECURITY.md](SECURITY.md).

## Licence

MIT. See [LICENSE](LICENSE).

## Disclaimer

Encore is an independent project. It is not affiliated with, endorsed by or sponsored by YouTube, Google or any karaoke channel. Videos are played through YouTube's own embedded player, subject to YouTube's terms. The bundled catalogue is a list of public YouTube video ids, titles and channel names, with no video or audio; whether each video is still available or may be embedded is up to its owner and can change at any time. Use your own MP3+CDG files only if you have the right to.
