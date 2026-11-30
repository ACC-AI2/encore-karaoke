import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { ORIGIN } from "./e2e-env";

/**
 * Reactions and the crowd score, end to end on the mock room client: phones
 * send reactions that float up the TV's lane beside the player (never over
 * it), the room rates songs, the TV interstitial shows the last song's
 * verdict, history shows scores, the recap names the crowd favourite.
 *
 * One browser context, four pages: TV (1920x1080), host phone, two guests.
 * Screenshots: set SCREENS_DIR to save react-*.png there.
 */
test.use({ baseURL: ORIGIN });

const SCREENS = process.env.SCREENS_DIR;
const PHONE = { width: 390, height: 844 };
// Songs "play" for 10 s of unpaused time; the host pauses while the test acts,
// then lets them run out (skipped songs aren't rated). interstitialSeconds keeps
// the verdict card up long enough to read.
const TV_PARAMS = "player=fake&fakeSeconds=10&interstitialSeconds=4";

const THEMES = [
  { id: "classic", radio: /Stage/ },
  { id: "christmas", radio: /Christmas/ },
];

const SONGS = {
  lastChristmas: { title: "Last Christmas", query: "last christmas" },
  bohemian: { title: "Bohemian Rhapsody", query: "bohemian" },
  dancingQueen: { title: "Dancing Queen", query: "dancing queen" },
};

