import { expect, test, type Page } from "@playwright/test";
import { ORIGIN } from "./e2e-env";

/**
 * The add screen's language filter, on the mock room client: All / English /
 * Thai / Indonesian (a dropdown) narrows the catalogue search, the choice survives a reload (per phone,
 * localStorage), and the control fits a 360 px phone.
 *
 * Screenshots: set SCREENS_DIR to save language-*.png there.
 */
test.use({ baseURL: ORIGIN });

const SCREENS = process.env.SCREENS_DIR;

async function openRoom(page: Page) {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/tv?player=fake");
  await page.getByRole("radio", { name: /Stage/ }).check({ force: true });
  await page.getByRole("button", { name: /Open the room/ }).click();
  await page.waitForURL(/\/tv\/[A-Z]{4}\?/);
  return new URL(page.url()).pathname.split("/")[2];
}

/** The language of every result row's title: "th" or "" (English carries no lang). */
async function resultLanguages(page: Page) {
  const rows = page.getByTestId("add-panel").getByTestId("song-row");
  await expect(rows.first()).toBeVisible();
  return rows.evaluateAll((els) =>
    els.map((el) => el.querySelector("p")?.getAttribute("lang") ?? ""),
  );
}

test("phone language filter: Thai shows only Thai songs and is remembered", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  const tv = await context.newPage();
  const code = await openRoom(tv);

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 360, height: 780 });
  await phone.goto(`/join/${code}`);
  await phone.getByLabel("Your name").fill("Nok");
  await phone.getByRole("button", { name: "Join the party" }).click();
  await expect(phone.getByTestId("remote-guest")).toBeVisible();

  // A dropdown that starts on All languages.
  const filter = phone.getByRole("combobox", { name: "Songs in" });
  await expect(filter).toHaveValue("any");
  await expect(filter.locator("option")).toHaveText([
    "All languages",
    "English",
    "Thai (ไทย)",
    "Indonesian (Bahasa Indonesia)",
  ]);

  // "karaoke" is in every raw title: both languages come back.
  const search = phone.getByRole("searchbox", { name: "Find a song" });
  await search.fill("karaoke");
  await expect(phone.getByRole("heading", { name: /^\d+ songs?$/ })).toBeVisible();
  const mixed = await resultLanguages(phone);
  expect(mixed).toContain("th");
  expect(mixed).toContain("");

  // Thai: only Thai songs, and the heading says so.
  await filter.selectOption("th");
  await expect(phone.getByRole("heading", { name: /^\d+ Thai songs?$/ })).toBeVisible();
  const thaiOnly = await resultLanguages(phone);
  expect(thaiOnly.length).toBeGreaterThan(0);
  expect(new Set(thaiOnly)).toEqual(new Set(["th"]));

  await filter.selectOption("en");
  await expect(phone.getByRole("heading", { name: /^\d+ English songs?$/ })).toBeVisible();
  expect(new Set(await resultLanguages(phone))).toEqual(new Set([""]));

  // Indonesian: only songs marked Indonesian (the heading says so).
  await filter.selectOption("id");
  await expect(phone.getByRole("heading", { name: /^\d+ Indonesian songs?$/ })).toBeVisible();
  await filter.selectOption("th");

  // The control fits a 360 px phone: inside the window, no sideways scroll.
  const box = (await phone.getByTestId("language-filter").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  // Reload: still Thai, and the search uses it.
  await phone.reload();
  await expect(phone.getByTestId("remote-guest")).toBeVisible();
  await expect(phone.getByRole("combobox", { name: "Songs in" })).toHaveValue("th");
  await phone.getByRole("searchbox", { name: "Find a song" }).fill("karaoke");
  await expect(phone.getByRole("heading", { name: /^\d+ Thai songs?$/ })).toBeVisible();
  expect(new Set(await resultLanguages(phone))).toEqual(new Set(["th"]));
  if (SCREENS) {
    await phone.getByRole("searchbox", { name: "Find a song" }).blur();
    await phone.screenshot({ path: `${SCREENS}/language-filter.png` });
  }
  await context.close();
});
