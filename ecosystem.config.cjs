// PM2 config for Encore: the production server (encore-prod), the background worker
// (encore-worker), the dev server (encore) and the optional lighting bridge
// (encore-bridge). For a home install you want encore-prod and encore-worker:
//   pnpm deploy:local                                            builds and starts encore-prod
//   pm2 start ecosystem.config.cjs --only encore-worker && pm2 save
//   pm2 startup                                                  once: start PM2 at boot
// Start one app with
//   pm2 start ecosystem.config.cjs --only <name> && pm2 save
//
// Ports and the bind address come from scripts/encore-settings.cjs: the environment, then
// .env.production.local / .env.local, then the defaults (ENCORE_PROD_PORT 4003,
// ENCORE_PROD_HOST 0.0.0.0, ENCORE_PORT 4001 for the dev server).
/* eslint-disable @typescript-eslint/no-require-imports -- PM2 loads this as CommonJS */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const settings = require("./scripts/encore-settings.cjs");

// The live production build slot: .next-prod is a symlink to .next-prod-a or
// .next-prod-b, switched by scripts/deploy-local.sh after a successful build.
function prodDistDir() {
  try {
    return fs.readlinkSync(path.join(__dirname, ".next-prod"));
  } catch {
    return ".next-prod-a";
  }
}

// Admin sign-in files (src/lib/admin/credentials.ts), pinned here as absolute paths so a
// value in the calling shell can never leak in through `--update-env`:
// - dev: its own gitignored file. The dev server is reachable on the network, so the
//   default admin / admin is never allowed there.
// - production: ~/.config/encore/admin-credentials.json, set with `pnpm encore:setup` or
//   `pnpm admin:password --prod`. Until that file exists, the default admin / admin is
//   refused unless .env.production.local says ENCORE_ADMIN_ALLOW_DEFAULT=1 (then it works
//   from the home network's addresses only, to choose a password on the Account page).
const DEV_ADMIN_CREDENTIALS = path.join(__dirname, ".data", "admin-credentials.dev.json");
const PROD_ADMIN_CREDENTIALS = path.join(
  os.homedir(),
  ".config",
  "encore",
  "admin-credentials.json",
);

// Variables of the launching shell whose names start with these stay out of the apps
// (and out of the process list `pm2 save` writes to disk): ENCORE_PM2_FILTER_ENV, a
// comma list of name prefixes (scripts/encore-settings.cjs; default none). Useful when
// a tool you start PM2 from keeps session tokens in the environment.
const FILTER_ENV = settings.pm2FilterEnv();

module.exports = {
  apps: [
    {
      // Dev server (`next dev`), bound to 0.0.0.0 so phones and the TV on the home
      // network can reach it.
      name: "encore",
      cwd: __dirname,
      script: "node_modules/next/dist/bin/next",
      args: `dev -p ${settings.devPort()} -H 0.0.0.0`,
      interpreter: "node",
      filter_env: FILTER_ENV,
      env: {
        NODE_OPTIONS: "--max-old-space-size=4096",
        NEXT_TELEMETRY_DISABLED: "1",
        ENCORE_ADMIN_CREDENTIALS_FILE: DEV_ADMIN_CREDENTIALS,
        ENCORE_ADMIN_ALLOW_DEFAULT: "0",
      },
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
    },
    {
      // Production server: `next start` from its own build slot, so `pnpm build` or the
      // dev server never touch the files it serves. Built and (re)started by
      //   pnpm deploy:local
      // Listens on ENCORE_PROD_HOST:ENCORE_PROD_PORT (scripts/encore-settings.cjs).
      name: "encore-prod",
      cwd: __dirname,
      script: "node_modules/next/dist/bin/next",
      args: `start -p ${settings.prodPort()} -H ${settings.prodHost()}`,
      interpreter: "node",
      filter_env: FILTER_ENV,
      env: {
        NODE_ENV: "production",
        ENCORE_DIST_DIR: prodDistDir(), // the slot it was built into (next.config.ts)
        ENCORE_ADMIN_CREDENTIALS_FILE: PROD_ADMIN_CREDENTIALS,
        ENCORE_ADMIN_ALLOW_DEFAULT: settings.prodAllowsDefaultAdmin() ? "1" : "0",
        NODE_OPTIONS: "--max-old-space-size=1024",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      // A backstop: restart well before the server could use too much of the machine's
      // memory. A restart takes a few seconds; the TV and phones reconnect by themselves.
      max_memory_restart: "1536M",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 2000,
      kill_timeout: 10000,
    },
    {
      // Background worker (worker/main.ts): checks and syncs the song catalogue (with a
      // YouTube key), scans your own karaoke files, ends idle rooms. Start it with
      //   pm2 start ecosystem.config.cjs --only encore-worker && pm2 save
      // Without Supabase keys it logs why and idles instead of exiting, so PM2 never
      // restarts it in a loop.
      name: "encore-worker",
      cwd: __dirname,
      script: "worker/main.ts",
      interpreter: "node",
      node_args: [
        "--conditions=react-server",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import",
        "./worker/register.mjs",
      ],
      filter_env: FILTER_ENV,
      env: {
        NODE_OPTIONS: "--max-old-space-size=512",
      },
      autorestart: true,
      max_restarts: 10,
      restart_delay: 10000,
      // SIGTERM lets the current page finish (its token is saved) before exit.
      kill_timeout: 30000,
    },
    {
      // Lighting bridge (bridge/main.ts), optional: follows the party in Supabase (read
      // only) and drives the lights through Home Assistant. Start it once ENCORE_HA_TOKEN
      // is in .env.local and bridge/lights.json exists:
      //   pm2 start ecosystem.config.cjs --only encore-bridge && pm2 save
      // Without a token or roles file it logs why and sleeps, so PM2 never restarts it in
      // a loop. If it is down, the party runs as normal without lighting.
      name: "encore-bridge",
      cwd: __dirname,
      script: "bridge/main.ts",
      interpreter: "node",
      node_args: [
        "--conditions=react-server",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import",
        "./worker/register.mjs",
      ],
      filter_env: FILTER_ENV,
      env: {
        NODE_OPTIONS: "--max-old-space-size=128",
      },
      max_memory_restart: "200M",
      autorestart: true,
      max_restarts: 10,
      restart_delay: 10000,
      // SIGTERM puts the lights back first (up to 8 s plus one Home Assistant timeout).
      kill_timeout: 20000,
    },
  ],
};
