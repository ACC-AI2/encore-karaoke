import { expect, test, type Page } from "@playwright/test";
import { LOOPBACK, NO_ADMIN } from "./e2e-env";
import { signInAdmin } from "./admin-auth";
import { DEV_PORT, routeToDevServer } from "./home-address";

/**
 * The playback check: the TV start screen's chip and dialog, the saved answer,
 * stale results, and /admin/playback. Runs at a host-name origin, as the TV
 * does (YouTube refuses most karaoke embeds on a bare IP): an example name, served
 * by the dev server (e2e/home-address.ts), so no DNS is needed. The test player is
 * the TV's `?player=fake` seam, so no YouTube traffic and no real ads: whether
 * Premium removes ads can't be checked here (no Google account, headless).
 */
const NAME = "karaoke-box.example.ts.net";
const NAMED = `http://${NAME}:${DEV_PORT}`;

test.beforeEach(({ context }) => routeToDevServer(context, [NAME]));
const KEY = "encore:playback-check:v1";

const shortDate = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(d);

async function openTvStart(page: Page) {
  await page.goto(`${NAMED}/tv?player=fake`);
  await expect(page.getByTestId("playback-chip")).toBeVisible();
}

test.describe("TV start screen", () => {
  test("shows 'not checked' without getting in the way of starting", async ({ page }) => {
    await openTvStart(page);
    const chip = page.getByTestId("playback-chip");
    await expect(chip).toHaveText("Not checked on this device");
    await expect(chip).toHaveAttribute("data-status", "unchecked");
    await expect(page.getByRole("button", { name: /Open the room with/ })).toBeEnabled();
    await expect(page.getByTestId("playback-dialog")).toBeHidden();
  });

  test("the dialog opens and closes from the keyboard, focus managed", async ({ page }) => {
    await openTvStart(page);
    const opener = page.getByRole("button", { name: "Check playback" });
    const dialog = page.getByRole("dialog", { name: "Playback check for this browser" });

    await opener.focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    // Focus moved into the dialog (the browser's modal focuses the first control).
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    // Modal: Tab stays inside.
    for (let i = 0; i < 6; i++) await page.keyboard.press("Tab");
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("opening YouTube to sign in goes to a new tab, never a frame", async ({ page }) => {
    await openTvStart(page);
    await page.getByRole("button", { name: "Check playback" }).click();
    const link = page.getByTestId("playback-open-youtube");
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("href", "https://www.youtube.com/account");
    await expect(link).toHaveAttribute("rel", /noopener/);
  });

  test("'Yes, an ad played' is saved, shown, and brings the advice", async ({ page }) => {
    await openTvStart(page);
    await page.getByRole("button", { name: "Check playback" }).click();
    const dialog = page.getByTestId("playback-dialog");
    await expect(dialog.getByText("Play a test video first.")).toBeVisible();

    await dialog.getByRole("button", { name: "Play test video" }).click();
    await expect(dialog.getByTestId("fake-player")).toBeVisible();
    await dialog.getByRole("button", { name: "Try another video" }).click();
    await expect(dialog.getByTestId("fake-player")).toHaveAttribute("data-video-id", "CgVhqLL1duA");

    await dialog.getByRole("button", { name: "Yes, an ad played" }).click();
    await expect(dialog.getByTestId("playback-result")).toHaveAttribute("data-outcome", "ads");
    await expect(dialog.getByTestId("fake-player")).toHaveCount(0); // the check stops the video
    await expect(dialog.getByTestId("playback-advice")).toBeVisible();
    // Chromium: the Chrome steps open first, with this page's host name.
    await expect(dialog.locator("details[data-browser=chrome]")).toHaveAttribute("open", "");
    await expect(dialog.locator("details[data-browser=chrome] code")).toHaveText(NAME);

    const want = `Ads played when checked on ${shortDate(new Date())}`;
    await page.keyboard.press("Escape");
    // The check (with its own chip) is there until the dialog's close event: wait it out.
    await expect(page.getByTestId("playback-check")).toHaveCount(0);
    const chip = page.getByTestId("playback-chip");
    await expect(chip).toHaveText(want);
    await expect(chip).toHaveAttribute("data-status", "ads");

    const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)!), KEY);
    expect(stored).toMatchObject({ version: 1, outcome: "ads", origin: NAMED });

    await page.reload();
    await expect(page.getByTestId("playback-chip")).toHaveText(want);
  });

  test("'No ads' is saved and shown", async ({ page }) => {
    await openTvStart(page);
    await page.getByRole("button", { name: "Check playback" }).click();
    const dialog = page.getByTestId("playback-dialog");
    await dialog.getByRole("button", { name: "Play test video" }).click();
    await dialog.getByRole("button", { name: "No ads" }).click();
    await expect(dialog.getByTestId("playback-result")).toContainText("Saved: no ads");
    await expect(dialog.getByTestId("playback-advice")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("playback-check")).toHaveCount(0);
    await expect(page.getByTestId("playback-chip")).toHaveText(
      `No ads when checked on ${shortDate(new Date())}`,
    );
  });

  test("a result older than two weeks reads as stale", async ({ page }) => {
    const old = new Date(Date.now() - 20 * 86_400_000);
    await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [
      KEY,
      JSON.stringify({
        version: 1,
        outcome: "no-ads",
        checkedAt: old.toISOString(),
        origin: NAMED,
        videoId: "H9jyacXmVTQ",
      }),
    ] as const);
    await openTvStart(page);
    const chip = page.getByTestId("playback-chip");
    await expect(chip).toHaveText(`No ads when checked on ${shortDate(old)}, over two weeks ago`);
    await expect(chip).toHaveAttribute("data-stale", "true");
  });

  test("broken saved data reads as not checked", async ({ page }) => {
    await page.addInitScript((k) => localStorage.setItem(k, "{oops"), KEY);
    await openTvStart(page);
    await expect(page.getByTestId("playback-chip")).toHaveText("Not checked on this device");
  });
});

test.describe("/admin/playback", () => {
  test.skip(!!NO_ADMIN, NO_ADMIN ?? "");
  const signIn = (page: Page, origin: string) => signInAdmin(page, origin);

  test("renders this device's checks and the full check, signed in", async ({ page }) => {
    await signIn(page, NAMED);
    await page.goto(`${NAMED}/admin/playback?player=fake`);
    await expect(page.getByRole("heading", { name: "Playback on this device" })).toBeVisible();
    await expect(page.getByTestId("check-origin")).toHaveAttribute("data-verdict", "ok");
    // Plain HTTP on a name that isn't localhost: no wake lock.
    await expect(page.getByTestId("check-wake-lock")).toHaveAttribute("data-verdict", "bad");
    await expect(page.getByTestId("check-premium")).toContainText("Not checked on this device");

    const check = page.getByTestId("playback-check");
    await check.getByRole("button", { name: "Play test video" }).click();
    await check.getByRole("button", { name: "No ads" }).click();
    await expect(page.getByTestId("check-premium")).toContainText(
      `No ads when checked on ${shortDate(new Date())}`,
    );
  });

  test("flags a number address", async ({ page }) => {
    await signIn(page, LOOPBACK);
    await page.goto(`${LOOPBACK}/admin/playback`);
    const row = page.getByTestId("check-origin");
    await expect(row).toHaveAttribute("data-verdict", "bad");
    await expect(row).toContainText("number address (127.0.0.1)");
  });
});
