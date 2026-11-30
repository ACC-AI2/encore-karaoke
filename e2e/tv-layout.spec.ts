import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * TV layout in every theme, with the widest room code ("MWMW", forced through
 * the mock's next-code seam) and a 30-character name, at TV sizes (720p,
 * 1080p, 4K) and at the sizes of devices that are mirrored to a TV (16:10
 * laptop, 4:3 tablet, phone landscape). Every TV screen draws in a centred
 * 16:9 stage; checks: the stage is 16:9 and inside the window, the code sits
 * inside the stage and clear of the lobby's side panel, and no text on any TV
 * screen runs outside the stage.
 */
const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 844, height: 390 },
];
const THEMES = [
  { id: "classic", radio: /Stage/ },
  { id: "christmas", radio: /Christmas/ },
  { id: "new-year", radio: /New Year/ },
];
const LONG_NAME = "Maximilian Alexander Worthingt"; // 30 characters, the most allowed

type Box = { x: number; y: number; width: number; height: number };
const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Text that runs outside the 16:9 stage (the player area excluded), and a bad stage. */
async function textOffScreen(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const stage = document.querySelector("[data-testid=tv]")!.getBoundingClientRect();
    const bad: string[] = [];
    const ratio = stage.width / stage.height;
    if (Math.abs(ratio - 16 / 9) > 0.01) bad.push(`stage is ${ratio.toFixed(3)}:1, not 16:9`);
    if (
      stage.left < -1 ||
      stage.top < -1 ||
      stage.right > innerWidth + 1 ||
      stage.bottom > innerHeight + 1
    )
      bad.push("stage outside the window");
    const fits = Math.abs(stage.width - innerWidth) < 2 || Math.abs(stage.height - innerHeight) < 2;
    if (!fits) bad.push("stage does not fill the window's width or height");
    for (const el of document.querySelectorAll<HTMLElement>("[data-testid=tv] *")) {
      if (el.closest("[data-testid=player-frame]")) continue;
      const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim());
      if (!hasText) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (
        r.left < stage.left - 1 ||
        r.top < stage.top - 1 ||
        r.right > stage.right + 1 ||
        r.bottom > stage.bottom + 1
      ) {
        bad.push(
          `"${el.textContent?.trim().slice(0, 30)}" ends at ${Math.round(r.right)},${Math.round(r.bottom)}; stage ${Math.round(stage.right)},${Math.round(stage.bottom)}`,
        );
      }
    }
    return bad;
  });
}

async function eachViewport(
  page: Page,
  check: (vp: { width: number; height: number }) => Promise<void>,
) {
  for (const vp of VIEWPORTS) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(250);
    await check(vp);
  }
}

for (const theme of THEMES) {
  test(`TV layout holds on TVs and mirrored devices: ${theme.id}`, async ({ browser }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ baseURL: LOCALHOST });
    const tv = await context.newPage();
    await tv.setViewportSize(VIEWPORTS[1]);
    await tv.goto("/tv?player=fake&fakeSeconds=3&interstitialSeconds=6");
    await tv.evaluate(() => localStorage.setItem("encore:mock:next-code", "MWMW"));
    await tv.getByRole("radio", { name: theme.radio }).check({ force: true });
    await tv.getByRole("button", { name: /Open the room/ }).click();
    await tv.waitForURL(/\/tv\/MWMW\?/);

    // Host with the longest allowed name, two songs.
    const href = await tv
      .getByTestId("tv-host-qr")
      .locator("[data-href]")
      .getAttribute("data-href");
    const hostUrl = new URL(href!);
    const host = await context.newPage();
    // This test is about the TV; drive it from a phone-sized host remote.
    await host.setViewportSize({ width: 390, height: 844 });
    await host.goto(hostUrl.pathname + hostUrl.search + hostUrl.hash);
    await host.getByLabel("Your name").fill(LONG_NAME);
    await host.getByRole("button", { name: "Take the host controls" }).click();
    for (const [q, title] of [
      ["feliz", "Feliz Navidad"],
      ["hark", "Hark! The Herald Angels Sing"],
    ]) {
      await host.getByRole("searchbox", { name: "Find a song" }).fill(q);
      await host
        .getByRole("button", { name: `Add ${title}`, exact: true })
        .first()
        .click();
      await expect(host.getByTestId("flash")).toContainText("Added");
    }
    await tv.bringToFront();

    // Lobby: the code is fully on screen and never under the side panel.
    const code = tv.getByTestId("join-card").getByLabel("Room code M W M W");
    const panel = tv.getByTestId("lobby-panel");
    await eachViewport(tv, async (vp) => {
      const c = (await code.boundingBox())!;
      const p = (await panel.boundingBox())!;
      const card = (await tv.getByTestId("join-card").boundingBox())!;
      const where = `${theme.id} ${vp.width}x${vp.height}`;
      expect(c.x, where).toBeGreaterThanOrEqual(0);
      expect(c.y, where).toBeGreaterThanOrEqual(0);
      expect(c.x + c.width, where).toBeLessThanOrEqual(vp.width);
      expect(c.y + c.height, where).toBeLessThanOrEqual(vp.height);
      expect(c.x + c.width, `${where}: code inside its card`).toBeLessThanOrEqual(
        card.x + card.width + 1,
      );
      expect(intersects(c, p), `${where}: code clear of the side panel`).toBe(false);
      expect(await textOffScreen(tv), where).toEqual([]);
    });

    // Interstitial, playing, idle, recap: no text off screen at any size.
    await tv.getByTestId("start-party").click();
    await expect(tv.getByTestId("tv-interstitial")).toBeVisible();
    await eachViewport(tv, async (vp) => {
      expect(await textOffScreen(tv), `${theme.id} interstitial ${vp.width}`).toEqual([]);
    });
    await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 10_000 });
    await tv.getByTestId("fake-player").evaluate(() => {}); // settle
    await eachViewport(tv, async (vp) => {
      expect(await textOffScreen(tv), `${theme.id} playing ${vp.width}`).toEqual([]);
    });
    await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 30_000 });
    await eachViewport(tv, async (vp) => {
      expect(await textOffScreen(tv), `${theme.id} idle ${vp.width}`).toEqual([]);
    });
    await host.getByRole("tab", { name: "Host" }).click();
    await host.getByRole("button", { name: "End the night" }).click();
    await host.getByRole("button", { name: "Yes, end it" }).click();
    await expect(tv.getByTestId("recap")).toBeVisible();
    await eachViewport(tv, async (vp) => {
      expect(await textOffScreen(tv), `${theme.id} recap ${vp.width}`).toEqual([]);
    });
    await context.close();
  });
}
