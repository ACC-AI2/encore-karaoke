/**
 * For admin action tests: a credentials file with a real (non-default) password in a temp
 * folder (never the real one in ~/.config), the env pointing at it, and valid session
 * tokens. Call at the top level of a test file, after its vi.mock()s (it imports
 * ../lib/admin/guard, which needs "server-only" and next/headers mocked).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

export const TEST_ADMIN_USER = "owner";
export const TEST_ADMIN_PASSWORD = "the right password, long";

export async function testAdminSession(secret: string) {
  const dir = mkdtempSync(join(tmpdir(), "encore-admin-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "admin-credentials.json");
  vi.stubEnv("ENCORE_ADMIN_CREDENTIALS_FILE", file);
  vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", secret);
  vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "");
  const { saveCredentials } = await import("../lib/admin/credentials");
  const { sessionKeys } = await import("../lib/admin/guard");
  const { signSession } = await import("../lib/admin/session");
  const saved = await saveCredentials(file, {
    username: TEST_ADMIN_USER,
    password: TEST_ADMIN_PASSWORD,
  });
  const keys = sessionKeys(secret, saved, file);
  return {
    file,
    saved,
    keys,
    /** A fresh, valid session token for this file and password. */
    token: (now?: Date) => signSession(keys, now).token,
  };
}
