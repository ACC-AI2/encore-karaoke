import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Christmas carol round on the mock: the host queues a carol for "Everyone" (it
 * goes to the front), the TV shows "Everyone sings"; then "End the night" offers
 * "Close with a carol", and the TV ends the night by itself after it, with the
 * host's phone closed. A closing carol that couldn't play or was skipped
 * leaves the night on, and the TV and the host say so.
 */
test.use({ baseURL: LOCALHOST });

const PHONE = { width: 390, height: 844 };
const SCREENS = process.env.SCREENS_DIR;

async function christmasParty(context: BrowserContext, tvParams = "") {
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto(`/tv?player=fake&fakeSeconds=4&interstitialSeconds=2${tvParams}`);
  await tv.getByRole("radio", { name: /Christmas/ }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  const url = new URL(href!);
  const host = await context.newPage();
  await host.setViewportSize(PHONE);
  await host.goto(url.pathname + url.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await expect(host.getByTestId("remote-host")).toBeVisible();
  const guest = await context.newPage();
  await guest.setViewportSize(PHONE);
  await guest.goto(`/join/${code}`);
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await expect(guest.getByTestId("remote-guest")).toBeVisible();
  return { tv, host, guest };
}

async function addSong(phone: Page, query: string, title: string) {
  await phone.getByRole("tab", { name: /Add a song/ }).click();
  await phone.getByRole("searchbox", { name: "Find a song" }).fill(query);
  await phone
    .getByRole("button", { name: `Add ${title}`, exact: true })
    .first()
    .click();
  await expect(phone.getByTestId("flash")).toContainText(`Added ${title}`);
}

test("a carol round opens the night and a closing carol ends it, with the host's phone closed", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext();
  const { tv, host, guest } = await christmasParty(context);
  await addSong(guest, "feliz", "Feliz Navidad");

  // The host starts a carol round: it goes in front of Nok's song, for Everyone.
  await host.getByRole("tab", { name: "Host" }).click();
  const carols = host.getByTestId("carol-round");
  await carols.getByRole("button", { name: "Start a carol round" }).click();
  await carols.getByRole("button", { name: "Queue Silent Night for everyone, next" }).click();
  await guest.getByRole("tab", { name: /Queue/ }).click();
  const first = guest.getByTestId("queue-item").first();
  await expect(first).toContainText("Silent Night", { timeout: 10_000 });
  await expect(first).toContainText("Everyone");
  await expect(guest.getByTestId("queue-item").nth(1)).toContainText("Feliz Navidad");

  // The TV: "Everyone sings" on the card and on the stage.
  await tv.getByTestId("start-party").click();
  const card = tv.getByTestId("tv-everyone");
  await expect(card).toContainText("Everyone sings", { timeout: 10_000 });
  await expect(card).toContainText("Carol round");
  await expect(card).toContainText("Silent Night");
  if (SCREENS) {
    await tv.waitForTimeout(900); // past the entrance animation
    await tv.screenshot({ path: `${SCREENS}/carol-round-tv.png` });
  }
  const singing = tv.getByTestId("tv-now-singing");
  await expect(singing).toContainText("Everyone sings", { timeout: 10_000 });
  await expect(singing).toContainText("Silent Night");
  if (SCREENS) await host.screenshot({ path: `${SCREENS}/carol-round-host.png`, fullPage: true });

  // Nok's song comes on next.
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", "C6VkxaOc1iw", {
    timeout: 20_000,
  });

  // End the night with a carol; then the host's phone goes away.
  await host.getByRole("button", { name: "End the night" }).click();
  const close = host.getByTestId("close-with-carol");
  await close.getByRole("button", { name: "Close the night with Jingle Bells" }).click();
  await expect(host.getByTestId("closing-carol-queued")).toContainText("Jingle Bells", {
    timeout: 10_000,
  });
  await host.close();

  // The carol plays after Nok's song, then the TV shows the recap by itself.
  await expect(tv.getByTestId("tv-everyone")).toContainText("The last song of the night", {
    timeout: 20_000,
  });
  await expect(tv.getByTestId("recap")).toBeVisible({ timeout: 30_000 });
  await expect(tv.getByTestId("recap")).toContainText("Jingle Bells");
  await expect(guest.getByTestId("recap")).toBeVisible({ timeout: 10_000 });
  await context.close();
});

test("a guest can't take the closing carol's name, so a guest can't end the night", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  const { tv, guest } = await christmasParty(context);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const spoof = await context.newPage();
  await spoof.setViewportSize(PHONE);
  for (const name of ["Everyone, last song", "everyone", "Nok (midnight)"]) {
    await spoof.goto(`/join/${code}`);
    await spoof.getByLabel("Your name").fill(name);
    await spoof.getByRole("button", { name: "Join the party" }).click();
    await expect(spoof.getByText(/kept for the host.s carol and midnight songs/)).toBeVisible();
    await expect(spoof.getByTestId("remote-guest")).toHaveCount(0);
  }
  // The party is still on.
  await addSong(guest, "feliz", "Feliz Navidad");
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 15_000 });
  await expect(tv.getByTestId("recap")).toHaveCount(0);
  await context.close();
});

const JINGLE_BELLS = "DDXgYDn3XPo";

test("a closing carol that failed or was skipped leaves the night on; the host picks another or ends it", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext();
  // YouTube refuses Jingle Bells on this TV.
  const { tv, host } = await christmasParty(context, `&fakeFail=${JINGLE_BELLS}`);
  await tv.getByTestId("start-party").click();
  await host.getByRole("tab", { name: "Host" }).click();

  // The closing carol fails: no recap; the TV and the host say the night is still on.
  await host.getByRole("button", { name: "End the night" }).click();
  await host
    .getByTestId("close-with-carol")
    .getByRole("button", { name: "Close the night with Jingle Bells" })
    .click();
  await expect(tv.getByTestId("tv-refused")).toBeVisible({ timeout: 15_000 });
  const missed = "The closing carol didn’t play. Pick another, or end the night.";
  await expect(tv.getByTestId("tv-idle")).toContainText(missed, { timeout: 15_000 });
  await expect(host.getByTestId("closing-carol-missed")).toHaveText(missed);
  await expect(tv.getByTestId("recap")).toHaveCount(0);
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/closing-carol-missed-tv.png` });

  // Another closing carol, which the host skips: still no recap.
  await host.getByRole("button", { name: "End the night" }).click();
  await host
    .getByTestId("close-with-carol")
    .getByRole("button", { name: "Close the night with Silent Night" })
    .click();
  await expect(host.getByTestId("closing-carol-queued")).toContainText("Silent Night", {
    timeout: 10_000,
  });
  await expect(tv.getByTestId("tv-now-singing")).toContainText("The last song", {
    timeout: 15_000,
  });
  await host.getByRole("button", { name: "Skip this song" }).click();
  await host.getByRole("button", { name: "Yes, skip it" }).click();
  await expect(tv.getByTestId("tv-idle")).toContainText(missed, { timeout: 15_000 });
  await expect(host.getByTestId("closing-carol-missed")).toHaveText(missed);
  await tv.waitForTimeout(2000);
  await expect(tv.getByTestId("recap")).toHaveCount(0);

  // The host ends the night.
  await host.getByRole("button", { name: "End the night" }).click();
  await host.getByRole("button", { name: "Yes, end it" }).click();
  await expect(tv.getByTestId("recap")).toBeVisible({ timeout: 15_000 });
  await context.close();
});
