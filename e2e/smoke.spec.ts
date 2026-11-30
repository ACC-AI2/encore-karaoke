import { expect, test } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";
import { DEV_PORT, homeAddress, routeToDevServer } from "./home-address";

// By name: on a bare IP address /tv first asks to reopen by name (YouTube
// refuses most karaoke videos there). Those paths have their own tests.
test.use({ baseURL: LOCALHOST });

test("home offers both ways in", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Encore" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Start a party on this screen" })).toHaveAttribute(
    "href",
    "/tv",
  );
  await page.getByLabel("Join a party").fill("abcd");
  await page.getByRole("button", { name: "Join" }).click();
  await expect(page).toHaveURL(/\/join\/ABCD$/);
});

test("/tv offers the three themes", async ({ page }) => {
  const response = await page.goto("/tv");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Pick tonight’s theme" })).toBeVisible();
  for (const name of ["Stage", "Christmas", "New Year"]) {
    await expect(page.getByRole("radio", { name: new RegExp(name) })).toBeAttached();
  }
});

test("an unknown room says so in plain words", async ({ page }) => {
  await page.goto("/room/ZZZZ");
  await expect(page.getByTestId("problem")).toHaveAttribute("data-error", "room_not_found");
  await expect(page.getByRole("heading", { name: "No party with that code" })).toBeVisible();
});

test("/host without joining sends the phone to the join screen", async ({ page, context }) => {
  // A room must exist for the redirect: create one from a "TV" tab first.
  const tv = await context.newPage();
  await tv.goto("/tv");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}$/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  await page.goto(`/host/${code}`);
  await expect(page).toHaveURL(new RegExp(`/join/${code}$`));
});

test("a TV that lost its identity re-pairs with the host link", async ({ context }) => {
  const oldTv = await context.newPage();
  await oldTv.goto("/tv?player=fake");
  await oldTv.getByRole("button", { name: /Open the room/ }).click();
  await oldTv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(oldTv.url()).pathname.split("/")[2];
  const href = await oldTv
    .getByTestId("tv-host-qr")
    .locator("[data-href]")
    .getAttribute("data-href");
  const key = new URLSearchParams(new URL(href!).hash.slice(1)).get("key");

  // A fresh tab is a fresh device: not this party's TV.
  const newTv = await context.newPage();
  await newTv.goto(`/tv/${code}?player=fake`);
  await expect(
    newTv.getByRole("heading", { name: "This screen isn't the TV for this party" }),
  ).toBeVisible();

  await newTv.goto(`/tv/${code}?player=fake#key=${key}`);
  await expect(newTv.getByTestId("tv")).toHaveAttribute("data-phase", "lobby");
  await expect(newTv).toHaveURL(new RegExp(`/tv/${code}\\?player=fake$`));
  // The old screen is a guest now, and says so at once.
  await expect(
    oldTv.getByRole("heading", { name: "This screen isn't the TV for this party" }),
  ).toBeVisible();
});

test("the TV computer can host from a second tab", async ({ context }) => {
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  // The join address under the QR is a real link too.
  await expect(tv.getByTestId("join-link").first()).toHaveAttribute(
    "href",
    new RegExp(`/join/${code}$`),
  );

  const [hostTab] = await Promise.all([
    context.waitForEvent("page"),
    tv.getByRole("link", { name: "Host from this device (opens a new tab)" }).click(),
  ]);
  await hostTab.waitForLoadState();
  await hostTab.getByLabel("Your name").fill("Sam");
  await hostTab.getByRole("button", { name: "Take the host controls" }).click();
  // A computer-sized tab gets the host console: everything on one desk, no tabs.
  await expect(hostTab.getByTestId("host-console")).toBeVisible();
  await expect(hostTab.getByRole("tablist")).toHaveCount(0);

  await hostTab.getByRole("searchbox", { name: "Find a song" }).fill("jingle");
  await hostTab.getByRole("button", { name: "Add Jingle Bells", exact: true }).click();
  await expect(hostTab.getByTestId("flash")).toContainText("Added Jingle Bells");
  await expect(hostTab.getByTestId("console-now")).toBeVisible();
  await expect(tv.getByText("1 song is waiting")).toBeVisible();
});

// This install's number address and its name (ENCORE_KNOWN_HOSTS): the reopen button
// only knows names for the install's own addresses.
const HOME = homeAddress();
const LAN = HOME.numericOrigin;

