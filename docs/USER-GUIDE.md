# Encore — user guide

For anyone hosting a karaoke night. The TV plays the songs and shows the queue; every phone in the room is the remote. Nobody installs anything and nobody needs an account.

The words in **bold** are what you see on the screen.

This guide assumes Encore is already installed and running ([SETUP.md](SETUP.md)). The admin area, where the song library is kept, has its own guide: [ADMIN-GUIDE.md](ADMIN-GUIDE.md).

> **Tested in desktop browsers, not yet on real TVs and phones.** Encore's automated tests drive several browsers at once (TV, host and guests), but it has not been tried on a real TV computer, real phones or a cast tab. Expect a few surprises the first time, and try it before the party.

## 1. What you need

- **A computer on the TV, with Chrome.** A laptop plugged into the TV by HDMI is the safest. Casting a Chrome tab from a laptop to the TV also works in principle (not yet tried). A phone that locks or takes a call stops the show, so don't use one as the TV.
- **Phones** for the guests. Any phone with a camera and a browser.
- **The home Wi-Fi.** Guests' phones must be on the same network as the computer running Encore (or on your Tailscale network, if you use one). A phone on mobile data can only join if you have put Encore on the internet ([SETUP.md](SETUP.md), "Putting it on the internet").
- Speakers and microphones are your own. Encore never touches the sound: the song's sound comes out of whatever the TV computer plays through.

## 2. Starting a party

### Open the TV page by name

On the TV computer, open Chrome and go to Encore's address **by name**, the one chosen during setup ([SETUP.md](SETUP.md), "Choosing the address"). For example:

| Where you are | Example address |
|---|---|
| At home, on the home Wi-Fi | `http://192.168.1.50.nip.io:4001` |
| Anywhere on your Tailscale network | `http://karaoke-box.example.ts.net:4001` |

**Always use a name, never the bare number** (such as `192.168.1.50`). At a number address YouTube refuses to play most karaoke videos, and your own karaoke files won't play there either. If you do open a number address, the TV says **Open this screen by name before you start** and, when it knows a name for that address, offers **Reopen at …**; press it. (Phones can join at a number address with the room code; only the TV must use the name.)

Use the same address every time. Encore remembers this screen by its address: the screen you allowed to play your files at one address is a stranger at another.

### Pick a theme and open the room

1. Press **Start a party on this screen**.
2. Under **Pick tonight's theme**, choose **Stage**, **Christmas** or **New Year**. The one marked **Suggested for today** follows the date (Christmas from 1 to 26 December, New Year from 27 December to 1 January).
3. Press **Open the room with Christmas** (or whichever you picked).

The TV now shows the lobby: **Christmas night**, a big QR code and four letters (the room code).

Below the theme picker you may see a line about your own karaoke files, such as **Your own karaoke files: allowed on this screen**. See section 9.

### Party sounds

**Party sounds: on** is a switch on the theme screen, in the lobby and after a reload. It turns the theme's own sounds on or off: applause after a song, a short sting (bells at Christmas, a fanfare at New Year) as the next singer comes up, and the New Year countdown ticks. They never play over a song, and they never change the song's own sound. The TV remembers the setting. (Not yet heard on the real speakers.)

### The Start click

When people have joined (or straight away), press **Start the party** on the TV. Browsers only allow sound after someone clicks on the page, so this one click matters. If songs are already waiting, the first one plays after the click; if not, the first song added starts by itself.

If the TV page reloads during the party (a power cut, someone pressed refresh), it shows **The party is still on**. Press **Carry on the party** once and it picks up where it was. If the host started the party from a phone instead, the TV says **The party has started** and asks for the same one click. Around midnight on New Year's Eve the countdown and **Happy New Year** show even before that click (they just have no sound until then; the button is in the corner).

### Keep the TV awake

The TV page asks the computer to stay awake, but browsers only allow that on secure (https) addresses, and home addresses are usually plain http. Set the TV computer's own screen sleep to **Never** for the night, and keep it on its charger. The **Check playback** tool (section 10) tells you whether this screen can keep itself awake.

## 3. How guests join

- **Scan the QR code** on the TV with the phone's camera. It opens the join page for this room.
- Or go to the address shown under the code (**or go to …/join**), type the **Room code** (the four letters) and press **Next**.

