import { expect, test } from "@playwright/test";
import { ORIGIN } from "./e2e-env";

/**
 * The TV's first steps: the start screen says when this screen may sleep (no Screen
 * Wake Lock, as on the LAN's plain http address), the lobby says what happens next,
 * and the host's phone starts the party with the same words as the TV.
 */
test.use({ baseURL: ORIGIN });
const SCREENS = process.env.SCREENS_DIR;

test("no wake lock: one quiet line on the TV start screen; with one, nothing", async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await page.goto("/tv");
  await expect(page.getByRole("button", { name: /Open the room with/ })).toBeVisible();
  // localhost is a secure context: Chromium can keep the screen awake.
  expect(await page.evaluate(() => "wakeLock" in navigator)).toBe(true);
  await expect(page.getByTestId("tv-sleep-note")).toHaveCount(0);

  // As on http://192.168.1.50.nip.io:4001 (plain http), where browsers offer no wake lock.
  await page.addInitScript(() => {
    delete (Navigator.prototype as { wakeLock?: unknown }).wakeLock;
  });
  await page.reload();
  const note = page.getByTestId("tv-sleep-note");
  await expect(note).toHaveText(
    "This screen may go to sleep during the party; turn off sleep in the computer’s settings.",
  );
  // Inside the 16:9 stage, under the start button.
  const stage = (await page.locator("main.tv-stage").boundingBox())!;
  const box = (await note.boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(stage.y + stage.height);
  if (SCREENS) await page.screenshot({ path: `${SCREENS}/tv-start-sleep-note.png` });
  await context.close();
});

test("the lobby says what happens next; the host's phone says Start the party too", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1280, height: 720 });
  await tv.goto("/tv?player=fake&fakeSeconds=600&interstitialSeconds=1");
  await tv.getByRole("button", { name: /Open the room with/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  await expect(tv.getByTestId("lobby-next")).toHaveText(
    "Guests can join and add songs now. Nothing plays until you start the party.",
  );
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/tv-lobby.png` });

  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  const hostUrl = new URL(href!);
  const host = await context.newPage();
  await host.setViewportSize({ width: 390, height: 844 });
  await host.goto(hostUrl.pathname + hostUrl.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await host.getByRole("tab", { name: "Host" }).click();
  const start = host.getByTestId("host-open-room");
  await expect(start).toHaveText("Start the party");
  await expect(host.getByTestId("host-panel")).toContainText(
    "Press “Start the party” here or on the TV.",
  );
  if (SCREENS) await host.screenshot({ path: `${SCREENS}/host-lobby-phone.png` });
  await start.click();
  await expect(host.getByTestId("flash")).toContainText("The party has started.");
  await expect(tv.getByTestId("lobby-next")).toHaveCount(0);
  await context.close();
});
