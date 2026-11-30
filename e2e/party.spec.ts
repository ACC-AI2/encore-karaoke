import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

// By name: on a bare IP address /tv first asks to reopen by name (YouTube
// refuses most karaoke videos there). Those paths have their own tests.
test.use({ baseURL: LOCALHOST });

/**
 * One whole party on the mock room client, in a single browser context with
 * three pages: the TV (1920x1080), the host's phone and a guest's phone
 * (390x844). Pages share localStorage and BroadcastChannel; each tab is its
 * own device (identity in sessionStorage).
 *
 * Playback uses the TV's test seam: `?player=fake&fakeSeconds=N` swaps the
 * YouTube IFrame player for a stand-in that "plays" for N seconds of unpaused
 * time and then ends; `interstitialSeconds=1` shortens the between-songs card.
 */

const PHONE = { width: 390, height: 844 };
const TV_PARAMS = "player=fake&fakeSeconds=6&interstitialSeconds=1";

const SONGS = {
  lastChristmas: { id: "JRNs1yGfbsU", title: "Last Christmas", query: "last christmas" },
  jingleBells: { id: "DDXgYDn3XPo", title: "Jingle Bells", query: "jingle" },
  bohemian: { id: "yvEcMrstp80", title: "Bohemian Rhapsody", query: "bohemian" },
  dancingQueen: { id: "Ge01y3IRrXE", title: "Dancing Queen", query: "dancing queen" },
};

async function addSong(phone: Page, song: { title: string; query: string }) {
  await phone.getByRole("tab", { name: /Add a song/ }).click();
  const search = phone.getByRole("searchbox", { name: "Find a song" });
  await search.fill(song.query);
  await phone
    .getByRole("button", { name: `Add ${song.title}`, exact: true })
    .first()
    .click();
  await expect(phone.getByTestId("flash")).toContainText(`Added ${song.title}`);
}

async function openQueue(phone: Page) {
  await phone.getByRole("tab", { name: /Queue/ }).click();
  return phone.getByTestId("queue-list");
}

