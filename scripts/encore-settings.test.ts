// @vitest-environment node
// scripts/encore-settings.cjs: what PM2 (ecosystem.config.cjs) and deploy-local.sh read.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

interface Opts {
  env?: Record<string, string | undefined> | null;
  root?: string;
}
const settings = createRequire(import.meta.url)("./encore-settings.cjs") as {
  devPort(o?: Opts): number;
  prodPort(o?: Opts): number;
  prodHost(o?: Opts): string;
  prodAllowsDefaultAdmin(o?: { root?: string }): boolean;
  pm2FilterEnv(o?: Opts): string[];
};

const root = mkdtempSync(join(tmpdir(), "encore-settings-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const none = mkdtempSync(join(root, "empty-"));

describe("encore-settings", () => {
  it("defaults: dev 4001, production 4003 on 0.0.0.0, no default admin", () => {
    const o = { env: {}, root: none };
    expect(settings.devPort(o)).toBe(4001);
    expect(settings.prodPort(o)).toBe(4003);
    expect(settings.prodHost(o)).toBe("0.0.0.0");
    expect(settings.prodAllowsDefaultAdmin({ root: none })).toBe(false);
  });

  it("the environment, then .env.production.local, then .env.local", () => {
    writeFileSync(
      join(root, ".env.local"),
      "ENCORE_PROD_PORT=4100\nENCORE_PORT=4200\nENCORE_PROD_HOST=127.0.0.1\n",
    );
    writeFileSync(join(root, ".env.production.local"), "ENCORE_PROD_PORT=4300\nENCORE_PORT=4400\n");
    expect(settings.prodPort({ env: {}, root })).toBe(4300);
    expect(settings.prodHost({ env: {}, root })).toBe("127.0.0.1");
    expect(settings.prodPort({ env: { ENCORE_PROD_PORT: "4500" }, root })).toBe(4500);
    // The dev server never reads production's file.
    expect(settings.devPort({ env: {}, root })).toBe(4200);
  });

  it("refuses a port or address that isn't one (it goes into a command line)", () => {
    expect(() =>
      settings.prodPort({ env: { ENCORE_PROD_PORT: "4003 -H 0.0.0.0" }, root: none }),
    ).toThrow(/ENCORE_PROD_PORT/);
    expect(() =>
      settings.prodHost({ env: { ENCORE_PROD_HOST: "1.2.3.4; rm" }, root: none }),
    ).toThrow(/ENCORE_PROD_HOST/);
    expect(settings.prodHost({ env: { ENCORE_PROD_HOST: "::" }, root: none })).toBe("::");
  });

  it("allows the default admin only from .env.production.local", () => {
    const r = mkdtempSync(join(root, "admin-"));
    writeFileSync(join(r, ".env.local"), "ENCORE_ADMIN_ALLOW_DEFAULT=1\n");
    expect(settings.prodAllowsDefaultAdmin({ root: r })).toBe(false);
    writeFileSync(join(r, ".env.production.local"), "ENCORE_ADMIN_ALLOW_DEFAULT=yes\n");
    expect(settings.prodAllowsDefaultAdmin({ root: r })).toBe(true);
  });

  it("prints one setting for deploy-local.sh", () => {
    const script = fileURLToPath(new URL("./encore-settings.cjs", import.meta.url));
    const r = spawnSync(process.execPath, [script, "ENCORE_PROD_PORT"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ENCORE_PROD_PORT: "4123" } as unknown as NodeJS.ProcessEnv,
    });
    expect(r.stdout.trim()).toBe("4123");
    expect(spawnSync(process.execPath, [script, "NOPE"]).status).toBe(64);
  });

  it("ENCORE_PM2_FILTER_ENV: name prefixes PM2 keeps out of the apps (default none)", () => {
    expect(settings.pm2FilterEnv({ env: {}, root: none })).toEqual([]);
    expect(
      settings.pm2FilterEnv({ env: { ENCORE_PM2_FILTER_ENV: " FOO_ , BAR " }, root: none }),
    ).toEqual(["FOO_", "BAR"]);
    const files = mkdtempSync(join(root, "filter-"));
    writeFileSync(join(files, ".env.local"), "ENCORE_PM2_FILTER_ENV=LOCAL\n");
    expect(settings.pm2FilterEnv({ env: {}, root: files })).toEqual(["LOCAL"]);
    writeFileSync(join(files, ".env.production.local"), "ENCORE_PM2_FILTER_ENV=PROD,ONLY\n");
    expect(settings.pm2FilterEnv({ env: {}, root: files })).toEqual(["PROD", "ONLY"]);
    expect(settings.pm2FilterEnv({ env: { ENCORE_PM2_FILTER_ENV: "SHELL" }, root: files })).toEqual(
      ["SHELL"],
    );
    expect(() =>
      settings.pm2FilterEnv({ env: { ENCORE_PM2_FILTER_ENV: "OK,not a name" }, root: none }),
    ).toThrow(/ENCORE_PM2_FILTER_ENV/);
  });
});