type Box = { x: number; y: number; width: number; height: number };
const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function shot(page: Page, name: string) {
  if (!SCREENS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SCREENS}/react-${name}.png` });
}

async function party(browser: Browser, theme: RegExp, params = TV_PARAMS) {
  const context = await browser.newContext();
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto(`/tv?${params}`);
  await tv.getByRole("radio", { name: theme }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  const hostUrl = new URL(href!);
  const host = await context.newPage();
  await host.setViewportSize(PHONE);
  await host.goto(hostUrl.pathname + hostUrl.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await expect(host.getByTestId("remote-host")).toBeVisible();
  return { context, tv, host, code };
}

async function joinGuest(page: Page, code: string, name: string) {
  await page.setViewportSize(PHONE);
  await page.goto(`/join/${code}`);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the party" }).click();
  await expect(page.getByTestId("remote-guest")).toBeVisible();
}

async function addSong(page: Page, song: { title: string; query: string }) {
  await page.getByRole("tab", { name: /Add a song/ }).click();
  const search = page.getByRole("searchbox", { name: "Find a song" });
  await search.fill(song.query);
  await page
    .getByRole("button", { name: `Add ${song.title}`, exact: true })
    .first()
    .click();
  await expect(page.getByTestId("flash")).toContainText(`Added ${song.title}`);
  await search.fill("");
  await search.blur();
}

async function rate(page: Page, stars: number) {
  const row = page.getByTestId("rate-song");
  await row.getByRole("radio", { name: `${stars} stars`, exact: true }).check({ force: true });
  await expect(row.getByRole("radio", { name: `${stars} stars`, exact: true })).toBeChecked();
}

/** Every bubble sits inside the lane, and neither touches the player's box. */
async function assertClearOfPlayer(tv: Page) {
  // One snapshot of every box: bubbles come and go, so never wait on a single one.
  const { player, lane, bubbles } = await tv.evaluate(() => {
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    return {
      player: box(document.querySelector("[data-testid=player-frame]")!),
      lane: box(document.querySelector("[data-testid=reaction-lane]")!),
      bubbles: [...document.querySelectorAll("[data-testid=reaction-bubble]")].map(box),
    };
  });
  expect(intersects(lane, player), "lane clear of the player").toBe(false);
  for (const box of bubbles) {
    expect(intersects(box, player), "bubble clear of the player").toBe(false);
    expect(box.x, "bubble inside the lane").toBeGreaterThanOrEqual(lane.x - 1);
    expect(box.x + box.width, "bubble inside the lane").toBeLessThanOrEqual(
      lane.x + lane.width + 1,
    );
  }
}

async function noErrorFlash(page: Page) {
  await expect(page.locator("[data-testid=flash][data-tone=error]")).toHaveCount(0);
}

/** Host pauses or resumes from the phone's Host tab, then goes back to `tab`. */
async function pauseToggle(host: Page, tv: Page, to: "paused" | "playing", tab = /Queue/) {
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByTestId("host-pause").click();
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", to);
  await host.getByRole("tab", { name: tab }).click();
}

async function tapMany(bar: Locator, n: number) {
  const keys = await bar.getByTestId("react").all();
  for (let i = 0; i < n; i++) await keys[i % keys.length].click({ delay: 0 });
}

for (const theme of THEMES) {
  test(`reactions, crowd score, verdict and favourite: ${theme.id}`, async ({ browser }) => {
    test.setTimeout(150_000);
    const { context, tv, host, code } = await party(browser, theme.radio);
    const nok = await context.newPage();
    await joinGuest(nok, code, "Nok");
    const mai = await context.newPage();
    await joinGuest(mai, code, "Mai");

    // Lobby: no reaction bar, no rating row.
    await expect(nok.getByTestId("reaction-bar")).toHaveCount(0);
    await expect(nok.getByTestId("rating-row")).toHaveCount(0);

    await addSong(nok, SONGS.lastChristmas);
    await addSong(host, SONGS.bohemian);
    await addSong(mai, SONGS.dancingQueen);
    await tv.bringToFront();
    await tv.getByTestId("start-party").click();
    await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
      timeout: 15_000,
    });
    await pauseToggle(host, tv, "paused");

    // Nok's song is on. The bar appears on both of Nok's tabs; Nok can't rate it.
    const bar = nok.getByTestId("reaction-bar");
    await expect(bar).toBeVisible();
    await expect(bar.getByRole("button", { name: "Clap" })).toBeVisible();
    await expect(nok.getByTestId("rate-song")).toHaveCount(0);
    await nok.getByRole("tab", { name: /Queue/ }).click();
    await expect(bar).toBeVisible();
    // The bar sits above the tab bar, inside the window, and the search field stays clear of it.
    const nav = (await nok.getByRole("navigation", { name: "Remote" }).boundingBox())!;
    const barBox = (await bar.boundingBox())!;
    expect(barBox.y + barBox.height).toBeLessThanOrEqual(PHONE.height);
    expect(barBox.y).toBeGreaterThanOrEqual(nav.y);
    await nok.getByRole("tab", { name: /Add a song/ }).click();
    const searchBox = (await nok.getByRole("searchbox", { name: "Find a song" }).boundingBox())!;
    expect(intersects(searchBox, barBox), "search clear of the reactions").toBe(false);

    // Taps reach the TV's lane, beside the player.
    await bar.getByRole("button", { name: "Fire" }).click();
    await mai.getByTestId("reaction-bar").getByRole("button", { name: "Love it" }).click();
    await expect(tv.getByTestId("reaction-bubble").first()).toBeVisible();
    await expect(tv.locator("[data-testid=reaction-bubble][data-emoji='🔥']")).toHaveCount(1);
    await assertClearOfPlayer(tv);

    // Spam from three phones: the limit is swallowed (no error), the lane stays capped.
    await Promise.all([
      tapMany(bar, 14),
      tapMany(mai.getByTestId("reaction-bar"), 14),
      tapMany(host.getByTestId("reaction-bar"), 14),
    ]);
    await noErrorFlash(nok);
    await noErrorFlash(mai);
    await noErrorFlash(host);
    await expect(tv.getByTestId("reaction-bubble").first()).toBeVisible();
    expect(await tv.getByTestId("reaction-bubble").count()).toBeLessThanOrEqual(20);
    await tv.waitForTimeout(600);
    await assertClearOfPlayer(tv);
    await shot(tv, `tv-burst-${theme.id}`);
    await shot(nok, `phone-guest-playing-${theme.id}`);

    // Host and Mai rate Nok's song.
    await expect(mai.getByTestId("rate-song")).toContainText("Rate Nok’s Last Christmas");
    await rate(mai, 4);
    await expect(mai.getByTestId("rating-row")).toContainText("You gave it 4");
    await rate(mai, 5); // tap again to change
    await rate(host, 4);
    await shot(mai, `phone-rating-${theme.id}`);

    // Nok's song ends; the TV interstitial shows the room's verdict on it.
    await pauseToggle(host, tv, "playing");
    const verdict = tv.getByTestId("tv-verdict");
    await expect(verdict).toBeVisible({ timeout: 15_000 });
    await expect(verdict).toContainText("Nok’s Last Christmas");
    await expect(tv.getByTestId("tv-verdict-score")).toContainText("4.5 ★");
    await expect(tv.getByTestId("tv-verdict-score")).toContainText("2 votes");
    await expect(tv.getByTestId("tv-verdict-reactions").locator("li")).not.toHaveCount(0);
    await shot(tv, `tv-interstitial-${theme.id}`);
    await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
      timeout: 10_000,
    });
    await pauseToggle(host, tv, "paused");

    // Nok's phone hears the room's verdict; Nok can rate the host's song now.
    await expect(nok.getByTestId("my-score")).toContainText("The room gave you 4.5 ★");
    await expect(nok.getByTestId("my-score")).toContainText("2 votes");
    await expect(nok.getByTestId("rate-song")).toContainText("Rate Ploy’s Bohemian Rhapsody");
    await shot(nok, `phone-singer-result-${theme.id}`);
    // Mai already rated Nok's song, so Mai is offered the playing song, not a repeat.
    await expect(mai.getByTestId("rate-song")).toContainText("Bohemian Rhapsody");
    await rate(nok, 3);
    // "Not now" hides the row for that song.
    await mai.getByTestId("rating-hide").click();
    await expect(mai.getByTestId("rate-song")).toHaveCount(0);

    // The host's history shows the score.
    await host.getByRole("tab", { name: "Host" }).click();
    await host.getByTestId("history-disclosure").locator("summary").click();
    const sung = host.getByTestId("history-item").filter({ hasText: "Last Christmas" });
    await expect(sung.getByTestId("history-score")).toContainText("4.5 ★");

    // The console at laptop size: the live band with reactions and the rating.
    await host.setViewportSize({ width: 1366, height: 768 });
    await expect(host.getByTestId("host-console")).toBeVisible();
    await expect(host.getByTestId("console-reactions").getByTestId("reaction-bar")).toBeVisible();
    await expect(
      host
        .getByTestId("history-item")
        .filter({ hasText: "Last Christmas" })
        .getByTestId("history-score"),
    ).toContainText("4.5 ★");
    await shot(host, `console-${theme.id}`);
    await host.setViewportSize(PHONE);

    // End of the night: the recap names the crowd favourite (2+ votes).
    await host.getByRole("tab", { name: "Host" }).click();
    await host.getByRole("button", { name: "End the night" }).click();
    await host.getByRole("button", { name: "Yes, end it" }).click();
    const fav = tv.getByTestId("crowd-favourite");
    await expect(fav).toBeVisible();
    await expect(fav).toContainText("Nok’s Last Christmas");
    await expect(fav).toContainText("4.5 ★");
    await expect(tv.getByTestId("recap")).toContainText("sang Last Christmas");
    await shot(tv, `tv-recap-${theme.id}`);
    // The ended room has no reaction bar.
    await expect(nok.getByTestId("room-ended")).toBeVisible();
    await expect(nok.getByTestId("reaction-bar")).toHaveCount(0);
    await expect(nok.getByTestId("crowd-favourite")).toBeVisible();
    await context.close();
  });
}

test("the TV can't rate, and a song with one vote is not the favourite", async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, tv, host, code } = await party(
    browser,
    /Stage/,
    "player=fake&fakeSeconds=6&interstitialSeconds=1",
  );
  const nok = await context.newPage();
  await joinGuest(nok, code, "Nok");
  await addSong(nok, SONGS.lastChristmas);
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 15_000 });
  await expect(tv.getByTestId("rate-song")).toHaveCount(0);
  await expect(tv.getByTestId("reaction-bar")).toHaveCount(0);
  await rate(host, 5);
  await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 15_000 });
  await expect(tv.getByTestId("tv-idle-last")).toContainText("5.0 ★ from 1 vote");
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByRole("button", { name: "End the night" }).click();
  await host.getByRole("button", { name: "Yes, end it" }).click();
  await expect(tv.getByTestId("recap")).toBeVisible();
  await expect(tv.getByTestId("crowd-favourite")).toHaveCount(0);
  await context.close();
});

/* -------------------------------- awards -------------------------------- */

test("awards on the recap: on the TV, and each phone sees its own", async ({ browser }) => {
  test.setTimeout(150_000);
  const { context, tv, host, code } = await party(
    browser,
    /Stage/,
    "player=fake&fakeSeconds=6&interstitialSeconds=1",
  );
  const nok = await context.newPage();
  await joinGuest(nok, code, "Nok");
  const mai = await context.newPage();
  await joinGuest(mai, code, "Mai");

  // Nok sings twice (first, and most songs); two Traditional songs (most-sung artist).
  await addSong(nok, SONGS.lastChristmas);
  await addSong(host, { title: "Jingle Bells", query: "jingle bells" });
  await addSong(nok, { title: "Auld Lang Syne", query: "auld lang" });
  await addSong(mai, SONGS.bohemian);
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
    timeout: 15_000,
  });
  // Two votes on Nok's first song: top-rated singer and crowd favourite.
  await pauseToggle(host, tv, "paused");
  await rate(mai, 5);
  await rate(host, 4);
  await pauseToggle(host, tv, "playing");
  await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 90_000 });

  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByRole("button", { name: "End the night" }).click();
  await host.getByRole("button", { name: "Yes, end it" }).click();

  // The TV: every award, nobody marked as "you".
  const awards = tv.getByTestId("awards");
  await expect(awards).toBeVisible();
  const award = (page: Page, id: string) => page.locator(`[data-testid=award][data-award=${id}]`);
  await expect(award(tv, "first-on-mic")).toContainText("Nok");
  await expect(award(tv, "first-on-mic")).toContainText("opened with Last Christmas");
  await expect(award(tv, "most-songs")).toContainText("Nok");
  await expect(award(tv, "most-songs")).toContainText("2 songs");
  await expect(award(tv, "top-rated")).toContainText("Nok");
  await expect(award(tv, "top-rated")).toContainText("4.5 ★");
  await expect(award(tv, "most-sung-artist")).toContainText("Traditional");
  await expect(award(tv, "most-sung-artist")).toContainText("2 songs");
  await expect(tv.getByTestId("crowd-favourite")).toContainText("Nok’s Last Christmas");
  await expect(tv.getByTestId("award-mine")).toHaveCount(0);
  await expect(tv.getByTestId("recap")).toContainText("4 songs from 3 singers.");
  if (SCREENS) {
    await tv.waitForTimeout(400);
    await tv.screenshot({ path: `${SCREENS}/awards-tv.png` });
  }

  // Nok's phone: Nok's awards say so; the artist card is nobody's.
  await nok.bringToFront();
  await expect(nok.getByTestId("room-ended")).toBeVisible();
  for (const id of ["first-on-mic", "most-songs", "top-rated"]) {
    await expect(award(nok, id)).toHaveAttribute("data-mine", "true");
    await expect(award(nok, id).getByTestId("award-mine")).toHaveText("That’s you!");
  }
  await expect(award(nok, "most-sung-artist")).not.toHaveAttribute("data-mine");
  await expect(nok.getByTestId("crowd-favourite")).toHaveAttribute("data-mine", "true");
  if (SCREENS) {
    await nok.getByTestId("awards").scrollIntoViewIfNeeded();
    await nok.waitForTimeout(400);
    await nok.screenshot({ path: `${SCREENS}/awards-phone.png` });
    await nok.screenshot({ path: `${SCREENS}/awards-phone-full.png`, fullPage: true });
  }

  // Mai's phone: the same awards, none of them Mai's.
  await expect(mai.getByTestId("room-ended")).toBeVisible();
  await expect(award(mai, "most-songs")).toContainText("Nok");
  await expect(mai.getByTestId("award-mine")).toHaveCount(0);
  await context.close();
});

/* --------------------------- report a problem --------------------------- */

const LONG_PARAMS = "player=fake&fakeSeconds=600&interstitialSeconds=1";
const LAST_CHRISTMAS = "JRNs1yGfbsU";
const LAST_CHRISTMAS_EASY = "ff_XDOPQYOQ"; // the mock's YouTube results hold a second version

async function reportShot(page: Page, name: string) {
  if (!SCREENS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SCREENS}/report-${name}.png` });
}

