import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { ORIGIN } from "./e2e-env";

/**
 * Songs a host queues for someone in the room, and the host code: a new code,
 * and taking host powers away. On the mock room client, one browser context
 * (the mock's rooms live in that context's storage); each tab is its own
 * device unless a test copies a device identity on purpose.
 */
test.use({ baseURL: ORIGIN });

const PHONE = { width: 390, height: 844 };
const DESK = { width: 1366, height: 768 };
const TV_PARAMS = "player=fake&fakeSeconds=600&interstitialSeconds=1";
/** The mock keeps each tab's device id here (src/lib/room/mock-client.ts). */
const DEVICE_KEY = "encore:mock:device";

const SONGS = {
  bohemian: { title: "Bohemian Rhapsody", query: "bohemian" },
  lastChristmas: { title: "Last Christmas", query: "last christmas" },
  dancingQueen: { title: "Dancing Queen", query: "dancing queen" },
};

async function party(browser: Browser, hostViewport = PHONE) {
  const context = await browser.newContext();
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1280, height: 720 });
  await tv.goto(`/tv?${TV_PARAMS}`);
  await tv.getByRole("radio", { name: /Stage/ }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const hostLink = await tvHostLink(tv);
  const host = await claim(context, hostLink, "Ploy", hostViewport);
  return { context, tv, host, code, hostLink };
}

/** The link in the TV's host QR. */
async function tvHostLink(tv: Page): Promise<string> {
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  return href!;
}

async function claim(context: BrowserContext, link: string, name: string, viewport = PHONE) {
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  // Storage is shared in this context: forget the last name used, so this
  // device is asked for its own.
  await page.addInitScript(() => localStorage.removeItem("encore:profile"));
  const url = new URL(link);
  await page.goto(url.pathname + url.hash);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Take the host controls" }).click();
  return page;
}

async function joinGuest(context: BrowserContext, code: string, name: string) {
  const page = await context.newPage();
  await page.setViewportSize(PHONE);
  await page.goto(`/join/${code}`);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the party" }).click();
  await expect(page.getByTestId("remote-guest")).toBeVisible();
  return page;
}

async function addSong(page: Page, song: { title: string; query: string }, forName?: string) {
  const tab = page.getByRole("tab", { name: /Add a song/ });
  if (await tab.isVisible()) await tab.click();
  await page.getByRole("searchbox", { name: "Find a song" }).fill(song.query);
  const name = forName ? `Add ${song.title} for ${forName}` : `Add ${song.title}`;
  await page.getByRole("button", { name, exact: true }).first().click();
  await expect(page.getByTestId("flash")).toContainText(`Added ${song.title}`);
  await page.getByRole("searchbox", { name: "Find a song" }).fill("");
}

test("a song the host adds for a guest is the guest's: up next, theirs to remove", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, tv, host, code } = await party(browser);
  const nok = await joinGuest(context, code, "Nok");

  // The host sings first, then queues one for Nok by picking her.
  await addSong(host, SONGS.bohemian);
  await host.getByRole("button", { name: "Add for someone else" }).click();
  await host
    .getByRole("group", { name: "People in the room" })
    .getByRole("button", { name: "Nok" })
    .click();
  await expect(host.getByTestId("singer-hint")).toContainText(
    "Their phone tells them when it's their turn",
  );
  await addSong(host, SONGS.lastChristmas, "Nok");
  await expect(host.getByTestId("flash")).toContainText(
    `Added ${SONGS.lastChristmas.title} for Nok`,
  );

  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 10_000 });

  // Nok's phone: "You're up next", although the host added it.
  await expect(nok.getByTestId("turn-banner")).toHaveAttribute("data-turn", "next");
  await expect(nok.getByTestId("turn-banner")).toContainText(SONGS.lastChristmas.title);
  // The TV's running order lists it under Nok.
  await expect(tv.getByTestId("tv-up-next")).toContainText("Nok");

  // Nok's queue: hers ("(you)"), and she may remove it.
  await nok.getByRole("tab", { name: /Queue/ }).click();
  const row = nok.getByTestId("queue-item").filter({ hasText: SONGS.lastChristmas.title });
  await expect(row).toContainText("Nok (you)");
  await expect(row).toHaveAttribute("data-mine", "true");
  await row.getByRole("button", { name: `Remove ${SONGS.lastChristmas.title}, Nok` }).click();
  await row.getByRole("button", { name: "Yes, remove it" }).click();
  await expect(nok.getByTestId("flash")).toContainText(`Removed ${SONGS.lastChristmas.title}`);
  await expect(tv.getByTestId("tv-up-next")).not.toContainText(SONGS.lastChristmas.title);
  await expect(nok.getByTestId("turn-banner")).toHaveCount(0);
  await context.close();
});