test("a whole party: create, claim, join, queue, control, drain", async ({ browser }) => {
  test.setTimeout(150_000);
  const context = await browser.newContext();

  // TV creates the room.
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto(`/tv?${TV_PARAMS}`);
  await tv.getByRole("radio", { name: /Stage/ }).check({ force: true });
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  await expect(tv.getByTestId("tv")).toHaveAttribute("data-phase", "lobby");
  await expect(tv.getByLabel(`Room code ${code.split("").join(" ")}`).first()).toBeVisible();

  // Host claims through the host QR's link. NEXT_PUBLIC_APP_URL may point the
  // QR at another host name, so keep only the path and query.
  const hostHref = await tv
    .getByTestId("tv-host-qr")
    .locator("[data-href]")
    .getAttribute("data-href");
  const hostUrl = new URL(hostHref!);
  expect(hostUrl.pathname).toBe(`/host/${code}`);
  const host = await context.newPage();
  await host.setViewportSize(PHONE);
  await host.goto(hostUrl.pathname + hostUrl.search + hostUrl.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await expect(host.getByTestId("remote-host")).toBeVisible();
  // The key travelled in the fragment and is gone from the address bar now.
  expect(hostUrl.hash).toMatch(/^#key=/);
  expect(hostUrl.search).toBe("");
  await expect(host).toHaveURL(new RegExp(`/host/${code}$`));

  // Guest joins by typing the code.
  const guest = await context.newPage();
  await guest.setViewportSize(PHONE);
  await guest.goto("/join");
  // A wrong code is refused before the name step.
  await guest.getByLabel("Room code").fill(code === "ZZZZ" ? "YYYY" : "ZZZZ");
  await guest.getByRole("button", { name: "Next", exact: true }).click();
  await expect(guest.getByText("There's no party with that code", { exact: false })).toBeVisible();
  await guest.getByLabel("Room code").fill(code.toLowerCase());
  await guest.getByRole("button", { name: "Next", exact: true }).click();
  await expect(guest).toHaveURL(new RegExp(`/join/${code}$`));
  // The name step wears the room's theme (Stage, picked on the TV above).
  await expect(guest.locator("[data-theme-id]")).toHaveAttribute("data-theme-id", "classic");
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await expect(guest.getByTestId("remote-guest")).toBeVisible();
  await expect(guest).toHaveURL(new RegExp(`/room/${code}$`));

  // The TV lobby shows who has joined; the host QR gives way to the host's name.
  await expect(tv.getByTestId("tv-guests")).toContainText("Ploy");
  await expect(tv.getByTestId("tv-guests")).toContainText("Nok");
  await expect(tv.getByTestId("tv-host-joined")).toContainText("Ploy is hosting");
  await expect(tv.getByTestId("tv-host-qr")).toHaveCount(0);

  // Both add songs.
  await addSong(guest, SONGS.lastChristmas);
  await addSong(guest, SONGS.jingleBells);
  await addSong(host, SONGS.bohemian);
  await addSong(host, SONGS.dancingQueen);
  await expect(tv.getByText("4 songs are waiting")).toBeVisible();

  // The TV starts: interstitial, then the first song.
  await tv.getByTestId("start-party").click();
  const player = tv.getByTestId("fake-player");
  await expect(player).toHaveAttribute("data-video-id", SONGS.lastChristmas.id, {
    timeout: 10_000,
  });
  await expect(player).toHaveAttribute("data-state", "playing");
  await expect(guest.getByTestId("turn-banner")).toHaveAttribute("data-turn", "now");

  // The queue shows on all three screens.
  const upNext = tv.getByTestId("tv-up-next");
  for (const s of [SONGS.jingleBells, SONGS.bohemian, SONGS.dancingQueen]) {
    await expect(upNext).toContainText(s.title);
  }
  const guestQueue = await openQueue(guest);
  const hostQueue = await openQueue(host);
  await expect(guestQueue.getByTestId("queue-item")).toHaveCount(3);
  await expect(hostQueue.getByTestId("queue-item")).toHaveCount(3);

  // Host reorders: Dancing Queen plays next.
  await host.getByRole("button", { name: `Play ${SONGS.dancingQueen.title}, Ploy next` }).click();
  await expect(guestQueue.getByTestId("queue-item").first()).toContainText(
    SONGS.dancingQueen.title,
  );
  await expect(upNext.locator("li").first()).toContainText(SONGS.dancingQueen.title);

  // Host pauses and resumes.
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByTestId("host-pause").click();
  await expect(player).toHaveAttribute("data-state", "paused");
  await expect(host.getByTestId("host-pause")).toHaveText("Resume");
  await host.getByTestId("host-pause").click();
  await expect(player).toHaveAttribute("data-state", "playing");

  // Host skips (with confirmation): Dancing Queen comes on.
  await host.getByRole("button", { name: "Skip this song" }).click();
  await host.getByRole("button", { name: "Yes, skip it" }).click();
  await expect(player).toHaveAttribute("data-video-id", SONGS.dancingQueen.id, { timeout: 10_000 });

  // The guest removes their own song (Jingle Bells), with confirmation.
  await guest.getByRole("button", { name: `Remove ${SONGS.jingleBells.title}, Nok` }).click();
  await guest.getByRole("button", { name: "Yes, remove it" }).click();
  await expect(guestQueue.getByTestId("queue-item")).toHaveCount(1);
  await expect(upNext).not.toContainText(SONGS.jingleBells.title);
  // ...and cannot remove someone else's.
  await expect(
    guest.getByRole("button", { name: `Remove ${SONGS.bohemian.title}, Ploy` }),
  ).toHaveCount(0);

  // The host locks the queue: the guest sees it, and an add is refused.
  await host.getByTestId("host-lock").click();
  await expect(host.getByTestId("lock-state")).toContainText("Locked");
  await expect(guest.getByTestId("locked-banner")).toBeVisible();
  await guest.getByRole("tab", { name: /Add a song/ }).click();
  await guest.getByRole("searchbox", { name: "Find a song" }).fill("silent night");
  const lockedAdd = guest.getByRole("button", { name: "Add Silent Night", exact: true });
  await expect(lockedAdd).toHaveAttribute("aria-disabled", "true");
  // aria-disabled keeps it tappable so the phone can say why; Playwright needs force for that.
  await lockedAdd.click({ force: true });
  await expect(guest.getByTestId("flash")).toHaveAttribute("data-tone", "error");
  await expect(guest.getByTestId("flash")).toContainText("The host has locked the queue");

  // The queue drains by itself: Dancing Queen ends, Bohemian Rhapsody plays and ends.
  await expect(player).toHaveAttribute("data-video-id", SONGS.bohemian.id, { timeout: 20_000 });
  await expect(tv.getByTestId("tv-idle")).toBeVisible({ timeout: 20_000 });
  await expect(tv.getByRole("heading", { name: "Add a song from your phone" })).toBeVisible();
  const finalQueue = await openQueue(guest);
  await expect(guest.getByRole("heading", { name: "The queue is empty" })).toBeVisible();
  await expect(finalQueue).toHaveCount(0);

  await context.close();
});
