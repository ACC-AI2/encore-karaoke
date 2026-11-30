import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkNewCredentials,
  credentialIdentity,
  CredentialsChangedError,
  credentialsFile,
  credentialsMatch,
  DEFAULT_CREDENTIALS,
  defaultAllowed,
  deleteCredentials,
  devCredentialsFile,
  hashPassword,
  passwordCommand,
  loadCredentials,
  saveCredentials,
  type Credentials,
} from "./credentials";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "encore-credentials-"));
  file = join(dir, "encore", "admin-credentials.json");
});
afterEach(async () => {
  await chmod(join(dir, "encore"), 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const custom = async (): Promise<Credentials> => {
  const c = await loadCredentials(file);
  if (c.kind !== "custom") throw new Error(`expected custom credentials, got ${c.kind}`);
  return c;
};

describe("the default sign-in", () => {
  it("is admin / admin while there is no file", async () => {
    const c = await loadCredentials(file);
    expect(c).toEqual(DEFAULT_CREDENTIALS);
    expect(await credentialsMatch(DEFAULT_CREDENTIALS, "admin", "admin")).toBe(true);
    expect(await credentialsMatch(DEFAULT_CREDENTIALS, "  admin ", "admin")).toBe(true); // username is trimmed
  });

  it.each([
    ["admin", "Admin"],
    ["admin", "admin "],
    ["Admin", "admin"],
    ["root", "admin"],
    ["admin", ""],
    ["", ""],
    ["admin", "admin".repeat(300)],
  ])("refuses %j / %j", async (u, p) => {
    expect(await credentialsMatch(DEFAULT_CREDENTIALS, u, p)).toBe(false);
  });
});

describe("saving new credentials", () => {
  it("creates a 0700 folder and a 0600 file holding the username and a salted hash, never the password", async () => {
    await saveCredentials(file, { username: "sam", password: "a good long one" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "encore"))).mode & 0o777).toBe(0o700);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("a good long one");
    const json = JSON.parse(text);
    expect(json).toMatchObject({ version: 1, username: "sam" });
    expect(json.hash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await readdir(join(dir, "encore"))).toEqual(["admin-credentials.json"]); // no temp file left
  });

  it("the same password hashes differently each time (salted)", async () => {
    expect(await hashPassword("same password")).not.toBe(await hashPassword("same password"));
  });

  it("after a change only the new username and password work; admin / admin no longer does", async () => {
    await saveCredentials(file, { username: "sam", password: "a good long one" });
    const c = await custom();
    expect(await credentialsMatch(c, "sam", "a good long one")).toBe(true);
    expect(await credentialsMatch(c, " sam ", "a good long one")).toBe(true);
    expect(await credentialsMatch(c, "sam", "a good long on")).toBe(false);
    expect(await credentialsMatch(c, "SAM", "a good long one")).toBe(false);
    expect(await credentialsMatch(c, "admin", "admin")).toBe(false);
    expect(await credentialsMatch(c, "admin", "a good long one")).toBe(false);

    await saveCredentials(file, { username: "sam", password: "another long one" });
    const c2 = await custom();
    expect(await credentialsMatch(c2, "sam", "a good long one")).toBe(false);
    expect(await credentialsMatch(c2, "sam", "another long one")).toBe(true);
  });

  it("keeps an existing folder's permissions as they are", async () => {
    await mkdir(join(dir, "encore"), { mode: 0o750 });
    await chmod(join(dir, "encore"), 0o750);
    await saveCredentials(file, { username: "sam", password: "a good long one" });
    expect((await stat(join(dir, "encore"))).mode & 0o777).toBe(0o750);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("changes made at the same moment are written one after the other, and the file is whole", async () => {
    await Promise.all([
      saveCredentials(file, { username: "one", password: "first password" }),
      saveCredentials(file, { username: "two", password: "second password" }),
    ]);
    const c = await custom();
    expect(c.username).toBe("two");
    expect(await credentialsMatch(c, "two", "second password")).toBe(true);
    expect(await readdir(join(dir, "encore"))).toEqual(["admin-credentials.json"]);
  });

  it("a write that fails leaves the old file as it was and no temp file", async () => {
    await saveCredentials(file, { username: "sam", password: "a good long one" });
    const before = await readFile(file, "utf8");
    await chmod(join(dir, "encore"), 0o500); // can't create the temp file
    await expect(
      saveCredentials(file, { username: "x", password: "something else" }),
    ).rejects.toThrow();
    await chmod(join(dir, "encore"), 0o700);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readdir(join(dir, "encore"))).toEqual(["admin-credentials.json"]);
    // ...and the queue isn't stuck behind the failure.
    await saveCredentials(file, { username: "y", password: "something else" });
    expect((await custom()).username).toBe("y");
  });
});

describe("a damaged file fails closed, never back to admin / admin", () => {
  const write = async (text: string) => {
    await mkdir(join(dir, "encore"), { recursive: true });
    await writeFile(file, text, { mode: 0o600 });
  };
  const good = async () =>
    ({ version: 1, username: "sam", hash: await hashPassword("a good long one") }) as const;

  it.each([
    ["empty", async () => ""],
    ["not JSON", async () => "{oops"],
    ["no hash", async () => JSON.stringify({ version: 1, username: "sam" })],
    [
      "a plain password",
      async () => JSON.stringify({ version: 1, username: "sam", password: "x" }),
    ],
    ["another version", async () => JSON.stringify({ ...(await good()), version: 2 })],
    ["an empty username", async () => JSON.stringify({ ...(await good()), username: "" })],
    ["a padded username", async () => JSON.stringify({ ...(await good()), username: " sam" })],
    [
      "absurd scrypt cost",
      async () =>
        JSON.stringify({
          ...(await good()),
          hash: (await good()).hash.replace("16384", "1073741824"),
        }),
    ],
    [
      "a cost that isn't a power of two",
      async () =>
        JSON.stringify({ ...(await good()), hash: (await good()).hash.replace("16384", "16000") }),
    ],
    [
      "a cost over 128 MiB (N=2^20, r=8: 1 GiB)",
      async () =>
        JSON.stringify({
          ...(await good()),
          hash: (await good()).hash.replace("$16384$8$", "$1048576$8$"),
        }),
    ],
    [
      "a username that isn't NFC",
      async () => JSON.stringify({ ...(await good()), username: "Jose\u0301" }),
    ],
    ["huge", async () => JSON.stringify({ ...(await good()), pad: "x".repeat(10_000) })],
  ])("%s", async (_label, body) => {
    await write(await body());
    const c = await loadCredentials(file);
    expect(c.kind).toBe("broken");
    if (c.kind === "broken") expect(c.reason).toContain(file);
  });

  it("a symbolic link where the file should be, even to a good file", async () => {
    const real = join(dir, "elsewhere.json");
    await writeFile(real, JSON.stringify(await good()), { mode: 0o600 });
    await mkdir(join(dir, "encore"), { recursive: true });
    await symlink(real, file);
    const c = await loadCredentials(file);
    expect(c).toMatchObject({ kind: "broken", reason: expect.stringMatching(/symbolic link/) });
  });

  it("a folder where the file should be", async () => {
    await mkdir(file, { recursive: true });
    expect((await loadCredentials(file)).kind).toBe("broken");
  });

  it.skipIf(process.getuid?.() === 0)("a file that can't be read", async () => {
    await write(JSON.stringify(await good()));
    await chmod(file, 0o000);
    const c = await loadCredentials(file);
    expect(c).toMatchObject({ kind: "broken", reason: expect.stringMatching(/can't be read/) });
  });

  it("a good file loads", async () => {
    await write(JSON.stringify(await good()));
    expect(await custom()).toMatchObject({ kind: "custom", username: "sam", changedAt: null });
  });
});

describe("the rules for new credentials", () => {
  const ok = { username: "sam", password: "eight ch", repeat: "eight ch" };

  it("accepts a 1 to 32 character username (trimmed) and an 8+ character password", () => {
    expect(checkNewCredentials(ok)).toEqual({
      ok: true,
      value: { username: "sam", password: "eight ch" },
    });
    expect(checkNewCredentials({ ...ok, username: "  sam  " })).toMatchObject({
      value: { username: "sam" },
    });
    expect(checkNewCredentials({ ...ok, username: "x".repeat(32) }).ok).toBe(true);
  });

  it.each([
    [{ ...ok, username: "" }, "username", /Type a username/],
    [{ ...ok, username: "   " }, "username", /Type a username/],
    [{ ...ok, username: "x".repeat(33) }, "username", /At most 32/],
    [{ ...ok, username: "a\u0000b" }, "username", /control/],
    [{ ...ok, password: "short", repeat: "short" }, "password", /At least 8/],
    [{ ...ok, password: "admin", repeat: "admin" }, "password", /At least 8|can't be "admin"/],
    [{ ...ok, password: "x".repeat(201), repeat: "x".repeat(201) }, "password", /At most 200/],
    [{ ...ok, repeat: "eight cH" }, "repeat", /different/],
    [{ username: 1, password: null, repeat: undefined }, "username", /./],
  ])("refuses %j with a message on %s", (input, field, msg) => {
    const r = checkNewCredentials(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.fields[field as keyof typeof r.fields]).toMatch(msg);
  });
});

describe("where the file is, and whether the default is allowed", () => {
  it("defaults by NODE_ENV: production's file only in production", () => {
    const base = join(homedir(), ".config", "encore");
    expect(credentialsFile({ NODE_ENV: "production" })).toEqual({
      ok: true,
      file: join(base, "admin-credentials.json"),
    });
    // Anywhere else: the repo's .data file, the one `pnpm admin:password --dev` writes.
    for (const NODE_ENV of ["development", "test", undefined])
      expect(credentialsFile({ NODE_ENV })).toEqual({
        ok: true,
        file: join(process.cwd(), ".data", "admin-credentials.dev.json"),
      });
    expect(devCredentialsFile("/srv/encore")).toBe("/srv/encore/.data/admin-credentials.dev.json");
  });

  it("names the admin:password command that works for each file", () => {
    expect(passwordCommand(join(homedir(), ".config", "encore", "admin-credentials.json"))).toBe(
      "pnpm admin:password --prod",
    );
    expect(passwordCommand(devCredentialsFile(), "--reset")).toBe(
      "pnpm admin:password --dev --reset",
    );
    expect(passwordCommand("/srv/encore/admin.json")).toBe(
      "pnpm admin:password --file /srv/encore/admin.json",
    );
    expect(passwordCommand("/srv/my files/admin.json")).toBe(
      'pnpm admin:password --file "/srv/my files/admin.json"',
    );
  });

  it("takes an absolute ENCORE_ADMIN_CREDENTIALS_FILE and refuses a relative one", () => {
    expect(credentialsFile({ ENCORE_ADMIN_CREDENTIALS_FILE: "/srv/x.json" })).toEqual({
      ok: true,
      file: "/srv/x.json",
    });
    expect(credentialsFile({ ENCORE_ADMIN_CREDENTIALS_FILE: ".data/x.json" })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/absolute path/),
    });
  });

  it("the default sign-in is off unless ENCORE_ADMIN_ALLOW_DEFAULT is on", () => {
    expect(defaultAllowed({})).toBe(false);
    expect(defaultAllowed({ ENCORE_ADMIN_ALLOW_DEFAULT: "0" })).toBe(false);
    for (const v of ["1", "true", "yes", "on"])
      expect(defaultAllowed({ ENCORE_ADMIN_ALLOW_DEFAULT: v })).toBe(true);
  });
});

describe("NFC: the same text typed either way", () => {
  it("matches on sign-in, for the username and the password", async () => {
    await saveCredentials(file, { username: "Jose\u0301", password: "cafe\u0301 au lait" });
    const c = await custom();
    expect(c.username).toBe("Jos\u00e9");
    expect(await credentialsMatch(c, "Jos\u00e9", "caf\u00e9 au lait")).toBe(true);
    expect(await credentialsMatch(c, "Jose\u0301", "cafe\u0301 au lait")).toBe(true);
    expect(await credentialsMatch(c, "Jose", "cafe au lait")).toBe(false);
  });

  it("the rules compare the normalised password and repeat", () => {
    const r = checkNewCredentials({
      username: "Jose\u0301",
      password: "cafe\u0301 au lait",
      repeat: "caf\u00e9 au lait",
    });
    expect(r).toEqual({
      ok: true,
      value: { username: "Jos\u00e9", password: "caf\u00e9 au lait" },
    });
  });
});

describe("compare-and-swap and reset", () => {
  it("saves when the file is still what the caller checked, refuses when it changed", async () => {
    const before = credentialIdentity(await loadCredentials(file)); // "default"
    await saveCredentials(
      file,
      { username: "sam", password: "first password" },
      { expect: before },
    );
    await expect(
      saveCredentials(file, { username: "x", password: "second password" }, { expect: before }),
    ).rejects.toBeInstanceOf(CredentialsChangedError);
    expect((await custom()).username).toBe("sam");
  });

  it("of two changes made at once against the same check, exactly one wins", async () => {
    const before = credentialIdentity(await loadCredentials(file));
    const results = await Promise.allSettled([
      saveCredentials(file, { username: "one", password: "first password" }, { expect: before }),
      saveCredentials(file, { username: "two", password: "second password" }, { expect: before }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("deleteCredentials removes the file (and says whether there was one)", async () => {
    await saveCredentials(file, { username: "sam", password: "first password" });
    expect(await deleteCredentials(file)).toBe(true);
    expect(await loadCredentials(file)).toEqual(DEFAULT_CREDENTIALS);
    expect(await deleteCredentials(file)).toBe(false);
  });
});