test.describe("at a number address", () => {
  test.beforeEach(({ context }) => routeToDevServer(context, [HOME.ip, HOME.name]));

  test("/tv asks to reopen by name before a room exists", async ({ page }) => {
    await page.goto(`${LAN}/tv?player=fake`);
    await expect(page.getByTestId("numeric-host-block")).toBeVisible();
    await expect(page.getByRole("button", { name: /Open the room/ })).toHaveCount(0);
    const reopen = page.getByTestId("numeric-host-reopen");
    await expect(reopen).toHaveAttribute("href", `${HOME.namedOrigin}/tv?player=fake`);
    await reopen.click();
    await expect(page).toHaveURL(`${HOME.namedOrigin}/tv?player=fake`);
    await expect(page.getByTestId("numeric-host-block")).toHaveCount(0);
    await expect(page.getByTestId("ip-warning")).toHaveCount(0);
    // The page works there (dev origins allowed): a room opens.
    await page.getByRole("button", { name: /Open the room/ }).click();
    await expect(page.getByTestId("tv")).toHaveAttribute("data-phase", "lobby");
  });

  test("continue anyway keeps a smaller warning, and / starts the party by name", async ({
    page,
  }) => {
    await page.goto(`${LAN}/`);
    await expect(page.getByTestId("numeric-host-start")).toBeVisible();
    await expect(page.getByRole("link", { name: "Start a party on this screen" })).toHaveAttribute(
      "href",
      `${HOME.namedOrigin}/tv`,
    );
    await page.goto(`${LAN}/tv`);
    await page.getByRole("button", { name: "Continue anyway" }).click();
    await expect(page.getByRole("heading", { name: "Pick tonight’s theme" })).toBeVisible();
    await expect(page.getByTestId("ip-warning")).toBeVisible();
  });
});

test("an address with no known name says so, and names the generic fix", async ({ page }) => {
  await page.goto(`http://127.0.0.1:${DEV_PORT}/tv`);
  const block = page.getByTestId("numeric-host-block");
  await expect(block).toContainText("There is no name to offer");
  await expect(block).toContainText(`127.0.0.1.nip.io:${DEV_PORT}`);
  await expect(page.getByTestId("numeric-host-reopen")).toHaveCount(0);
});

test("old ?key= host links still work and the key leaves the address bar", async ({ context }) => {
  const tv = await context.newPage();
  await tv.goto("/tv?player=fake");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  expect(href).toContain("#key=");
  expect(href).not.toContain("?key=");
  const key = new URLSearchParams(new URL(href!).hash.slice(1)).get("key");

  const host = await context.newPage();
  await host.goto(`/host/${code}?key=${key}`);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await expect(host.getByTestId("host-console")).toBeVisible();
  expect(new URL(host.url()).search).toBe("");
  expect(new URL(host.url()).hash).toBe("");
});

test("host from this device with one identity per browser (like the real client)", async ({
  context,
}) => {
  await context.addInitScript(() => localStorage.setItem("encore:mock:identity", "browser"));
  const tv = await context.newPage();
  await tv.setViewportSize({ width: 1920, height: 1080 });
  await tv.goto("/tv?player=fake&fakeSeconds=30&interstitialSeconds=1");
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);

  const [hostTab] = await Promise.all([
    context.waitForEvent("page"),
    tv.getByRole("link", { name: "Host from this device (opens a new tab)" }).click(),
  ]);
  await hostTab.waitForLoadState();
  // The singing name, once.
  await hostTab.getByLabel("Your name").fill("Sam");
  await hostTab.getByRole("button", { name: "Take the host controls" }).click();
  await expect(hostTab.getByTestId("host-console")).toBeVisible();

  // The lobby knows the TV itself is hosting, under that name.
  await expect(tv.getByTestId("tv-host-here")).toContainText("Hosting from this device as Sam");
  await expect(tv.getByTestId("tv-host-qr")).toHaveCount(0);

  // Songs go in under Sam; the host controls work for the TV's own identity.
  await hostTab.getByRole("searchbox", { name: "Find a song" }).fill("jingle");
  await hostTab.getByRole("button", { name: "Add Jingle Bells", exact: true }).click();
  await expect(hostTab.getByTestId("flash")).toContainText("Added Jingle Bells");
  await tv.bringToFront();
  await tv.getByTestId("start-party").click();
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "playing", {
    timeout: 10_000,
  });
  await expect(tv.getByTestId("tv-now-singing")).toContainText("Sam");
  await expect(hostTab.getByTestId("console-now-singer")).toHaveText("Sam");
  await expect(hostTab.getByTestId("console-now-state")).toHaveText("You're singing now");
  await hostTab.getByTestId("host-pause").click();
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-state", "paused");
});
