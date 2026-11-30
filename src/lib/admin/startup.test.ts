import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { saveCredentials } from "./credentials";
import { adminStartupLine } from "./startup";

describe("the admin line logged at server start", () => {
  it("names the file and the state, never the contents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "encore-startup-"));
    try {
      const file = join(dir, "admin-credentials.json");
      const env = {
        ENCORE_ADMIN_SESSION_SECRET: "s".repeat(64),
        ENCORE_ADMIN_CREDENTIALS_FILE: file,
      };
      expect(await adminStartupLine(env)).toMatch(
        /ENCORE_ADMIN_ALLOW_DEFAULT is off: the admin area is off/,
      );
      expect(await adminStartupLine({ ...env, ENCORE_ADMIN_ALLOW_DEFAULT: "1" })).toMatch(
        /default admin \/ admin is ACTIVE/,
      );
      const saved = await saveCredentials(file, { username: "sam", password: "a good one!" });
      const line = await adminStartupLine(env);
      expect(line).toBe(`[admin] sign-in file ${file}: a password is set`);
      expect(line).not.toContain(saved.hash);
      expect(line).not.toContain("sam");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