test("a new host code: the old link is refused, the new one works, the TV's QR follows", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { context, tv, host, hostLink } = await party(browser, DESK);
  await expect(host.getByTestId("host-console")).toBeVisible();

  const panel = host.getByTestId("host-link");
  await panel.locator("summary").click();
  const link = panel.getByRole("textbox", { name: "Host link" });
  await expect(link).toHaveValue(hostLink);
  await panel.getByRole("button", { name: "New host code" }).click();
  await expect(panel.getByTestId("new-host-code-confirm")).toContainText(
    "The old host QR and link stop working.",
  );
  await panel.getByRole("button", { name: "Yes, new code" }).click();
  await expect(host.getByTestId("flash")).toContainText("New host code made");
  await expect(link).not.toHaveValue(hostLink);
  const fresh = await link.inputValue();
  expect(fresh).toMatch(/\/host\/[A-Z]{4}#key=/);

  // The TV's own host link changes to the new code (with a host in the room
  // the TV shows "Host from this device too" rather than the big QR).
  const key = new URL(fresh).hash;
  await expect
    .poll(() => tv.getByTestId("host-here").first().getAttribute("href"))
    .toMatch(new RegExp(`${key}$`));

  // The old link no longer makes anyone a host.
  const old = await claim(context, hostLink, "Mallory");
  await expect(old.getByText("That host code didn't work.", { exact: false })).toBeVisible();
  await expect(old.getByTestId("remote-host")).toHaveCount(0);

  // The new one does.
  const mai = await claim(context, fresh, "Mai");
  await expect(mai.getByTestId("remote-host")).toBeVisible();
  await expect(mai.getByRole("tab", { name: "Host" })).toBeVisible();
  await context.close();
});

/**
 * The TV's own controls: the host console opened on the TV's device ("Host
 * from this device"). With the real backend that tab is the TV; the mock gives
 * every tab its own device, so this copies the TV tab's device id into it.
 */
async function tvConsole(context: BrowserContext, tv: Page, code: string) {
  const device = await tv.evaluate((key) => sessionStorage.getItem(key), DEVICE_KEY);
  expect(device).toBeTruthy();
  const page = await context.newPage();
  await page.setViewportSize(DESK);
  await page.addInitScript(([key, id]) => sessionStorage.setItem(key, id), [
    DEVICE_KEY,
    device!,
  ] as const);
  await page.goto(`/host/${code}`);
  await expect(page.getByTestId("host-console")).toBeVisible();
  return page;
}

const hostHere = (tv: Page) => tv.getByTestId("host-here").first().getAttribute("href");

test("host powers: a host stops being one, the last can't, the TV takes them away", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { context, tv, host: ploy, code, hostLink } = await party(browser, DESK);
  const mai = await claim(context, hostLink, "Mai", DESK);
  await expect(mai.getByTestId("host-console")).toBeVisible();
  const desk = await tvConsole(context, tv, code);
  const row = (page: Page, name: string) =>
    page.getByTestId("people").getByTestId("person").filter({ hasText: name });

  // A host can't take another host's powers; they can stop being one.
  await expect(ploy.getByRole("button", { name: /Remove host powers/ })).toHaveCount(0);
  await expect(row(ploy, "Ploy").getByRole("button", { name: "Stop being a host" })).toBeVisible();
  // The TV's console offers it on both hosts.
  await expect(desk.getByRole("button", { name: /Remove host powers from/ })).toHaveCount(2);

  // Mai steps down: her desk becomes a guest's, and the TV's host link gets a new key.
  const before = await hostHere(tv);
  await row(mai, "Mai").getByRole("button", { name: "Stop being a host" }).click();
  await expect(mai.getByTestId("demote-confirm")).toContainText(
    "the old host QR and link stop working",
  );
  await mai.getByRole("button", { name: "Yes, stop hosting" }).click();
  await expect(mai.getByTestId("no-longer-host")).toBeVisible();
  await expect(mai.getByTestId("host-console")).toHaveCount(0);
  await expect.poll(() => hostHere(tv)).not.toBe(before);

  // Ploy is the last host now: the server says no, and the page says why.
  await row(ploy, "Ploy").getByRole("button", { name: "Stop being a host" }).click();
  await ploy.getByRole("button", { name: "Yes, stop hosting" }).click();
  await expect(ploy.getByTestId("demote-refused")).toHaveText(
    "The last host can't step down. The TV can re-issue the host code.",
  );
  await ploy.getByRole("button", { name: "Stay host" }).click();

  // The TV can: Ploy is a guest, and the TV's link changes again.
  const second = await hostHere(tv);
  await desk.getByRole("button", { name: "Remove host powers from Ploy" }).click();
  await desk.getByRole("button", { name: "Yes, remove powers" }).click();
  await expect(desk.getByTestId("flash")).toContainText("Ploy isn't a host any more");
  await expect(ploy.getByTestId("no-longer-host")).toBeVisible();
  await expect(row(desk, "Ploy")).toHaveAttribute("data-role", "guest");
  await expect.poll(() => hostHere(tv)).not.toBe(second);

  // The first host link no longer works; the TV's current one does.
  const stale = await claim(context, hostLink, "Mallory");
  await expect(stale.getByText("That host code didn't work.", { exact: false })).toBeVisible();
  const fresh = await claim(context, new URL((await hostHere(tv))!, tv.url()).href, "Gran");
  await expect(fresh.getByTestId("remote-host")).toBeVisible();
  await context.close();
});
