// How Encore's servers run: their ports, the production bind address, and whether the
// default admin sign-in is allowed. One place for ecosystem.config.cjs and
// scripts/deploy-local.sh, so PM2 and the deploy's health check always agree.
//
// Each setting comes from the environment, then the env files (.env.production.local,
// then .env.local, the order Next itself reads them in production), then the default:
//
//   ENCORE_PORT        the dev server's port (default 4001)
//   ENCORE_PROD_PORT   the production server's port (default 4003)
//   ENCORE_PROD_HOST   the production server's bind address (default 0.0.0.0: every
//                      interface, so phones and the TV on the home network reach it).
//                      Set 127.0.0.1 when a reverse proxy or a tunnel on this machine is
//                      the only way in, so nothing else can reach the server directly.
//   ENCORE_PM2_FILTER_ENV  comma list of variable-name prefixes that PM2 must not pass to
//                      the apps (nor save to disk with `pm2 save`), e.g. tools that keep
//                      session tokens in the shell's environment (default: none)
//
//   node scripts/encore-settings.cjs ENCORE_PROD_PORT     prints one setting
/* eslint-disable @typescript-eslint/no-require-imports -- plain CommonJS, loaded by PM2 */
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");

const ROOT = path.join(__dirname, "..");
const DEFAULTS = { ENCORE_PORT: "4001", ENCORE_PROD_PORT: "4003", ENCORE_PROD_HOST: "0.0.0.0" };
const PROD_FILES = [".env.production.local", ".env.local"];
const DEV_FILES = [".env.local"];

function fileValues(name, root) {
  try {
    return parseEnv(fs.readFileSync(path.join(root, name), "utf8"));
  } catch {
    return {};
  }
}

/** A setting's value: the environment, then `files` in order, then the default. */
function setting(name, { files = PROD_FILES, env = process.env, root = ROOT } = {}) {
  const fromEnv = env ? (env[name] ?? "").trim() : "";
  if (fromEnv) return fromEnv;
  for (const f of files) {
    const v = (fileValues(f, root)[name] ?? "").trim();
    if (v) return v;
  }
  return DEFAULTS[name] ?? "";
}

function port(name, opts) {
  const v = setting(name, opts);
  const n = Number(v);
  if (!/^\d{1,5}$/.test(v) || n < 1 || n > 65535) throw new Error(`${name} must be a port number`);
  return n;
}

/** ENCORE_PM2_FILTER_ENV as a list of name prefixes (empty: filter nothing). */
function pm2FilterEnv(opts) {
  const v = setting("ENCORE_PM2_FILTER_ENV", { files: PROD_FILES, ...opts });
  const list = v
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const p of list)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(p))
      throw new Error("ENCORE_PM2_FILTER_ENV must be a comma list of variable-name prefixes");
  return list;
}

function host(name, opts) {
  const v = setting(name, opts);
  if (!/^(?:[0-9a-fA-F:.]+|[A-Za-z0-9.-]+)$/.test(v))
    throw new Error(`${name} must be an address like 0.0.0.0 or 127.0.0.1`);
  return v;
}

/**
 * ENCORE_ADMIN_ALLOW_DEFAULT for the production server: read from .env.production.local
 * only, never from the environment or .env.local (the dev server reads that one too), so a
 * shell's value can't switch it on through `pm2 --update-env`.
 */
function prodAllowsDefaultAdmin({ root = ROOT } = {}) {
  const v = fileValues(".env.production.local", root).ENCORE_ADMIN_ALLOW_DEFAULT ?? "";
  return /^(1|true|yes|on)$/i.test(v.trim());
}

module.exports = {
  DEFAULTS,
  DEV_FILES,
  PROD_FILES,
  setting,
  devPort: (opts) => port("ENCORE_PORT", { files: DEV_FILES, ...opts }),
  prodPort: (opts) => port("ENCORE_PROD_PORT", { files: PROD_FILES, ...opts }),
  prodHost: (opts) => host("ENCORE_PROD_HOST", { files: PROD_FILES, ...opts }),
  prodAllowsDefaultAdmin,
  pm2FilterEnv,
};

if (require.main === module) {
  const name = process.argv[2];
  const read = {
    ENCORE_PORT: module.exports.devPort,
    ENCORE_PROD_PORT: module.exports.prodPort,
    ENCORE_PROD_HOST: module.exports.prodHost,
  }[name];
  if (!read) {
    console.error(`usage: node scripts/encore-settings.cjs ${Object.keys(DEFAULTS).join("|")}`);
    process.exit(64);
  }
  console.log(String(read()));
}
