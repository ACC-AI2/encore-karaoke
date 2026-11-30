import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAdminConfig } from "./config";

const good = { ENCORE_ADMIN_SESSION_SECRET: "x".repeat(64) };

describe("readAdminConfig", () => {
  it("is enabled with the session secret set; the file defaults by NODE_ENV; no default sign-in", () => {
    expect(readAdminConfig({ ...good, NODE_ENV: "production" })).toEqual({
      enabled: true,
      secret: good.ENCORE_ADMIN_SESSION_SECRET,
      credentialsFile: join(homedir(), ".config", "encore", "admin-credentials.json"),
      allowDefault: false,
    });
    expect(readAdminConfig({ ...good, NODE_ENV: "development" })).toMatchObject({
      credentialsFile: join(process.cwd(), ".data", "admin-credentials.dev.json"),
    });
    expect(readAdminConfig({ ...good, ENCORE_ADMIN_ALLOW_DEFAULT: "1" })).toMatchObject({
      allowDefault: true,
    });
  });

  it("takes an absolute ENCORE_ADMIN_CREDENTIALS_FILE; a relative one switches the admin area off", () => {
    expect(
      readAdminConfig({ ...good, ENCORE_ADMIN_CREDENTIALS_FILE: "/srv/x/creds.json" }),
    ).toMatchObject({ credentialsFile: "/srv/x/creds.json" });
    const c = readAdminConfig({ ...good, ENCORE_ADMIN_CREDENTIALS_FILE: ".data/creds.json" });
    expect(c.enabled).toBe(false);
    if (!c.enabled) expect(c.reason).toMatch(/must be an absolute path/);
  });

  it("no longer reads ENCORE_ADMIN_PASSWORD", () => {
    const c = readAdminConfig({ ...good, ENCORE_ADMIN_PASSWORD: "short" });
    expect(c.enabled).toBe(true);
    expect(JSON.stringify(c)).not.toContain("short");
  });

  it.each([
    [{}, /ENCORE_ADMIN_SESSION_SECRET is not set/],
    [{ ENCORE_ADMIN_SESSION_SECRET: "   " }, /ENCORE_ADMIN_SESSION_SECRET is not set/],
    [{ ENCORE_ADMIN_SESSION_SECRET: "tooshort" }, /at least 32 characters/],
  ])("is disabled, never open, when misconfigured (%#)", (env, reason) => {
    const c = readAdminConfig(env);
    expect(c.enabled).toBe(false);
    if (!c.enabled) expect(c.reason).toMatch(reason);
  });
});
