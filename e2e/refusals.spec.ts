import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";
import { homeAddress, routeToDevServer } from "./home-address";

/**
 * A video YouTube refuses must never vanish silently: the TV shows a card in
 * place of the player, and the singer's phone says the song couldn't play.
 * Uses the fake player's `fakeFail` list to stand in for error 150.
 */
const SILENT_NIGHT = "AoCHZlnmCs8";
const JINGLE_BELLS = "DDXgYDn3XPo";

async function partyWith(page: Page, base: string, params: string) {
  const context = page.context();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(`${base}/tv?${params}`);
  // On a number address /tv first offers to reopen by name; this test stays on purpose.
  if (/\/\/\d/.test(base)) await page.getByRole("button", { name: "Continue anyway" }).click();
  await page.getByRole("button", { name: /Open the room/ }).click();
  await page.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(page.url()).pathname.split("/")[2];
  const guest = await context.newPage();
  await guest.setViewportSize({ width: 390, height: 844 });
  await guest.goto(`${base}/join/${code}`);
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await expect(guest.getByTestId("remote-guest")).toBeVisible();
  return guest;
}

async function add(phone: Page, query: string, title: string) {
  await phone.getByRole("tab", { name: /Add a song/ }).click();
  await phone.getByRole("searchbox", { name: "Find a song" }).fill(query);
  await phone
    .getByRole("button", { name: `Add ${title}`, exact: true })
    .first()
    .click();
  await expect(phone.getByTestId("flash")).toContainText(`Added ${title}`);
}

test("a refused video shows on the TV and tells its singer", async ({ page }) => {
  const guest = await partyWith(
    page,
    LOCALHOST,
    `player=fake&fakeSeconds=30&interstitialSeconds=1&fakeFail=${SILENT_NIGHT}`,
  );
  await add(guest, "silent night", "Silent Night");
  await add(guest, "feliz", "Feliz Navidad");
  await page.getByTestId("start-party").click();

  const card = page.getByTestId("tv-refused");
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card).toContainText("YouTube wouldn’t let this video play here");
  await expect(card).toContainText("Silent Night");
  await expect(card).toContainText("for Nok");
  // One refusal on a named host: no address advice.
  await expect(card.getByTestId("ip-warning")).toHaveCount(0);
  // Then the party carries on with the next song.
  await expect(page.getByTestId("fake-player")).toBeVisible({ timeout: 15_000 });

  const notice = guest.getByTestId("failed-notice");
  await expect(notice).toContainText("Your song couldn’t play");
  await expect(notice).toContainText("Silent Night");
  await guest.getByRole("tab", { name: /Queue/ }).click();
  await expect(guest.getByTestId("couldnt-play")).toContainText("Silent Night");
  await notice.getByRole("button", { name: "Search for it" }).click();
  await expect(guest.getByRole("searchbox", { name: "Find a song" })).toHaveValue("Silent Night");
  await expect(guest.getByTestId("song-row").first()).toContainText("Silent Night");
  await guest.getByTestId("failed-notice").getByRole("button", { name: "OK" }).click();
  await expect(guest.getByTestId("failed-notice")).toHaveCount(0);
});

test("two refusals in a row on a number address explain the fix", async ({ page, context }) => {
  // This install's number address and name (ENCORE_KNOWN_HOSTS), served by the dev server.
  const home = homeAddress();
  await routeToDevServer(context, [home.ip, home.name]);
  const guest = await partyWith(
    page,
    home.numericOrigin,
    `player=fake&fakeSeconds=30&interstitialSeconds=1&fakeFail=${SILENT_NIGHT},${JINGLE_BELLS}`,
  );
  await add(guest, "silent night", "Silent Night");
  await add(guest, "jingle", "Jingle Bells");
  await page.getByTestId("start-party").click();
  const card = page.getByTestId("tv-refused");
  // The first card (Silent Night) runs 5 s; then Jingle Bells is refused too.
  const advice = card.getByTestId("ip-warning");
  await expect(advice).toContainText("YouTube refused 2 songs in a row", { timeout: 20_000 });
  await expect(card).toContainText("Jingle Bells, Traditional");
  await expect(advice.getByTestId("ip-warning-fix")).toHaveAttribute(
    "href",
    new RegExp(`^${home.namedOrigin.replace(/[.]/g, "\\.")}/tv`),
  );
  // After the card, the idle screen keeps the explanation up.
  await expect(page.getByTestId("tv-idle")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("tv-idle").getByTestId("ip-warning")).toContainText(
    "YouTube refused 2 songs in a row",
  );
  await expect(guest.getByTestId("failed-notice")).toHaveCount(2);
});

test("a video that never loads, or stalls, is skipped with its own card", async ({ page }) => {
  test.setTimeout(60_000);
  const FELIZ = "C6VkxaOc1iw";
  const guest = await partyWith(
    page,
    LOCALHOST,
    `player=fake&fakeSeconds=30&interstitialSeconds=1&watchdogSeconds=2&fakeHang=${SILENT_NIGHT}&fakeStall=${FELIZ}`,
  );
  await add(guest, "silent night", "Silent Night");
  await add(guest, "feliz", "Feliz Navidad");
  await add(guest, "jingle", "Jingle Bells");
  await page.getByTestId("start-party").click();

  // Never ready: after the watchdog's limit, a "didn't load" card, not a refusal.
  const card = page.getByTestId("tv-refused");
  await expect(card).toContainText("The video didn’t load", { timeout: 10_000 });
  await expect(card).toContainText("Silent Night");

  // Stalls: reloaded once, then given up on.
  const player = page.getByTestId("fake-player");
  await expect(player).toHaveAttribute("data-video-id", FELIZ, { timeout: 15_000 });
  await expect(player).toHaveAttribute("data-reloads", "1", { timeout: 10_000 });
  await expect(card).toContainText("Feliz Navidad", { timeout: 10_000 });
  await expect(card).toContainText("The video didn’t load");

  // And the party carries on.
  await expect(player).toHaveAttribute("data-video-id", "DDXgYDn3XPo", { timeout: 15_000 });
  await expect(player).toHaveAttribute("data-state", "playing");
});
