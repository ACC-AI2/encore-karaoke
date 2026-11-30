import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { DEV_PORT, e2eKnownHosts } from "./e2e/home-address";

// The dev server's port: ENCORE_PORT (environment, then .env.local), default 4001.
const PORT = DEV_PORT;
const baseURL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: /admin-account\.spec\.ts/,
    },
    // Changing the admin password signs every other session out, so this runs alone,
    // after everything else (and restores admin/admin at the end).
    {
      name: "admin-account",
      use: { ...devices["Desktop Chrome"] },
      testMatch: /admin-account\.spec\.ts/,
      dependencies: ["chromium"],
    },
  ],
  // Reuses a dev server already serving this port (for example under PM2).
  // Otherwise (CI, a fresh checkout) this starts one.
  webServer: {
    command: `pnpm exec next dev -p ${PORT} -H 127.0.0.1`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // Its own admin sign-in file, as PM2's dev server has (ecosystem.config.cjs): never
    // production's. This server listens on 127.0.0.1 only, so admin / admin may be
    // allowed on it while that file doesn't exist (a fresh checkout).
    // ENCORE_KNOWN_HOSTS: the same names the tests expect (e2e/home-address.ts).
    env: {
      ENCORE_ADMIN_CREDENTIALS_FILE: join(__dirname, ".data", "admin-credentials.dev.json"),
      ENCORE_ADMIN_ALLOW_DEFAULT: "1",
      ENCORE_KNOWN_HOSTS: e2eKnownHosts(),
    },
  },
});
