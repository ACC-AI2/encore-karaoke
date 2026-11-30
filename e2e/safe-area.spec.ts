import { expect, test, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";

/**
 * Phones with a notch and a home indicator. Chromium can't emulate
 * env(safe-area-inset-*), so this sets the app's --safe-* variables (which
 * default to those env values) to an iPhone's insets and measures that nothing
 * important sits under them.
 */
test.use({ baseURL: LOCALHOST });

const TOP = 47;
const BOTTOM = 34;
const H = 844;

async function simulateInsets(page: Page) {
  await page.addStyleTag({
    content: `:root { --safe-top: ${TOP}px !important; --safe-bottom: ${BOTTOM}px !important; }`,
  });
}

test("the remote keeps its tabs, toasts and last items clear of the home indicator", async ({
  context,
}) => {
  const tv = await context.newPage();
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];

  const phone = await context.newPage();
  await phone.setViewportSize({ width: 390, height: H });
  await phone.goto(`/join/${code}`);
  await simulateInsets(phone);
  await phone.getByLabel("Your name").fill("Nok");
  const join = phone.getByRole("button", { name: "Join the party" });
  await phone.mouse.wheel(0, 10_000); // to the end of the form
  await phone.waitForTimeout(300);
  const joinBox = (await join.boundingBox())!;
  expect(joinBox.y + joinBox.height, "join button clears the home indicator").toBeLessThanOrEqual(
    H - BOTTOM,
  );
  await join.click();
  await expect(phone.getByTestId("remote-guest")).toBeVisible();
  await simulateInsets(phone);

  // Header below the notch.
  const header = (await phone.locator("header").first().boundingBox())!;
  const code0 = (await phone
    .getByLabel(/^Room code/)
    .first()
    .boundingBox())!;
  expect(code0.y, "room code below the notch").toBeGreaterThanOrEqual(TOP);
  expect(header.y).toBe(0);

  // Tabs above the home indicator.
  for (const tab of await phone.getByRole("tab").all()) {
    const b = (await tab.boundingBox())!;
    expect(b.y + b.height, "tab above the home indicator").toBeLessThanOrEqual(H - BOTTOM);
  }
  const nav = (await phone.getByRole("navigation", { name: "Remote" }).boundingBox())!;

  // A toast sits above the tab bar.
  await phone.getByRole("searchbox", { name: "Find a song" }).fill("jingle");
  await phone.getByRole("button", { name: "Add Jingle Bells", exact: true }).click();
  await expect(phone.getByTestId("flash")).toBeVisible();
  await phone.waitForTimeout(700); // its entrance animation
  const flash = (await phone.getByTestId("flash").boundingBox())!;
  expect(flash.y + flash.height, "toast above the tab bar").toBeLessThanOrEqual(nav.y);

  // Scrolled to the end, the last thing on the Add screen clears the tab bar.
  await phone.getByRole("searchbox", { name: "Find a song" }).fill("");
  await phone.mouse.wheel(0, 10_000);
  await phone.waitForTimeout(300);
  const last = (await phone.getByText("Paste a YouTube link").boundingBox())!;
  expect(last.y + last.height, "last item scrolls clear of the tab bar").toBeLessThanOrEqual(nav.y);
  await phone.screenshot({ path: test.info().outputPath("remote-with-insets.png") });
});
