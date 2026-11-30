import { expect, test, type Browser, type Page } from "@playwright/test";
import { ORIGIN } from "./e2e-env";

/**
 * The host console (/host/CODE on a laptop or iPad) and the host powers it
 * adds: drag and keyboard reorder, adding for someone else, song lists,
 * history, inviting, removing a guest. All on the mock room client, one
 * browser context (shared storage), TV on the fake player.
 *
 * Origin: E2E_ORIGIN, else localhost. Run it by name so links match the TV's,
 * for example E2E_ORIGIN=http://karaoke-box.example.ts.net:4001
 * Screenshots: set SCREENS_DIR to save console-*.png there.
 */
test.use({ baseURL: ORIGIN });

const SCREENS = process.env.SCREENS_DIR;
const PHONE = { width: 390, height: 844 };
const TV_PARAMS = "player=fake&fakeSeconds=600&interstitialSeconds=1";
const THEMES = [
  { id: "classic", radio: /Stage/ },
  { id: "christmas", radio: /Christmas/ },
  { id: "new-year", radio: /New Year/ },
];

const SONGS = {
  lastChristmas: { title: "Last Christmas", query: "last christmas" },
  jingleBells: { title: "Jingle Bells", query: "jingle" },
  dancingQueen: { title: "Dancing Queen", query: "dancing queen" },
  bohemian: { title: "Bohemian Rhapsody", query: "bohemian" },
  silentNight: { title: "Silent Night", query: "silent night" },
};

