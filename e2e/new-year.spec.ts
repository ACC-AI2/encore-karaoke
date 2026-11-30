import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * New Year's midnight on the mock, with the clock seam (`?now=`, dev only): the
 * host marks a midnight song; at 23:58:30 the TV holds the queue ("Next song
 * after midnight"), counts down the last 60 seconds with ticks, shows "Happy
 * New Year" with the flourish, then plays the midnight song. The server keeps
 * the midnight song back all evening (0016): at 21:30, a song ending with only
 * the midnight song waiting plays nothing ("Saved for midnight"); from 23:57
 * it plays first after the countdown. Also: 1 January greets instead of
 * counting 365 days.
 */
test.use({ baseURL: LOCALHOST });

const PHONE = { width: 390, height: 844 };
const SCREENS = process.env.SCREENS_DIR;
const FELIZ = "C6VkxaOc1iw";

interface SoundEvent {
  slot: string;
  outcome: string;
}

async function newYearParty(context: BrowserContext, now: string, fakeSeconds = 20) {
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto(`/tv?player=fake&fakeSeconds=${fakeSeconds}&interstitialSeconds=1&now=${now}`);
  await tv.getByRole("radio", { name: /New Year/ }).check({ force: true });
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
  return { tv, host, guest, code };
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

test("midnight: hold, countdown, Happy New Year, then the midnight song", async ({ browser }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext();
  const { tv, host, guest, code } = await newYearParty(context, "2026-12-31T23:58:30");
  await addSong(guest, "jingle", "Jingle Bells");
  await addSong(guest, "feliz", "Feliz Navidad");

  // The host marks Feliz Navidad as the midnight song.
  await host.getByRole("tab", { name: "Host" }).click();
  const mid = host.getByTestId("midnight-song");
  await mid.getByRole("button", { name: "Play Feliz Navidad for Nok at midnight" }).click();
  await expect(mid.getByTestId("midnight-song-marked")).toContainText("Feliz Navidad", {
    timeout: 10_000,
  });
  await expect(mid.getByTestId("midnight-song-marked")).toContainText(
    "A song the countdown interrupted finishes first.",
  );

  // Inside the hold: the TV starts the midnight song but holds it.
  await tv.getByTestId("start-party").click();
  const overlay = tv.getByTestId("tv-midnight");
  await expect(overlay).toHaveAttribute("data-screen", "hold", { timeout: 15_000 });
  await expect(overlay).toContainText("Next song after midnight");
  await expect(overlay).toContainText("Feliz Navidad");
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ, {
    timeout: 10_000,
  });
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "paused");
  await expect(host.getByTestId("host-pause")).toHaveText("Resume");
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/midnight-hold.png` });

  // The phones say so too (their clock seam set to about the same time).
  await guest.goto(`/room/${code}?now=2026-12-31T23:58:40`);
  const banner = guest.getByTestId("midnight-banner");
  await expect(banner).toHaveAttribute("data-phase", "hold");
  await expect(banner).toContainText("Next song after midnight");
  if (SCREENS) await guest.screenshot({ path: `${SCREENS}/midnight-phone.png` });

  // The countdown: the last 60 seconds, with ticks for the last ten.
  await expect(overlay).toHaveAttribute("data-screen", "countdown", { timeout: 40_000 });
  const seconds = tv.getByTestId("tv-midnight-seconds");
  await expect
    .poll(async () => Number(await seconds.textContent()), { timeout: 60_000 })
    .toBeLessThanOrEqual(8);
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/midnight-countdown.png` });

  // Midnight.
  await expect(overlay).toHaveAttribute("data-screen", "moment", { timeout: 20_000 });
  await expect(overlay).toContainText("Happy New Year");
  await expect(overlay).toContainText("2027");
  await tv.waitForTimeout(1200);
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/midnight-happy-new-year.png` });
  const sounds = (await tv.evaluate(
    () => (window as unknown as { __encoreSounds?: SoundEvent[] }).__encoreSounds ?? [],
  )) as SoundEvent[];
  const ticks = sounds.filter((s) => s.slot === "countdown");
  expect(ticks.length).toBeGreaterThanOrEqual(8);
  expect(ticks.every((s) => s.outcome === "played")).toBe(true);
  expect(sounds.filter((s) => s.slot === "flourish").map((s) => s.outcome)).toEqual(["played"]);

  // After the moment the midnight song plays.
  await expect(overlay).toHaveCount(0, { timeout: 40_000 });
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
    timeout: 10_000,
  });
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ);
  await context.close();
});

test("1 January greets instead of counting 365 days to New Year", async ({ browser }) => {
  const context = await browser.newContext();
  const { tv } = await newYearParty(context, "2027-01-01T15:00:00");
  await expect(tv.locator('[data-special="midnight-countdown"]')).toHaveText("Happy New Year!");
  await context.close();
});

test("the midnight song waits: nothing plays at 21:30, then 23:57 -> 00:01 it plays first", async ({
  browser,
}) => {
  test.setTimeout(330_000);
  const context = await browser.newContext();
  const { tv, host, guest, code } = await newYearParty(context, "2026-12-31T21:30:00", 4);
  await addSong(guest, "jingle", "Jingle Bells");
  await addSong(guest, "feliz", "Feliz Navidad");
  await host.getByRole("tab", { name: "Host" }).click();
  await host
    .getByTestId("midnight-song")
    .getByRole("button", { name: "Play Feliz Navidad for Nok at midnight" })
    .click();
  await expect(host.getByTestId("midnight-song-marked")).toContainText("Feliz Navidad", {
    timeout: 10_000,
  });

  // The host starts the party from the phone: the TV says so, and asks for its click.
  await host.getByTestId("host-open-room").click();
  const needsStart = tv.getByTestId("tv-needs-start");
  await expect(needsStart).toContainText("The party has started");
  await expect(needsStart).toContainText("It was started from a phone");
  await tv.getByTestId("resume-party").click();

  // Jingle Bells plays and ends; only the midnight song is left: nothing plays.
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", "DDXgYDn3XPo", {
    timeout: 15_000,
  });
  const saved = tv.getByTestId("tv-saved-for-midnight");
  await expect(saved).toBeVisible({ timeout: 20_000 });
  await expect(tv.getByTestId("tv-idle")).toContainText("Feliz Navidad for Nok");
  await tv.waitForTimeout(5000);
  await expect(tv.getByTestId("fake-player")).toHaveCount(0);
  await expect(saved).toBeVisible();
  if (SCREENS) await tv.screenshot({ path: `${SCREENS}/midnight-saved-tv.png` });
  await guest.getByRole("tab", { name: /Queue/ }).click();
  await expect(guest.getByTestId("saved-for-midnight")).toContainText("Feliz Navidad");
  if (SCREENS) await guest.screenshot({ path: `${SCREENS}/midnight-saved-phone.png` });

  // 23:57: the TV is reloaded on the late clock (it says it reloaded). The hold
  // begins: the midnight song becomes current, held paused.
  await tv.goto(
    `/tv/${code}?player=fake&fakeSeconds=4&interstitialSeconds=1&now=2026-12-31T23:57:00`,
  );
  await expect(needsStart).toContainText("The party is still on");
  await expect(needsStart).toContainText("opened or reloaded");
  await tv.getByTestId("resume-party").click();
  const overlay = tv.getByTestId("tv-midnight");
  await expect(overlay).toHaveAttribute("data-screen", "hold", { timeout: 15_000 });
  await expect(overlay).toContainText("Feliz Navidad");
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ);
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "paused");
  // A song added now waits behind it.
  await addSong(guest, "silent", "Silent Night");

  // The countdown, the moment, then the midnight song plays first.
  await expect(overlay).toHaveAttribute("data-screen", "countdown", { timeout: 150_000 });
  await expect(overlay).toHaveAttribute("data-screen", "moment", { timeout: 70_000 });
  await expect(overlay).toHaveCount(0, { timeout: 40_000 });
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ);
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
    timeout: 10_000,
  });
  await guest.getByRole("tab", { name: /Queue/ }).click();
  await expect(guest.getByTestId("queue-item").first()).toContainText("Silent Night");
  await context.close();
});