/** The point in the middle of the TV's player is the player's own: nothing is drawn on it. */
async function playerUncovered(tv: Page) {
  const covered = await tv.evaluate(() => {
    const frame = document.querySelector("[data-testid=player-frame]")!;
    const r = frame.getBoundingClientRect();
    const points = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + 8, r.top + 8],
      [r.right - 8, r.bottom - 8],
      [r.right - 8, r.top + 8],
    ];
    return points.filter(([x, y]) => !frame.contains(document.elementFromPoint(x, y))).length;
  });
  expect(covered, "nothing over the TV player").toBe(0);
}

/** Put a second version of Last Christmas in the mock catalogue (a YouTube search saves it). */
async function seedSecondVersion(page: Page) {
  await page.getByRole("tab", { name: /Add a song/ }).click();
  await page.getByRole("searchbox", { name: "Find a song" }).fill("last christmas");
  await page.getByRole("button", { name: "Search YouTube" }).click();
  await expect(page.getByText("Easy Karaoke").first()).toBeVisible();
  await page.getByRole("searchbox", { name: "Find a song" }).fill("");
}

async function mockReports(page: Page) {
  return page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("encore:mock:reports") ?? "[]") as {
        videoId: string;
        reason: string;
        note: string | null;
      }[],
  );
}

