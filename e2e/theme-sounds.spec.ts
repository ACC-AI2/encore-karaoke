import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Theme sounds on the TV, read from the calls it records (window.__encoreSounds,
 * outside production): the sting as the next singer's card comes up, applause
 * when a song ends, nothing while the song plays, and the TV's sound switch
 * (`?sounds=off`, or the switch on the start screen, remembered).
 */
test.use({ baseURL: LOCALHOST });

interface SoundEvent {
  slot: string;
  key: string | null;
  outcome: string;
}
const sounds = (tv: Page) =>
  tv.evaluate(
    () => (window as unknown as { __encoreSounds?: SoundEvent[] }).__encoreSounds ?? [],
  ) as Promise<SoundEvent[]>;

async function party(tv: Page, params: string, theme = /Stage/) {
  await tv.setViewportSize({ width: 1280, height: 720 });
  await tv.goto(`/tv?${params}`);
  await tv.getByRole("radio", { name: theme }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const guest = await tv.context().newPage();
  await guest.setViewportSize({ width: 390, height: 844 });
  await guest.goto(`/join/${code}`);
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await guest.getByRole("tab", { name: /Add a song/ }).click();
  await guest.getByRole("searchbox", { name: "Find a song" }).fill("jingle");
  await guest.getByRole("button", { name: "Add Jingle Bells", exact: true }).first().click();
  await expect(guest.getByTestId("flash")).toContainText("Added Jingle Bells");
  return guest;
}

test("a sting as the singer's card comes up, applause when the song ends, silence in between", async ({
  page: tv,
}) => {
  test.setTimeout(60_000);
  await party(tv, "player=fake&fakeSeconds=3&interstitialSeconds=2", /Christmas/);
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("tv-interstitial")).toBeVisible({ timeout: 10_000 });
  await expect
    .poll(async () => (await sounds(tv)).map((s) => `${s.slot}:${s.key}:${s.outcome}`))
    .toEqual(["sting:bells:played"]);
  // While the song plays: nothing new.
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
    timeout: 10_000,
  });
  expect(await sounds(tv)).toHaveLength(1);
  // It ends: applause.
  await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(async () => (await sounds(tv)).map((s) => `${s.slot}:${s.outcome}`))
    .toEqual(["sting:played", "applause:played"]);
});

test("?sounds=off mutes them, and the switch on the start screen is remembered", async ({
  page: tv,
}) => {
  test.setTimeout(60_000);
  await party(tv, "player=fake&fakeSeconds=2&interstitialSeconds=1&sounds=off");
  // (Next keeps the /tv start page mounted, hidden, after it opens the room.)
  const toggle = tv.getByTestId("lobby-panel").getByTestId("sound-toggle");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(toggle).toContainText("Party sounds: off");
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () => (await sounds(tv)).map((s) => `${s.slot}:${s.outcome}`))
    .toEqual(["sting:muted", "applause:muted"]);

  // Back on: remembered on this TV without the parameter.
  await tv.evaluate(() => localStorage.setItem("encore:tv:sounds", "off"));
  await tv.goto("/tv");
  const fresh = tv.getByTestId("sound-toggle");
  await expect(fresh).toHaveAttribute("aria-checked", "false");
  await fresh.click();
  await expect(fresh).toHaveAttribute("aria-checked", "true");
  expect(await tv.evaluate(() => localStorage.getItem("encore:tv:sounds"))).toBe("on");
});
