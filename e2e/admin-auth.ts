import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

/**
 * How the e2e tests sign in to /admin on the dev server: E2E_ADMIN_USER and
 * E2E_ADMIN_PASSWORD; else .data/e2e-admin.json ({"user","password"}, 0600, gitignored:
 * the dev server's own random password, which lives in .data/admin-credentials.dev.json);
 * else admin / admin (only a server Playwright starts itself on 127.0.0.1 allows that).
 * The dev server never shares a sign-in file with production, so the production password
 * never changes what these tests use. Never print these values.
 */
function fromFile(): { user: string; password: string } | null {
  try {
    const j = JSON.parse(readFileSync(join(process.cwd(), ".data", "e2e-admin.json"), "utf8"));
    if (typeof j?.user === "string" && typeof j?.password === "string") return j;
  } catch {
    /* no file: fall through */
  }
  return null;
}
const file = fromFile();
export const ADMIN_USER = process.env.E2E_ADMIN_USER ?? file?.user ?? "admin";
export const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? file?.password ?? "admin";

/** The dev server's cookie names (src/lib/admin/session.ts: per NODE_ENV). */
export const SESSION_COOKIE = "encore_admin_dev";
export const DEVICE_COOKIE = "encore_admin_device_dev";

/** Signs in on the login page at `origin` (default: the test's baseURL) and waits for /admin. */
export async function signInAdmin(
  page: Page,
  origin = "",
  user = ADMIN_USER,
  password = ADMIN_PASSWORD,
): Promise<void> {
  await page.goto(`${origin}/admin/login`);
  await page.getByLabel("Username").fill(user);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => u.pathname.startsWith("/admin") && u.pathname !== "/admin/login", {
    timeout: 15_000,
  });
  if (new URL(page.url()).pathname === "/admin/account" && password === "admin")
    throw new Error(
      "The dev server is on the default admin / admin, which opens only the Account page. Set a password with `pnpm admin:password --dev` and put it in .data/e2e-admin.json.",
    );
  await page.waitForURL(/\/admin$/);
}