test("a guest reports the playing song: reasons, note limit, keyboard, replaces", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, tv, host, code } = await party(browser, /Stage/, LONG_PARAMS);
  const nok = await context.newPage();
  await joinGuest(nok, code, "Nok");
  await addSong(nok, SONGS.lastChristmas);
  await addSong(host, SONGS.bohemian);
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 15_000 });

  await nok.getByRole("tab", { name: /Queue/ }).click();
  const open = nok.getByRole("button", { name: "Report a problem with Last Christmas" });
  // Keyboard: open, reason, note, send.
  await open.focus();
  await nok.keyboard.press("Enter");
  const dialog = nok.locator("[data-testid=report-dialog][open]");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Report a problem" })).toBeVisible();
  const reason = dialog.getByLabel("What’s wrong?");
  await expect(reason).toBeFocused();
  // Sending without a reason asks for one.
  await dialog.getByRole("button", { name: "Send report" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Pick what’s wrong first.");
  await reason.focus();
  await reason.selectOption("advert");
  await expect(reason.locator("option:checked")).toHaveText("It’s an advert");
  await nok.keyboard.press("Tab");
  const note = dialog.getByLabel(/Anything to add/);
  await expect(note).toBeFocused();
  // The note stops at 200 characters, and says so near the limit.
  await note.fill("x".repeat(250));
  await expect(note).toHaveValue("x".repeat(200));
  await expect(dialog.getByTestId("report-count")).toHaveText("0 characters left");
  await note.fill("An advert plays for a minute before the song.");
  await expect(dialog.getByTestId("report-count")).toHaveText("");
  await reportShot(nok, "phone-dialog");
  await nok.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Send report" })).toBeFocused();
  await nok.keyboard.press("Enter");
  await expect(dialog.getByTestId("report-thanks")).toHaveText(
    "Thanks. The host’s library keeper will take a look.",
  );
  // Guests aren't offered a skip.
  await expect(dialog.getByTestId("report-skip-offer")).toHaveCount(0);
  await reportShot(nok, "phone-thanks");
  await nok.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const reported = nok.getByRole("button", { name: "Reported: Last Christmas. Change the report" });
  await expect(reported).toHaveText("Reported");
  await expect(reported).toBeFocused();

  // Again, with another reason: it replaces the first, quietly.
  await reported.click();
  await expect(dialog.getByLabel("What’s wrong?")).toHaveValue("advert");
  await dialog.getByLabel("What’s wrong?").selectOption("wont_play");
  await dialog.getByRole("button", { name: "Send report" }).click();
  await expect(dialog.getByTestId("report-thanks")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await noErrorFlash(nok);
  const reports = (await mockReports(nok)).filter((r) => r.videoId === LAST_CHRISTMAS);
  expect(reports).toHaveLength(1);
  expect(reports[0].reason).toBe("wont_play");

  // Cancel sends nothing.
  await reported.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  await playerUncovered(tv);
  await context.close();
});

test("the host reports and skips; another version goes next for the same singer", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { context, tv, host, code } = await party(browser, /Christmas/, LONG_PARAMS);
  const nok = await context.newPage();
  await joinGuest(nok, code, "Nok");
  const mai = await context.newPage();
  await joinGuest(mai, code, "Mai");
  await seedSecondVersion(nok);
  await nok.getByRole("searchbox", { name: "Find a song" }).fill("last christmas");
  await nok.getByRole("button", { name: "Add Last Christmas", exact: true }).first().click();
  await expect(nok.getByTestId("flash")).toContainText("Added Last Christmas");
  await addSong(mai, SONGS.dancingQueen);
  await addSong(host, SONGS.bohemian);
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  const player = tv.getByTestId("fake-player");
  await expect(player).toHaveAttribute("data-video-id", LAST_CHRISTMAS, { timeout: 15_000 });

  await host.getByRole("tab", { name: /Queue/ }).click();
  await host.getByRole("button", { name: "Report a problem with Last Christmas" }).click();
  const dialog = host.locator("[data-testid=report-dialog][open]");
  await dialog.getByLabel("What’s wrong?").selectOption("advert");
  await dialog.getByRole("button", { name: "Send report" }).click();
  await expect(dialog.getByTestId("report-skip-offer")).toContainText("Skip this song too?");
  await reportShot(host, "phone-host-skip-offer");
  await dialog.getByRole("button", { name: "Skip it" }).click();

  // Exactly one song skipped: Dancing Queen is on, Bohemian Rhapsody still waits.
  await expect(player).toHaveAttribute("data-video-id", /Ge01y3IRrXE/, { timeout: 10_000 });
  // The dialog stays about the reported song, though the card below moved on.
  await expect(dialog.locator("header")).toContainText("Last Christmas");
  await expect(dialog.locator("header")).not.toContainText("Dancing Queen");
  const offer = dialog.getByTestId("replacement-offer");
  await expect(offer.getByRole("heading", { name: "Try another version?" })).toBeVisible();
  const options = offer.getByTestId("replacement");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("Easy Karaoke");
  await reportShot(host, "phone-host-replacement");
  await options
    .first()
    .getByRole("button", { name: /Play the Easy Karaoke version of Last Christmas for Nok/ })
    .click();
  await expect(dialog.getByTestId("replacement-done")).toHaveText(
    "Last Christmas is next for Nok.",
  );

  // On the TV: the replacement is next, for Nok; one skip in the history.
  const next = tv.getByTestId("tv-up-next").locator("li").first();
  await expect(next).toContainText("Nok");
  await expect(next).toContainText("Last Christmas");
  await expect(tv.getByTestId("tv-up-next")).toContainText("Bohemian Rhapsody");
  const firstQueued = host.getByTestId("queue-item").first();
  await dialog.getByRole("button", { name: "OK" }).click();
  await expect(dialog).toBeHidden();
  await expect(firstQueued).toContainText("Last Christmas");
  await expect(firstQueued).toContainText("Nok");
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByTestId("history-disclosure").locator("summary").click();
  await expect(host.locator("[data-testid=history-item][data-status=skipped]")).toHaveCount(1);
  await expect(
    host
      .getByTestId("history-item")
      .filter({ hasText: "Last Christmas" })
      .getByTestId("report-open"),
  ).toHaveText("Reported");

  // No other version of Dancing Queen: a plain message and nothing more.
  await host.getByRole("button", { name: "Skip this song" }).click();
  await host.getByRole("button", { name: "Yes, skip it" }).click();
  await expect(player).toHaveAttribute("data-video-id", LAST_CHRISTMAS_EASY, { timeout: 10_000 });
  await host.getByRole("button", { name: "Find another version of Dancing Queen for Mai" }).click();
  await expect(host.getByTestId("replacement-none")).toHaveText("No other version in the library.");
  await expect(host.getByTestId("replacement")).toHaveCount(0);

  // The console: the report control beside the now-playing strip, as a centred dialog.
  await host.setViewportSize({ width: 1366, height: 768 });
  await expect(host.getByTestId("host-console")).toBeVisible();
  await host
    .getByTestId("console-now")
    .getByRole("button", { name: "Report a problem with Last Christmas" })
    .click();
  await expect(host.locator("[data-testid=report-dialog][open]")).toBeVisible();
  await host
    .locator("[data-testid=report-dialog][open]")
    .getByLabel("What’s wrong?")
    .selectOption("bad_quality");
  await reportShot(host, "console-dialog");
  await host
    .locator("[data-testid=report-dialog][open]")
    .getByRole("button", { name: "Cancel" })
    .click();
  await playerUncovered(tv);
  await context.close();
});

