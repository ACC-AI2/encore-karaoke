import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Trusted screens on the mock (localStorage "encore:mock:screen-untrusted" = "1"
 * turns this browser's trust off): the TV start screen says whether this screen
 * may play the household's files; file songs can't be queued for an untrusted
 * TV; a file song whose media is refused gets its own card; turning trust back
 * on works.
 */
test.use({ baseURL: LOCALHOST });

const KEY = "encore:mock:screen-untrusted";
const POLKA = { title: "Countdown Polka", query: "countdown" };

async function addSong(phone: Page, song: { title: string; query: string }) {
  await phone.getByRole("tab", { name: /Add a song/ }).click();
  await phone.getByRole("searchbox", { name: "Find a song" }).fill(song.query);
  await phone
    .getByRole("button", { name: `Add ${song.title}`, exact: true })
    .first()
    .click();
}

test("an untrusted screen: the start line, queueing refused, the card, then trust again", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext();
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1280, height: 720 });
  await tv.goto("/tv");
  await tv.evaluate((k) => localStorage.setItem(k, "1"), KEY);
  await tv.reload();
  const line = tv.getByTestId("screen-line");
  await expect(line).toHaveAttribute("data-trusted", "false");
  await expect(line).toHaveText(
    "Your own karaoke files: not allowed on this screen (set up in Admin → Files)",
  );

  // Starting a party is never blocked.
  await tv.goto("/tv?player=fake-youtube&interstitialSeconds=1");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const guest = await context.newPage();
  await guest.setViewportSize({ width: 390, height: 844 });
  await guest.goto(`/join/${code}`);
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await expect(guest.getByTestId("remote-guest")).toBeVisible();

  // A guest can't queue a file song for this TV, and is told so plainly.
  await addSong(guest, POLKA);
  const flash = guest.getByTestId("flash");
  await expect(flash).toHaveAttribute("data-tone", "error");
  await expect(flash).toContainText("can't be queued on this TV");
  await expect(flash).not.toContainText("Admin");

  // Trust again: it can be queued.
  await tv.evaluate((k) => localStorage.removeItem(k), KEY);
  await addSong(guest, POLKA);
  await expect(flash).toContainText(`Added ${POLKA.title}`);

  // Trust taken away before it plays: the TV says why, with the hint.
  await tv.evaluate((k) => localStorage.setItem(k, "1"), KEY);
  await tv.getByTestId("start-party").click();
  const card = tv.getByTestId("tv-refused");
  await expect(card).toHaveAttribute("data-reason", "untrusted", { timeout: 15_000 });
  await expect(card).toContainText("This screen isn’t allowed to play your own karaoke files yet");
  await expect(tv.getByTestId("tv-refused-hint")).toContainText("Admin");

  // And the start line says allowed once trust is back.
  await tv.evaluate((k) => localStorage.removeItem(k), KEY);
  await tv.goto("/tv");
  await expect(tv.getByTestId("screen-line")).toHaveAttribute("data-trusted", "true");
  await expect(tv.getByTestId("screen-line")).toContainText("allowed on this screen");
  await context.close();
});