async function shot(page: Page, name: string) {
  if (!SCREENS) return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SCREENS}/console-${name}.png` });
}

/** TV creates a room in `theme`; the host claims it through the TV's host QR at `viewport`. */
async function party(browser: Browser, theme: RegExp, viewport: { width: number; height: number }) {
  const context = await browser.newContext();
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1280, height: 720 });
  await tv.goto(`/tv?${TV_PARAMS}`);
  await tv.getByRole("radio", { name: theme }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  const hostUrl = new URL(href!);
  const host = await context.newPage();
  await host.setViewportSize(viewport);
  await host.goto(hostUrl.pathname + hostUrl.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  return { context, tv, host, code };
}

async function joinGuest(page: Page, code: string, name: string) {
  await page.setViewportSize(PHONE);
  await page.goto(`/join/${code}`);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the party" }).click();
  await expect(page.getByTestId("remote-guest")).toBeVisible();
}

/** Search and add, phone or console. `as` is the Add button's extra "for NAME". */
async function addSong(page: Page, song: { title: string; query: string }, as?: string) {
  const tab = page.getByRole("tab", { name: /Add a song/ });
  if (await tab.isVisible()) await tab.click();
  await page.getByRole("searchbox", { name: "Find a song" }).fill(song.query);
  const name = as ? `Add ${song.title} for ${as}` : `Add ${song.title}`;
  await page.getByRole("button", { name, exact: true }).first().click();
  await expect(page.getByTestId("flash")).toContainText(`Added ${song.title}`);
  await page.getByRole("searchbox", { name: "Find a song" }).fill("");
}

async function noSideScroll(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over, "page scrolls sideways").toBeLessThanOrEqual(0);
}

/** Inside the window horizontally, with some of it showing. */
async function inView(page: Page, testId: string) {
  const box = await page.getByTestId(testId).boundingBox();
  const vp = page.viewportSize()!;
  expect(box, `${testId} is drawn`).not.toBeNull();
  expect(box!.x, `${testId} left edge`).toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, `${testId} right edge`).toBeLessThanOrEqual(vp.width + 1);
  expect(box!.width, `${testId} width`).toBeGreaterThan(280);
}

const LAYOUTS = [
  { name: "1366", size: { width: 1366, height: 768 }, columns: 3 },
  { name: "1024", size: { width: 1024, height: 768 }, columns: 2 },
  { name: "ipad-820", size: { width: 820, height: 1180 }, columns: 2 },
];

for (const theme of THEMES) {
  test(`console layout: ${theme.id} at laptop and iPad sizes`, async ({ browser }) => {
    test.setTimeout(120_000);
    const { context, tv, host, code } = await party(browser, theme.radio, LAYOUTS[0].size);
    await expect(host.getByTestId("host-console")).toBeVisible();
    await shot(host, `${theme.id}-lobby-1366`);

    const guest = await context.newPage();
    await joinGuest(guest, code, "Nok");
    await addSong(guest, SONGS.lastChristmas);
    await addSong(guest, SONGS.jingleBells);
    await addSong(host, SONGS.bohemian);
    await tv.getByTestId("start-party").click();
    await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 10_000 });
    await expect(host.getByTestId("console-now-singer")).toHaveText("Nok");

    for (const layout of LAYOUTS) {
      await host.setViewportSize(layout.size);
      await expect(host.getByTestId("host-console")).toBeVisible();
      await noSideScroll(host);
      await inView(host, "pane-add");
      await inView(host, "pane-queue");
      await expect(host.getByTestId("console-now")).toBeInViewport();
      await expect(host.getByRole("button", { name: "Skip this song" })).toBeInViewport();
      // Three columns: the room pane is on screen. Two: it is under the queue, a scroll away.
      if (layout.columns === 3) await expect(host.getByTestId("people")).toBeInViewport();
      await shot(host, `${theme.id}-${layout.name}`);
      await host.getByTestId("people").scrollIntoViewIfNeeded();
      await expect(host.getByTestId("people")).toBeInViewport();
      await inView(host, "pane-room");
      await host.getByTestId("invite").scrollIntoViewIfNeeded();
      await expect(host.getByTestId("invite")).toBeInViewport();
      await shot(host, `${theme.id}-${layout.name}-room`);
    }

    // A phone on its side keeps the phone remote; a phone upright too.
    for (const size of [{ width: 844, height: 390 }, PHONE]) {
      await host.setViewportSize(size);
      await expect(host.getByTestId("remote-host")).toBeVisible();
      await expect(host.getByTestId("host-console")).toHaveCount(0);
      await noSideScroll(host);
    }
    await shot(host, `${theme.id}-phone-390`);

    // The guest on a laptop: add and queue side by side, no tabs.
    await guest.setViewportSize({ width: 1366, height: 768 });
    await expect(guest.getByTestId("remote-guest")).toHaveAttribute("data-layout", "wide");
    await expect(guest.getByRole("tablist")).toHaveCount(0);
    await expect(guest.getByTestId("queue-panel")).toBeInViewport();
    await expect(guest.getByRole("searchbox", { name: "Find a song" })).toBeInViewport();
    await noSideScroll(guest);
    await shot(guest, `${theme.id}-guest-wide-1366`);
    await context.close();
  });
}

test("host console: reorder, add for someone, lists, history, invite, remove a guest", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { context, tv, host, code } = await party(browser, /Christmas/, {
    width: 1366,
    height: 768,
  });
  await expect(host.getByTestId("host-console")).toBeVisible();
  const guest = await context.newPage();
  await joinGuest(guest, code, "Nok");

  // Nok queues three, the host one. The first plays; three wait: JB, DQ, BR.
  await addSong(guest, SONGS.lastChristmas);
  await addSong(guest, SONGS.jingleBells);
  await addSong(guest, SONGS.dancingQueen);
  await addSong(host, SONGS.bohemian);
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 10_000 });
  const upNext = tv.getByTestId("tv-up-next").locator("li");
  await expect(upNext.first()).toContainText(SONGS.jingleBells.title);

  const queue = host.getByTestId("pane-queue").getByTestId("queue-item");
  await expect(queue).toHaveCount(3);

  // Drag Bohemian Rhapsody (third) to the top, once the "Added" toast (which
  // can sit over the queue column's lower rows) has gone.
  await expect(host.getByTestId("flash")).toHaveCount(0, { timeout: 6000 });
  const handle = queue.nth(2).getByTestId("drag-handle");
  const from = (await handle.boundingBox())!;
  const top = (await queue.first().boundingBox())!;
  await host.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await host.mouse.down();
  await host.mouse.move(from.x + from.width / 2, top.y + 4, { steps: 12 });
  await expect(queue.nth(2)).toHaveAttribute("style", /translateY/);
  await shot(host, "christmas-dragging");
  await host.mouse.up();
  await expect(upNext.first()).toContainText(SONGS.bohemian.title);
  await expect(queue.first()).toContainText(SONGS.bohemian.title);

  // Keyboard: Dancing Queen (third now) moves up one with its arrow button.
  const up = host.getByRole("button", { name: `Move ${SONGS.dancingQueen.title}, Nok up` });
  await up.focus();
  await host.keyboard.press("Enter");
  await expect(upNext.nth(1)).toContainText(SONGS.dancingQueen.title);
  await expect(upNext.nth(2)).toContainText(SONGS.jingleBells.title);

  // "Play next" on the last one.
  await host.getByRole("button", { name: `Play ${SONGS.jingleBells.title}, Nok next` }).click();
  await expect(upNext.first()).toContainText(SONGS.jingleBells.title);

  // Add for someone else: Grandma has no phone.
  await host.getByRole("button", { name: "Add for someone else" }).click();
  await host.getByLabel("Singer").fill("Grandma");
  await addSong(host, SONGS.silentNight, "Grandma");
  await expect(host.getByTestId("flash")).toHaveCount(1);
  await expect(tv.getByTestId("tv-up-next")).toContainText("Grandma");
  await expect(queue.filter({ hasText: SONGS.silentNight.title })).toContainText("Grandma");
  // ...or from the people pane, for someone in the room.
  await host.getByRole("button", { name: "Back to me" }).click();
  await host.getByRole("button", { name: "Add a song for Nok" }).click();
  await expect(host.getByLabel("Singer")).toHaveValue("Nok");
  await expect(host.getByRole("searchbox", { name: "Find a song" })).toBeFocused();
  await host.getByRole("button", { name: "Back to me" }).click();

  // Song lists in the console: open one, add a song with one tap.
  const lists = host.getByTestId("song-lists");
  await expect(lists.getByTestId("song-list-card").first()).toBeVisible();
  await lists.getByTestId("song-list-card").first().click();
  const open = host.getByTestId("song-list-open");
  await expect(open.getByTestId("song-row").first()).toBeVisible();
  await shot(host, "christmas-list-open");
  const add = open.getByRole("button", { name: /^Add / }).first();
  const label = (await add.getAttribute("aria-label"))!.replace(/^Add /, "");
  await add.click();
  await expect(host.getByTestId("flash")).toContainText(`Added ${label}`);
  await host.getByRole("button", { name: "All song lists" }).click();
  await expect(host.getByTestId("song-lists")).toBeVisible();

  // Song lists on the guest's phone too.
  await guest.getByRole("tab", { name: /Add a song/ }).click();
  await guest.getByTestId("song-list-card").first().click();
  const guestAdd = guest
    .getByTestId("song-list-open")
    .getByRole("button", { name: /^Add / })
    .first();
  await guestAdd.click();
  await expect(guest.getByTestId("flash")).toContainText("Added");

  // Skip from the strip; it lands in history with "Queue again".
  await host.getByRole("button", { name: "Skip this song" }).click();
  await host.getByRole("button", { name: "Yes, skip it" }).click();
  await expect(host.getByTestId("console-now-singer")).toHaveText("Nok", { timeout: 10_000 });
  const history = host.getByTestId("history");
  await expect(history.getByTestId("history-item").first()).toHaveAttribute(
    "data-status",
    "skipped",
  );
  await history
    .getByRole("button", { name: `Queue ${SONGS.lastChristmas.title} again for Nok` })
    .click();
  await expect(host.getByTestId("flash")).toContainText(
    `Queued ${SONGS.lastChristmas.title} again for Nok`,
  );

  // Invite: code, join link and the host link for a second device.
  const invite = host.getByTestId("invite");
  await expect(invite.getByLabel(`Room code ${code.split("").join(" ")}`)).toBeVisible();
  await expect(invite.getByRole("textbox", { name: "Join link" })).toHaveValue(
    new RegExp(`/join/${code}$`),
  );
  await host.getByTestId("host-link").locator("summary").click();
  await expect(host.getByRole("textbox", { name: "Host link" })).toHaveValue(
    new RegExp(`/host/${code}#key=`),
  );
  await invite.getByRole("button", { name: "Copy" }).click();
  await expect(invite.getByText(/^(Copied|Selected)\. /)).toBeVisible();

  // Remove Nok: asked first, in the page. Nok's waiting songs go; the phone says why.
  const people = host.getByTestId("people");
  const nok = people.getByTestId("person").filter({ hasText: "Nok" });
  await expect(nok.getByTestId("person-waiting")).not.toHaveText("No songs waiting");
  await people.getByRole("button", { name: "Remove Nok from the party" }).click();
  await expect(people.getByRole("group", { name: "Confirm removing Nok" })).toBeVisible();
  await shot(host, "christmas-remove-confirm");
  await people.getByRole("button", { name: "Yes, remove" }).click();
  await expect(host.getByTestId("flash")).toContainText("Removed Nok from the party");
  await expect(people.getByTestId("person").filter({ hasText: "Nok" })).toHaveCount(0);

  await expect(guest.getByTestId("problem")).toHaveAttribute("data-error", "removed");
  await expect(guest.getByRole("heading", { name: "You're out of this party" })).toBeVisible();
  await expect(guest.getByText("The host removed this phone from the party.")).toBeVisible();
  // No retry loop: the message stays put.
  await guest.waitForTimeout(2000);
  await expect(guest.getByTestId("problem")).toHaveAttribute("data-error", "removed");
  await shot(guest, "christmas-guest-removed");

  // Nok's own waiting songs are gone from the TV and the desk. (The one the
  // host queued again under Nok's name belongs to the host, so it stays.)
  for (const title of [SONGS.jingleBells.title, SONGS.dancingQueen.title]) {
    await expect(tv.getByTestId("tv-up-next")).not.toContainText(title);
    await expect(queue.filter({ hasText: title })).toHaveCount(0);
  }
  await shot(host, "christmas-after-remove");
  await context.close();
});