test("a song that couldn't play: its singer is offered another version", async ({ browser }) => {
  test.setTimeout(90_000);
  const { context, tv, host, code } = await party(
    browser,
    /Stage/,
    `player=fake&fakeSeconds=600&interstitialSeconds=1&fakeFail=${LAST_CHRISTMAS}`,
  );
  const nok = await context.newPage();
  await joinGuest(nok, code, "Nok");
  await seedSecondVersion(nok);
  await nok.getByRole("searchbox", { name: "Find a song" }).fill("last christmas");
  await nok.getByRole("button", { name: "Add Last Christmas", exact: true }).first().click();
  await expect(nok.getByTestId("flash")).toContainText("Added Last Christmas");
  await nok.getByRole("searchbox", { name: "Find a song" }).fill("");
  await addSong(host, SONGS.bohemian);
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", "yvEcMrstp80", {
    timeout: 20_000,
  });

  const notice = nok.getByTestId("failed-notice");
  await expect(notice).toContainText("Your song couldn’t play");
  const option = notice.getByTestId("replacement");
  await expect(option).toHaveCount(1);
  await expect(option).toContainText("Easy Karaoke");
  await reportShot(nok, "phone-failed-offer");
  await option
    .getByRole("button", { name: /Queue the Easy Karaoke version of Last Christmas/ })
    .click();
  await expect(notice.getByTestId("replacement-done")).toHaveText(
    "Last Christmas is back in the queue for you.",
  );
  await nok.getByRole("tab", { name: /Queue/ }).click();
  const mine = nok.locator("[data-testid=queue-item][data-mine]");
  await expect(mine).toHaveCount(1);
  await expect(mine).toContainText("Last Christmas");
  await expect(tv.getByTestId("tv-up-next")).toContainText("Last Christmas");
  // The host's history offers the same for the failed row.
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByTestId("history-disclosure").locator("summary").click();
  await expect(
    host.getByRole("button", { name: "Find another version of Last Christmas for Nok" }),
  ).toBeVisible();
  await context.close();
});