Then type **Your name**, choose under **Pick an avatar** and **Pick your colour**, and press **Join the party**. A phone that has joined before has everything filled in, so it is one tap.

Names are up to 30 characters. A few names are kept for the host (anything starting "Everyone", or ending "(midnight)"), and names with hidden characters are refused; the join form says which rule a name broke.

## 4. What guests can do

The phone has tabs at the bottom: **Add a song** and **Queue**. While a song plays, a row of six reaction buttons sits above the tabs.

### Find and add a song

- Type in **Find a song** (a song or an artist). Results appear after three letters, or two Thai characters. Until then the phone says **Keep typing: three letters, or two Thai characters, to search.**
- **Songs in** is a dropdown: **All languages**, **English**, **Thai (ไทย)** or **Indonesian (Bahasa Indonesia)**. It filters the results, and the phone remembers the choice.
- Press **Add** next to a song. It turns to **Queued**.
- With nothing typed, the phone shows **Song lists** (lists the host's library keeper made; the one for tonight's theme is first and highlighted) and **Picks for Christmas** (or the theme you are on). Tap a list to open it; **← All song lists** goes back.

**Versions.** Most songs exist in several karaoke versions. Encore shows each song once, with the version it thinks best; **2 more versions** opens the others (**Hide the other versions** closes them). Each version shows its channel (a ★ marks a trusted channel), its length and tags such as "Lower Key" or "Duet". Your own karaoke files show a small disc and **My karaoke files**; see section 9.

**Not found?** Under the results, **Search YouTube** looks on all of YouTube. Results are marked **from YouTube** and saved for next time. Each phone gets 5 of these a day, and the whole household about 90, so use it only when the song really isn't there. This needs a YouTube API key on the server; without one the phone says **YouTube search isn't set up on this Encore** and points you to pasting a link instead.

**Paste a YouTube link.** In the YouTube app, tap Share, then Copy link, and paste it here. This works with or without a YouTube API key. Pasted songs go into your queue but don't show up in other people's searches.

### The queue

The **Queue** tab shows **Singing now** and **Up next**, with each singer and roughly how long until their turn. Songs you added are shaded, marked **(you)** or **(added by you)**.

- **Remove your own song:** press **Remove**, then **Yes, remove it** (or **Keep it**). You can remove songs you added and songs the host queued for you, while they are waiting.
- A guest can have 10 songs waiting at once; the room holds 200.

### Your turn

- When your song is next, the phone shows **You're up next** and buzzes once.
- About 30 seconds before the song before yours should end, it says **You're on in …** and buzzes again. (This uses the song's length, so after a pause it can come early. Songs with no known length get no 30-second warning.)
- When it starts: **You're up now!**

### React and rate

- **React:** while a song plays, tap any of the six emoji (👏 🔥 😍 😂 🎉 🙌). They float up beside the video on the TV, never on top of it. A couple a second is the limit; tapping faster just dims the buttons for a moment.
- **Rate:** the phone shows **Rate Nok's Last Christmas** (for example) with five stars, while the song plays and for a while after (until the next song has finished, or 10 minutes if nothing follows). One tap rates, another tap changes it, **Not now** hides it. You can't rate your own song; instead you see **The room gave you 4.5 ★ from 3 votes**. The scores feed the awards at the end of the night.

### Report a problem

