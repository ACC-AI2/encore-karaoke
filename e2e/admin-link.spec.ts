import { expect, test } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * The quiet "Admin" link: at the bottom of the home page and of the TV's start screen.
 * Not on the join screen, the guest remote or the TV during a party. Anyone who reaches
 * the home page sees it (a guest's "Back to the start" leads there); the admin area still
 * needs the password.
 */
test.use({ baseURL: LOCALHOST });

test("the home page has a small Admin link at the bottom, reachable by keyboard", async ({
  page,
}) => {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const link = page.getByRole("link", { name: "Admin", exact: true });
    await expect(link).toHaveAttribute("href", "/admin");
    await link.focus();
    await expect(link).toBeFocused();
    // Below the two ways in, inside the window, no horizontal scroll.
    const box = (await link.boundingBox())!;
    const join = (await page.getByLabel("Join a party").boundingBox())!;
    expect(box.y).toBeGreaterThan(join.y + join.height);
    expect(box.y + box.height).toBeLessThanOrEqual(
      await page.evaluate(() => document.documentElement.scrollHeight),
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      viewport.width,
    );
  }
});

test("the TV start screen has it inside the 16:9 stage, clear of everything else; the join screen, remote and party TV don't", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const tv = await context.newPage();
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1280, height: 720 },
    { width: 844, height: 390 },
  ]) {
    await tv.setViewportSize(viewport);
    await tv.goto("/tv?player=fake");
    const link = tv.getByRole("link", { name: "Admin", exact: true });
    await expect(link).toHaveAttribute("href", "/admin");
    await link.focus();
    await expect(link).toBeFocused();
    const stage = (await tv.locator("main.tv-stage").boundingBox())!;
    expect(Math.abs(stage.width / stage.height - 16 / 9)).toBeLessThan(0.01);
    const box = (await link.boundingBox())!;
    const where = `${viewport.width}x${viewport.height}`;
    expect(box.x, where).toBeGreaterThanOrEqual(stage.x);
    expect(box.y + box.height, where).toBeLessThanOrEqual(stage.y + stage.height + 1);
    // Overlaps none of the start screen's own controls.
    for (const other of await tv.locator("main.tv-stage button, main.tv-stage label").all()) {
      const o = await other.boundingBox();
      if (!o) continue;
      const overlap =
        box.x < o.x + o.width &&
        o.x < box.x + box.width &&
        box.y < o.y + o.height &&
        o.y < box.y + box.height;
      expect(overlap, `${where}: Admin link over "${await other.innerText()}"`).toBe(false);
    }
  }

  // Once the room is open: no Admin link on the TV, nor on a guest's phone.
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  await expect(tv.getByTestId("tv")).toBeVisible();
  await expect(tv.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.goto(`/join/${code}`);
  await expect(phone.getByLabel("Your name")).toBeVisible();
  await expect(phone.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await phone.getByLabel("Your name").fill("Nok");
  await phone.getByRole("button", { name: "Join the party" }).click();
  await expect(phone.getByTestId("remote-guest")).toBeVisible();
  await expect(phone.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await context.close();
});
