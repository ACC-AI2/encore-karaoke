import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { NO_ADMIN } from "./e2e-env";
import { ADMIN_PASSWORD, ADMIN_USER, SESSION_COOKIE, signInAdmin } from "./admin-auth";

/**
 * Changing the admin username and password on the Account page, on the DEV server only.
 * It runs alone, after every other spec (its own Playwright project), because a change
 * signs every other session out.
 *
 * Safety:
 * - Before saving anything it checks that the Account page names the dev server's own
 *   file (.data/admin-credentials.dev.json, from ecosystem.config.cjs); against any other
 *   server or file it stops without changing anything.
 * - It copies that file's bytes first and writes them back at the end (never deletes it),
 *   so the dev server's password is exactly what it was. If there was no file, it removes
 *   the one it created.
 *
 * On its own: `pnpm exec playwright test e2e/admin-account.spec.ts --no-deps` (without
 * --no-deps Playwright first runs the whole suite it depends on).
 */
const DEV_FILE = join(process.cwd(), ".data", "admin-credentials.dev.json");
const NEW_USER = "e2e-owner";
const NEW_PASSWORD = "e2e new password 1";

test.describe.configure({ mode: "serial" });
test.skip(!!NO_ADMIN, NO_ADMIN ?? "");

const original: Buffer | null = existsSync(DEV_FILE) ? readFileSync(DEV_FILE) : null;
let touched = false;

/** Puts the dev file back exactly as it was found (atomically, 0600). */
function restore() {
  if (!touched) return;
  if (original) {
    const tmp = `${DEV_FILE}.e2e-restore.tmp`;
    writeFileSync(tmp, original, { mode: 0o600 });
    renameSync(tmp, DEV_FILE);
  } else rmSync(DEV_FILE, { force: true });
  touched = false;
}
test.afterAll(restore);

const sessionCookie = async (page: Page) =>
  (await page.context().cookies()).find((c) => c.name === SESSION_COOKIE)?.value;

test("change the username and password, then the dev server's own file is restored", async ({
  page,
  browser,
}) => {
  test.setTimeout(60_000);
  await signInAdmin(page);
  await page.getByRole("link", { name: "Account" }).click();
  await expect(page).toHaveURL(/\/admin\/account$/);
  await expect(page.getByRole("heading", { level: 1, name: "Account" })).toBeVisible();

  // Safety stop: this must be the dev server's own file, never production's.
  await expect(page.locator(".ad-account-path")).toHaveText(DEV_FILE);

  // Another device, signed in before the change.
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await signInAdmin(otherPage);

  const current = page.getByLabel("Current password");
  const user = page.getByLabel("New username");
  const pw = page.getByLabel("New password", { exact: true });
  const repeat = page.getByLabel("Repeat new password");
  await expect(current).toHaveAttribute("autocomplete", "current-password");
  await expect(user).toHaveAttribute("autocomplete", "username");
  await expect(user).toHaveValue(ADMIN_USER);
  const save = page.getByRole("button", { name: "Save username and password" });

  // Inline errors; nothing is saved.
  await current.fill(ADMIN_PASSWORD);
  await user.fill(NEW_USER);
  await pw.fill("short");
  await repeat.fill("short");
  await save.click();
  await expect(pw).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("At least 8 characters.", { exact: true })).toBeVisible();
  await expect(user).toHaveValue(NEW_USER); // what was typed comes back
  await current.fill(ADMIN_PASSWORD);
  await pw.fill(NEW_PASSWORD);
  await repeat.fill(`${NEW_PASSWORD}x`);
  await save.click();
  await expect(page.getByText("The two new passwords are different.")).toBeVisible();
  if (original) expect(readFileSync(DEV_FILE).equals(original)).toBe(true);

  // Saved: this browser stays in (a new cookie).
  const before = await sessionCookie(page);
  await current.fill(ADMIN_PASSWORD);
  await pw.fill(NEW_PASSWORD);
  await repeat.fill(NEW_PASSWORD);
  touched = true;
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
  expect(statSync(DEV_FILE).mode & 0o777).toBe(0o600);
  expect(await sessionCookie(page)).not.toBe(before);
  await page.goto("/admin/status");
  await expect(page).toHaveURL(/\/admin\/status$/);

  // The other device is signed out.
  await otherPage.goto("/admin/status");
  await expect(otherPage).toHaveURL(/\/admin\/login$/);
  await other.close();

  // The old pair no longer works; the new pair does.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/admin\/login$/);
  await page.getByLabel("Username").fill(ADMIN_USER);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("#login-error")).toHaveText("That username or password is wrong.");
  await signInAdmin(page, "", NEW_USER, NEW_PASSWORD);

  // Put the file back as it was: the original pair works again, the new one doesn't.
  restore();
  if (original) expect(readFileSync(DEV_FILE).equals(original)).toBe(true);
  await page.goto("/admin/status");
  await expect(page).toHaveURL(/\/admin\/login$/);
  if (original) await signInAdmin(page);
});
