import { expect, test, type Page } from "@playwright/test";
import { signInAdmin } from "./admin-auth";
import { NO_ADMIN, NO_DATABASE } from "./e2e-env";

/**
 * Admin → Rooms against the real Supabase project (the admin area reads rooms with
 * the service-role client; the dev server's own parties run on the in-browser mock
 * and never show here).
 *
 * Read-only on purpose: it never ends or deletes a room, because the rooms it sees
 * are real parties. Ending and deleting are covered by unit tests and the manual
 * check list in docs/ADMIN-GUIDE.md ("Rooms").
 */

const DB_WAIT = 15_000;
const NO_SUCH_ROOM = "00000000-0000-4000-8000-00000000dead";

test.skip(!!(NO_DATABASE ?? NO_ADMIN), NO_DATABASE ?? NO_ADMIN ?? "");

const signIn = (page: Page) => signInAdmin(page);

test("signed out, the rooms pages send you to sign in and show nothing", async ({ page }) => {
  for (const path of ["/admin/rooms", `/admin/rooms/${NO_SUCH_ROOM}`]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
    await expect(page.getByRole("heading", { name: "Rooms" })).toHaveCount(0);
  }
});

test("the rooms page: totals, active rooms or the empty note, the ended list, refresh", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/admin/rooms");
  await expect(page.getByRole("heading", { name: "Rooms", level: 1 })).toBeVisible({
    timeout: DB_WAIT,
  });
  const totals = page.getByTestId("rooms-totals");
  await expect(totals).toContainText("active room");
  await expect(totals).toContainText("people in them");
  await expect(totals).toContainText("songs waiting");

  const table = page.getByRole("table", { name: "Active rooms" });
  const empty = page.getByTestId("rooms-empty");
  await expect(table.or(empty)).toBeVisible();
  if (await table.count()) {
    // Every row offers End and Delete, each naming its room; nothing is clicked.
    const first = table.locator("tbody tr").first();
    const code = (await first.locator("td").first().innerText()).trim();
    expect(code).toMatch(/^[A-Z]{4}$/);
    await expect(first.getByRole("button", { name: `End party ${code}` })).toBeVisible();
    await expect(first.getByRole("button", { name: `Delete room ${code}` })).toBeVisible();
    // Opening the confirm names the room, and Keep closes it without a change.
    await first.getByRole("button", { name: `Delete room ${code}` }).click();
    await expect(first.getByRole("group", { name: `Delete room ${code}?` })).toBeVisible();
    await first.getByRole("button", { name: "Keep it" }).click();
    await expect(first.getByRole("group", { name: `Delete room ${code}?` })).toHaveCount(0);
  }

  const ended = page.getByTestId("rooms-ended");
  await expect(ended).toContainText("Ended in the last 7 days");

  const asOf = page.getByTestId("rooms-as-of");
  const before = await asOf.innerText();
  await page.waitForTimeout(1100); // the stamp has one-second resolution
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(asOf).not.toHaveText(before, { timeout: DB_WAIT });

  // No host keys or room secrets in what the page received.
  const html = await page.content();
  expect(html).not.toMatch(/host_key|hostKey|room_secrets/);
});

test("a room's page: people, waiting and history; an unknown room says so", async ({ page }) => {
  await signIn(page);
  await page.goto(`/admin/rooms/${NO_SUCH_ROOM}`);
  await expect(page.getByTestId("room-missing")).toBeVisible({ timeout: DB_WAIT });
  await page.goto("/admin/rooms/not-a-room-id");
  await expect(page.getByTestId("room-missing")).toBeVisible({ timeout: DB_WAIT });

  await page.goto("/admin/rooms");
  await expect(page.getByRole("heading", { name: "Rooms", level: 1 })).toBeVisible({
    timeout: DB_WAIT,
  });
  await page.getByTestId("rooms-ended").locator("summary").click(); // ended rooms are folded
  const link = page.locator('a[href^="/admin/rooms/"]:visible').first();
  test.skip(!(await link.count()), "no room in the database to open");
  const code = (await link.innerText()).trim();
  await link.click();
  await expect(page.getByTestId("room-code")).toHaveText(code, { timeout: DB_WAIT });
  await expect(page.getByRole("heading", { name: /^People/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Waiting/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^History/ })).toBeVisible();
});
