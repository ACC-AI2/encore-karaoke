import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Screenshots of every screen and state in every theme, for design review.
 * Opt-in: runs only when SCREENS_DIR is set, e.g.
 *   SCREENS_DIR=/tmp/screens pnpm exec playwright test e2e/screens.spec.ts
 */
const DIR = process.env.SCREENS_DIR;
test.skip(!DIR, "set SCREENS_DIR to take screenshots");
// By name, not 127.0.0.1: on an IP address the TV shows a warning (YouTube refuses many videos there).
test.use({ baseURL: LOCALHOST });

const PHONE = { width: 390, height: 844 };
const THEMES = [
  { id: "classic", radio: /Stage/ },
  { id: "christmas", radio: /Christmas/ },
  { id: "new-year", radio: /New Year/ },
];

for (const theme of THEMES) {
  test(`screens: ${theme.id}`, async ({ browser }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext();
    const shot = async (page: Page, name: string) => {
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${DIR}/${theme.id}-${name}.png` });
    };

    // TV: theme picker and lobby.
    const tv = await context.newPage();
    await tv.setViewportSize({ width: 1920, height: 1080 });
    await tv.goto("/tv?player=fake&fakeSeconds=900&interstitialSeconds=4");
    await tv.getByRole("radio", { name: theme.radio }).check({ force: true });
    await shot(tv, "tv-01-pick-theme");
    await tv.getByRole("button", { name: /Open the room/ }).click();
    await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
    const code = new URL(tv.url()).pathname.split("/")[2];
    await expect(tv.getByTestId("tv")).toHaveAttribute("data-phase", "lobby");
    await shot(tv, "tv-02-lobby-empty");

    // Host claims (claim form first), guest joins (join form first).
    const href = await tv
      .getByTestId("tv-host-qr")
      .locator("[data-href]")
      .getAttribute("data-href");
    const hostUrl = new URL(href!);
    const host = await context.newPage();
    await host.setViewportSize(PHONE);
    await host.goto(hostUrl.pathname + hostUrl.search + hostUrl.hash);
    await host.getByLabel("Your name").fill("Auntie Ploy");
    await shot(host, "phone-01-host-claim");
    await host.getByRole("button", { name: "Take the host controls" }).click();
    await expect(host.getByTestId("remote-host")).toBeVisible();

    const guest = await context.newPage();
    await guest.setViewportSize(PHONE);
    await guest.goto(`/join/${code}`);
    await guest.getByLabel("Your name").fill("Nok");
    await guest
      .getByRole("radio", { name: /Fox|Reindeer|Party popper/ })
      .first()
      .check({ force: true });
    await shot(guest, "phone-02-join");
    await guest.getByRole("button", { name: "Join the party" }).click();
    await expect(guest.getByTestId("remote-guest")).toBeVisible();

    // A few more guests so the lobby looks like a party.
    for (const name of ["Grandpa Somchai", "Mali", "James", "Pim"]) {
      const p = await context.newPage();
      await p.goto(`/join/${code}`);
      await p.getByLabel("Your name").fill(name);
      await p.getByRole("button", { name: "Join the party" }).click();
      await expect(p.getByTestId("remote-guest")).toBeVisible();
      await p.close();
    }

    // Guest: add screen with featured picks, a search, the YouTube fallback, a pasted link.
    await shot(guest, "phone-03-add-featured");
    const search = guest.getByRole("searchbox", { name: "Find a song" });
    await search.fill("shallow");
    await expect(guest.getByTestId("song-row").first()).toBeVisible();
    await shot(guest, "phone-04-add-results");
    await guest.getByRole("button", { name: "Search YouTube" }).click();
    await expect(guest.getByText("From YouTube. These are saved for next time.")).toBeVisible();
    await guest.getByText("From YouTube. These are saved for next time.").scrollIntoViewIfNeeded();
    await shot(guest, "phone-05-add-youtube");
    await search.fill("");
    await guest.getByText("Paste a YouTube link").click();
    await guest
      .getByRole("textbox", { name: /Copy the link/ })
      .fill("https://example.com/not-youtube");
    await guest.getByRole("button", { name: "Add", exact: true }).last().click();
    await expect(guest.getByText(/isn't a YouTube link/)).toBeVisible();
    await guest.getByText("Paste a YouTube link").scrollIntoViewIfNeeded();
    await shot(guest, "phone-06-add-link-error");

    // Queue: host first, then the guest twice, then the host again.
    const add = async (page: Page, q: string, title: string) => {
      await page.getByRole("tab", { name: /Add a song/ }).click();
      await page.getByRole("searchbox", { name: "Find a song" }).fill(q);
      await page
        .getByRole("button", { name: `Add ${title}`, exact: true })
        .first()
        .click();
      await expect(page.getByTestId("flash")).toContainText(`Added ${title}`);
    };
    await add(host, "all i want", "All I Want for Christmas Is You");
    await add(guest, "dancing queen", "Dancing Queen");
    await shot(guest, "phone-07-added-flash");
    await add(guest, "feliz", "Feliz Navidad");
    await add(host, "auld lang", "Auld Lang Syne");
    await add(host, "ทางกลับบ้าน", "ทางกลับบ้าน");
    await shot(tv, "tv-03-lobby-full");

    // Start: interstitial, then playing.
    await tv.getByTestId("start-party").click();
    await expect(tv.getByTestId("tv-interstitial")).toBeVisible();
    await tv.waitForTimeout(1300);
    await shot(tv, "tv-04-interstitial");
    await expect(tv.getByTestId("fake-player")).toBeVisible({ timeout: 10_000 });
    await shot(tv, "tv-05-playing");

    // Phones while playing: guest is next.
    await expect(guest.getByTestId("turn-banner")).toHaveAttribute("data-turn", "next");
    await guest.getByRole("tab", { name: /Queue/ }).click();
    await shot(guest, "phone-08-queue-up-next");
    await host.getByRole("tab", { name: /Queue/ }).click();
    await shot(host, "phone-09-host-queue");
    await host.getByRole("button", { name: /^Remove Auld Lang Syne/ }).click();
    await shot(host, "phone-10-host-remove-confirm");
    await host.getByRole("button", { name: "Keep it" }).click();
    await host.getByRole("tab", { name: "Host" }).click();
    await shot(host, "phone-11-host-panel");
    await host.getByText("Re-pair the TV").click();
    await host.getByTestId("repair-tv").scrollIntoViewIfNeeded();
    await shot(host, "phone-11b-host-repair-tv");
    await host.getByText("Re-pair the TV").click();
    await host.getByTestId("host-pause").scrollIntoViewIfNeeded();
    await host.getByTestId("host-pause").click();
    await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "paused");
    await shot(tv, "tv-06-paused");
    await host.getByTestId("host-pause").click();
    await host.getByRole("button", { name: "Skip this song" }).click();
    await shot(host, "phone-12-host-skip-confirm");
    await host.getByRole("button", { name: "Yes, skip it" }).click();

    // Guest is up now.
    await expect(guest.getByTestId("turn-banner")).toHaveAttribute("data-turn", "now");
    await shot(guest, "phone-13-up-now");

    // Locked, with the refusal.
    await host.getByTestId("host-lock").click();
    await guest.getByRole("tab", { name: /Add a song/ }).click();
    await guest.getByRole("searchbox", { name: "Find a song" }).fill("jingle");
    await guest
      .getByRole("button", { name: "Add Jingle Bells", exact: true })
      .click({ force: true });
    await expect(guest.getByTestId("flash")).toHaveAttribute("data-tone", "error");
    await shot(guest, "phone-14-locked-refused");
    await host.getByTestId("host-lock").click();

    // Connection states.
    await guest.evaluate(() =>
      (
        window as unknown as { __encoreMock: { setConnection(s: string | null): void } }
      ).__encoreMock.setConnection("reconnecting"),
    );
    await shot(guest, "phone-15-reconnecting");
    await guest.evaluate(() =>
      (
        window as unknown as { __encoreMock: { setConnection(s: string | null): void } }
      ).__encoreMock.setConnection(null),
    );
    await context.setOffline(true);
    await expect(guest.getByTestId("connection-banner")).toContainText("offline");
    await shot(guest, "phone-16-offline");
    await context.setOffline(false);

    // TV reload needs one click for sound.
    await tv.reload();
    await expect(tv.getByTestId("tv")).toHaveAttribute("data-phase", "needs-start");
    await shot(tv, "tv-07-needs-start");
    await tv.getByTestId("resume-party").click();

    // Drain the queue for the idle screen: skip everything from the host.
    await host.getByRole("tab", { name: "Host" }).click();
    for (let i = 0; i < 6; i++) {
      const skip = host.getByRole("button", { name: "Skip this song" });
      if (await skip.isDisabled()) break;
      await skip.click();
      await host.getByRole("button", { name: "Yes, skip it" }).click();
      await host.waitForTimeout(300);
    }
    await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 20_000 });
    await shot(tv, "tv-08-idle");
    await guest.getByRole("tab", { name: /Queue/ }).click();
    await shot(guest, "phone-17-queue-empty");

    // Some history for the recap: one song that finished on its own.
    await tv.goto(
      tv
        .url()
        .replace("fakeSeconds=900", "fakeSeconds=1")
        .replace("interstitialSeconds=4", "interstitialSeconds=1"),
    );
    await tv.getByTestId("resume-party").click();
    await add(guest, "feliz", "Feliz Navidad");
    await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 20_000 });

    // End the night.
    await host.getByRole("button", { name: "End the night" }).click();
    await host.getByRole("button", { name: "Yes, end it" }).click();
    await expect(tv.getByTestId("recap")).toBeVisible();
    await shot(tv, "tv-09-recap");
    await expect(guest.getByTestId("room-ended")).toBeVisible();
    await shot(guest, "phone-18-ended");

    // Problem screen.
    await guest.goto("/room/ZZZZ");
    await expect(guest.getByTestId("problem")).toBeVisible();
    await shot(guest, "phone-19-room-not-found");

    if (theme.id === "classic") {
      await guest.goto("/");
      await shot(guest, "phone-00-home");
      await guest.goto("/join");
      await shot(guest, "phone-00-join-code");
    }
    await context.close();
  });
}