test("phone host: people, invite and adding for someone else fit the Host tab", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, tv, host, code } = await party(browser, /Stage/, PHONE);
  await expect(host.getByTestId("remote-host")).toBeVisible();
  const guest = await context.newPage();
  await joinGuest(guest, code, "Nok");

  // Add for someone else from the phone.
  await host.getByRole("button", { name: "Add for someone else" }).click();
  await host.getByRole("button", { name: "Nok", pressed: false }).click();
  await addSong(host, SONGS.dancingQueen, "Nok");
  await host.getByRole("button", { name: "Back to me" }).click();
  await addSong(host, SONGS.bohemian);
  await expect(tv.getByText("2 songs are waiting")).toBeVisible();

  // The queue has drag grips for the host; the guest's phone has none.
  await host.getByRole("tab", { name: /Queue/ }).click();
  await expect(
    host.getByTestId("queue-item").filter({ hasText: SONGS.dancingQueen.title }),
  ).toContainText("Nok");
  await expect(host.getByTestId("drag-handle")).toHaveCount(2);
  await guest.getByRole("tab", { name: /Queue/ }).click();
  await expect(guest.getByTestId("queue-item")).toHaveCount(2);
  await expect(guest.getByTestId("drag-handle")).toHaveCount(0);

  await host.getByRole("tab", { name: "Host" }).click();
  await expect(host.getByTestId("people")).toContainText("Nok");
  await expect(host.getByTestId("invite").getByRole("textbox", { name: "Join link" })).toHaveValue(
    new RegExp(`/join/${code}$`),
  );
  await noSideScroll(host);
  await host.getByTestId("people").scrollIntoViewIfNeeded();
  await shot(host, "phone-host-people");
  await context.close();
});