Under **Singing now** on the Queue tab there is a quiet **Report a problem** link. Pick **What's wrong?** (**It's the wrong song**, **It's an advert**, **It didn't play**, **Bad sound or lyrics**, **Not karaoke (has the singer's voice)**, **Something else**), add a note if you like, and press **Send report**. The link then says **Reported**. A report never changes anything by itself; the library keeper looks at it later (Admin → Reports).

### A song that couldn't play

If the TV can't play your song, it shows why for a few seconds and moves on to the next one. Your phone says **Your song couldn't play** and offers **Try another version?** with up to three other versions: press **Queue it** to put one back in the queue. **Search for it** searches for the song; **OK** closes the message. The Queue tab also lists songs that **Couldn't play** tonight.

### When the queue is locked

If the host locks the queue, the phone says **The queue is locked.** You can still browse and watch, but **Add** explains that the host has paused new songs.

## 5. Hosting

### Becoming the host

- **From a phone:** in the lobby the TV shows a small second QR code, **Hosting? Scan this with your phone**. Scan it. A phone with a saved name becomes host at once; otherwise it shows **You're the host** and a short form ending in **Take the host controls**.
- **From the TV computer itself:** press **Host from this device**. It opens the host controls in a new tab on the same computer. The TV then says **Hosting from this device as …**.
- **A second host** (a partner's phone, an iPad): on the Host tab open **Add another host**. It shows a QR code and a **Host link** with **Copy**. Anyone with that link can run the party, so send it only to people you trust.

Once a host has joined, the TV hides the big host QR code (it says **Nok is hosting**). The QR code and link are on the Host tab under **Add another host**.

### The phone and the wide console

On a phone, the host gets a third tab, **Host**. On a laptop or iPad (a window 900 pixels wide or more, or an iPad held upright) the same link opens the wide console: songs to add, the queue and the room side by side, with the playing song and its controls across the top. Everything below works the same in both.

### Controlling the song

On the Host tab, under **On the TV**:

| Button | What it does |
|---|---|
| **Pause** / **Resume** | Pauses and resumes the song on the TV |
| **Restart** | Back to the start of the song |
| **Skip this song** | Asks **Skip Nok's song?**, then **Yes, skip it** or **Keep playing** |
| **Start the party** | Only in the lobby: starts the party from the phone, like the TV's button. The TV still needs its one click for sound |

### Changing the order and removing songs

On the **Queue** tab, a host sees every song with extra controls:

- **Drag** a song by its number, or use the **▲ ▼** arrows.
- **Play next** moves a song to the front.
- **Remove** works on anyone's waiting song (then **Yes, remove it**).

### Locking the queue

Under **New songs**, **Lock the queue** stops guests adding songs (hosts still can). The line above says **Locked: only you can add songs.** Press **Unlock the queue** to open it again.

### Adding a song for someone else

On the Add tab the host sees **Songs you add are for you.** Press **Add for someone else**, then:

- **Tap a person** from the row of people in the room. The song goes under their name and becomes theirs: their phone gets **You're up next**, the 30-second warning and **You're up now!**, they can remove it, and they can't rate it. The line under the field says **Songs you add now go under Nok. Their phone tells them when it's their turn.**
- **Or type any name** in **Singer**, such as "Grandma", for someone without a phone. The song stays the host's: nobody's phone is told.
- **Back to me** returns to singing yourself.

On the wide console, each person in **People** also has an **Add a song** button that does the same.

### Song lists

With nothing typed in **Find a song**, the host sees the same **Song lists** as guests, with **Add** on every song. The lists themselves are made in the admin area (see the admin guide).

### People: removing a guest

**People** lists everyone with how many songs they have waiting. Press **Remove** next to a guest, then **Yes, remove**. Their waiting songs go too, and that phone can't rejoin tonight. It is not a hard ban: someone who clears their browser can join again as a new guest. If that happens, lock the queue.

### Host powers and a new host code

- **Stop being a host:** in **People**, on your own row, press **Stop being a host**, then **Yes, stop hosting**. Your phone becomes a guest's. The last host can't step down.
- **Remove host powers** from someone else is only offered on the TV computer's own host tab (**Host from this device**). They stay in the party as a guest.
- **Remove a host from the party** is also only on the TV computer's own host tab: **Remove** on their row, then **Yes, remove**. The songs they queued (and any queued for them) go, their phone can't rejoin tonight, and the host code changes. Hosts can't remove other hosts.
- **New host code:** in **Add another host**, press **New host code**, then **Yes, new code**. Use it if the host link reached the wrong people. The old host QR and link stop working; hosts already in the party keep their controls; the TV's host QR changes by itself.

Either way the host code changes, so old host links stop working.

### The rest of the Host tab

- **Invite people:** the guest QR code, the code and a **Join link** to copy into a message.
- **Theme:** changes the theme on the TV and every phone at once.
- **Sung tonight:** every song so far, with **Queue again**, **Find another version** (for skipped or failed songs) and **Report a problem**.
- **Re-pair the TV:** see section 11, "The TV shows the lobby".

### Ending the night

Under **End of the night**, press **End the night**, then **Yes, end it** (or **Keep going**). The TV and every phone switch to the recap. Songs still waiting won't play.

## 6. Christmas: the carol round and the closing carol

On the Christmas theme the Host tab has a **Carol round** card.

- **Start a carol round** lists the carols. Press **Queue** next to one: it goes to the front of the queue and plays next, sung by **Everyone**. The TV shows **Everyone sings** and **Carol round** instead of a singer.
- **Closing carol:** press **End the night**, and under **Or close with a carol** press **Queue** next to a carol. It plays next, and when it has been sung the TV ends the night by itself and shows the recap; the host's phone can be asleep. The Host tab then says, for example, **Closing with Silent Night: the night ends when it has finished.**
- **If the closing carol doesn't play** (YouTube refuses it on this TV, or someone skips it), the night is **not** over. The TV and the Host tab say **The closing carol didn't play. Pick another, or end the night.** Close with another carol, or press **End the night**, **Yes, end it**.

If the carol list can't be loaded (a dropped connection), it says **Couldn't load the carols** with **Try again**, rather than "No carols".

The carols are the theme's song list (the Christmas list from the admin area, if there is one). Only the host or the TV can queue a carol for everyone; a guest who types "Everyone" as a name is refused.

## 7. New Year's Eve

On the New Year theme the TV shows how many days are left, and on 31 December a clock: **Midnight in 01:23:45**. Midnight is the TV computer's own clock, so check its time and time zone before the party.

### The midnight song

On the Host tab, **Midnight song** lists the waiting songs. Press **At midnight** next to the one that should start the new year. It is queued again for the same singer as the midnight song, and the host tab says it **plays straight after the countdown** (a song the countdown interrupted finishes first). **Not at midnight** makes it an ordinary song again. One at a time.

All evening the queue plays around it: the songs after it play in their turn, and it keeps its place. In the queue it shows **At midnight** instead of a waiting time. If it is the only song left, nothing plays: the TV, the queue and the host console say **Saved for midnight** until someone adds another song (which plays straight away) or midnight comes.

If midnight never comes for it (the host changes the theme away from New Year, or the party is still going on 1 January), it is just an ordinary song again and plays in its turn. **Not at midnight** does the same at any time.

### What happens around midnight

| When | The TV |
|---|---|
| All evening on 31 December | Plays the queue around the midnight song (the server never starts it early); **Saved for midnight** if it's the only one left |
| From 3 minutes before | Moves the midnight song to the front. A song that would start now and not finish before the countdown is held, paused, under **Midnight is close**, **Next song after midnight**. The midnight song itself, when it comes up, is held there too |
| The last 60 seconds | Full screen: **Happy New Year in** and the seconds, a tick for each of the last ten. A song still playing is paused |
| Midnight, for 30 seconds | **Happy New Year** and the year, with fireworks |
| After that | The paused song carries on, and the party continues |

If a song was still playing when the countdown began, it carries on after the Happy New Year moment, and the midnight song comes after it. The TV keeps asking for that song to carry on (every few seconds) until it does, and it remembers this through a reload of the TV page; once the song is playing again, a host who pauses it is left alone.

If the host changes the theme away from New Year during the last three minutes, the TV lets go at once: a held song carries on, and there's no countdown.

A host's **Skip** never starts the midnight song. If another song is waiting, that one plays instead and the midnight song waits until it ends; with nothing else waiting the TV starts the midnight song itself. So to get to the midnight song quickly after the countdown, skip only when it is the one song left waiting.

Phones show the same: **Next song after midnight**, **Midnight in …**, then **Happy New Year!**

> Not verified for real: the midnight logic has only been run with a test clock, never across a real midnight.

## 8. The recap and awards

When the night ends (by the host, or after the closing carol) the TV shows **That's a wrap**, how many songs from how many singers, the awards and the set list. Phones show the same, and mark the awards that are yours.

| Award | Who gets it |
|---|---|
| **Crowd favourite** | The song with the best crowd score (at least two votes) |
| **First on the mic** | The first person to sing (a carol for everyone doesn't count) |
| **Most songs** | The most songs sung, if someone sang at least two |
| **Top-rated singer** | The best average score, over songs with at least two votes |
| **Most reactions** | The song the room reacted to most |
| **Most-sung artist** | The artist sung most, if at least twice |

Ties share an award. An award with nothing to show is left out.

## 9. Your own MP3+CDG files

Besides YouTube, Encore can play your own karaoke files: an `.mp3` (the music) with a `.cdg` (the lyrics on screen), as karaoke discs come. They only ever play on the home network, on screens you have allowed.

> Not yet verified with real disc files: the player has been tested with generated MP3+CDG files only.

### Where to put them

Put them in the library folder on the computer running Encore: **`~/encore-library`** (the folder `encore-library` in that user's home) unless whoever set it up chose another folder (`ENCORE_LIBRARY_DIR`). Copy files there however you copy files to that computer. The folder can be on a plugged-in disk or a synced cloud-drive folder, as long as the files are really there (a cloud file that isn't downloaded yet is skipped).

The worker checks the folder every 15 minutes. To pick up new files at once, use **Rescan now** in Admin → Files.

### Naming that reads well

Encore reads the artist and song from the file name.

| File | Reads as |
|---|---|
| `Wham! - Last Christmas.mp3` and `Wham! - Last Christmas.cdg` side by side | Artist Wham!, song Last Christmas |
| `SC8245-03 - Mariah Carey - All I Want For Christmas Is You.zip` | The disc number is dropped: Mariah Carey, All I Want For Christmas Is You |
| A folder `ABBA` holding `01 - Happy New Year.mp3` and `.cdg` | The track number is dropped and the folder is the artist: ABBA, Happy New Year |
| `Bon_Jovi_-_Livin_On_A_Prayer.mp3` and `.cdg` | Underscores count as spaces: Bon Jovi, Livin On A Prayer |
| `Shallow (Duet) - Lady Gaga.cdg` | Lady Gaga is already an artist in the library, so that side is taken as the artist: Lady Gaga, Shallow, with the version tag Duet |
| `Last Christmas - Wham!.cdg` | Read the right way round only if Wham! is already an artist in the library. Otherwise the first part is taken as the artist, which is wrong here |

- The `.mp3` and `.cdg` must have the same name (capitals don't matter) and sit in the same folder.
- "Artist - Song" is the safest order.
- If a whole collection is named song first ("Song - Artist"), the server can be told to read it that way (`ENCORE_LIBRARY_ORDER`; [SETUP.md](SETUP.md), "Your own MP3+CDG files"). Single songs read wrongly are easiest to fix in Admin → Library (**Edit**).
- The full file name is kept and searchable, so a disc number still finds the song.

### Zips

A `.zip` holding exactly one `.mp3` and one `.cdg` is one song. Other files inside are ignored. Encore unpacks it into its own cache folder and never writes into the library folder. Very large or encrypted zips are refused.

### Reading the Files page

Admin → **Files** shows:

- **Library folder**: where the server looks, and **Rescan now**.
- **Files**: how many are **playable**, **missing**, **with errors**, **in all**.
- **Recent scans**: when, how long, how many **New**, **Changed**, **Missing**, **Problems**.
- **Problems in the last scan**: grouped, with what to do, for example **Songs without lyrics** (an `.mp3` with no matching `.cdg`), **Lyrics without a song**, **Possible mis-pairs: lyrics and song of different lengths**, **Zips that can't be opened**, **Songs guests won't find in search** (shorter than 1 minute or longer than 15 minutes: the song is kept, but search hides it).
- **How file names were read**: the first new songs as the scanner read them. Check this after adding a batch.
- A warning **The library folder looks empty or unmounted** means many known files were suddenly gone, so Encore changed nothing. Check the folder or disk, then rescan.

### Allowing the TV screen

Your files only play on screens you allow. Do this once on the TV computer, in the same Chrome and at the same address you use for parties:

1. Open the TV page there once (for example `http://192.168.1.50.nip.io:4001/tv`).
2. In a new tab, open the same address with `/admin/files` (`http://192.168.1.50.nip.io:4001/admin/files`) and sign in.
3. Under **Screens allowed to play your files**, give it a name in **Name this screen** (it suggests "Living room TV") and press **Allow this screen**.
4. If others use that computer, press **Sign out of admin**. The screen stays allowed.

The TV's start screen then says **Your own karaoke files: allowed on this screen ("Living room TV")**. To take a screen off the list, press **Remove** next to it on the same page.

### YouTube first, the file as the alternative

When a song exists both on YouTube and as your file, the YouTube version is the one shown first; your file is under **more versions**, with the disc mark and **My karaoke files**. If the YouTube version has failed in this party, or this phone reported it, the file moves to the front. When a song can't play, **Try another version?** includes your file.

### Why a song may not appear

- The room's TV is not an allowed screen. Guests only see your files in a room whose TV is allowed.
- The pair isn't complete, or the names don't match (see Problems on the Files page).
- The file was still being copied when the scanner looked (it waits a minute after the last change). Rescan.
- It is shorter than a minute or longer than 15 minutes. Search leaves those out; a song list can still hold them.
- It was hidden in Admin → Library.
- A file stored in a cloud drive that isn't downloaded yet (**Not downloaded yet** on the Files page).
- Files whose names start with a dot, and shortcuts (links), are ignored.

## 10. YouTube Premium and adverts

Encore can't sign in to YouTube. The video player on the TV page is YouTube's own, and it skips adverts only if the browser showing it is signed in to a YouTube account with Premium.

1. On the TV computer, in Chrome (a normal window, not a private one), sign in to youtube.com with the Premium account.
2. On the TV start screen press **Check playback** (also in Admin → **Playback**).
3. Follow **Sign in to YouTube in this browser** (**Open YouTube to sign in**), then **Play test video**. Try two or three (**Try another video**).
4. Answer **Did an ad play?**: **Yes, an ad played** or **No ads**.

The answer is saved in that browser, at that address, with the date. If ads played, the page shows **How to stop the ads**. A "no ads" answer is a good sign, not a promise. When casting from a laptop, run the check on the laptop; a smart TV's own browser needs its own sign-in and check.

> Not yet verified on a real TV computer.

## 11. When something goes wrong

**The TV says "YouTube wouldn't let this video play here".** Some uploads refuse to play outside YouTube. The TV skips to the next song and the singer's phone offers **Try another version?**. If it happens to song after song, look at the address: see the next item.

**"This screen is open at a number address".** The TV page was opened at a number such as `192.168.1.50` instead of a name. Press the button in the message (**Move this screen to …** in a party, **Switch to …** before one). In a party it moves the TV, queue and all. If no button is offered, Encore doesn't know a name for that address: open the name yourself (for example `192.168.1.50.nip.io` with the same port), and ask whoever set it up to add it to `ENCORE_KNOWN_HOSTS`.

**A file song won't play.**
- "This screen isn't allowed to play your own karaoke files yet": allow the screen (section 9).
- "This song's file couldn't be played": the file may have moved, or the TV is not at a home address. Check Admin → Files for problems, and open the TV by its home name.
- A phone says "Songs from the household's own files can't be queued on this TV": the room's TV isn't an allowed screen. Pick a YouTube version, or allow the screen.

**A phone can't connect.**
- Make sure it is on the home Wi-Fi, not mobile data.
- If the QR code's address doesn't open, type the server's number address with the port (for example `http://192.168.1.50:4001`) on the phone and use the room code. Phones may use the number address.
- "Reconnecting to the party..." or "You're offline" at the top: it catches up by itself when the Wi-Fi is back.
- If no phone at all can open the address, the server may be listening on `127.0.0.1` only, or its firewall may block the port ([SETUP.md](SETUP.md), "Troubleshooting"). Some routers also keep Wi-Fi devices apart ("client isolation" or a guest network): the phones and the server must be able to see each other.

**The TV shows the lobby, or the theme picker, again.**
- **The party is still on** with **Carry on the party**: the page reloaded. Press the button.
- The lobby (**Start the party**): the party was never started. Press **Start the party** (on the TV or the host phone).
- **Pick tonight's theme**: the TV went back to the start page. **Don't open a new room**: a new room on this screen ends the party it was running. Use the browser's back button, or open the TV address followed by `/tv/` and the room code.
- **This screen isn't the TV for this party**: the browser lost its memory (cleared, or a different address). On the host phone open **Re-pair the TV** and open that link (or scan its QR code) on the TV. The queue is kept.

**Reactions don't show on the TV.** After Encore has been updated, reload the TV tab (then **Carry on the party**). Phones show their own taps either way.

**The queue stops.**
- Look at the TV: **Offline: waiting for the Wi-Fi** or **Reconnecting...** means it is waiting for the network and carries on by itself.
- Press **Skip this song** on the host phone.
- Reload the TV tab and press **Carry on the party**.
- Check that the TV computer hasn't gone to sleep.
