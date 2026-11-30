/**
 * Sign-in with the default admin / admin (opt-in, home only, Account page only), changing
 * the username and password on the Account page, and what that does to sessions; a
 * damaged credentials file. Each test has its own credentials file in a temp folder, never
 * the real one. Production-like by default: NODE_ENV=production, ENCORE_ADMIN_ALLOW_DEFAULT=1.
 */
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Each sign-in and change spends a real scrypt; some tests make dozens.
vi.setConfig({ testTimeout: 30_000 });

const jar = new Map<string, string>();
let requestHeaders: Record<string, string> = {};
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => {
      if (value) jar.set(name, value);
      else jar.delete(name);
    },
  }),
  headers: async () => new Headers(requestHeaders),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
}));
vi.mock("../supabase/admin", () => ({
  getAdminClient: () => {
    throw new Error("database reached");
  },
}));

const SECRET = "s".repeat(64);
vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", SECRET);

const { SESSION_COOKIE, signSession, verifySession, DEFAULT_SESSION_TTL_SECONDS } =
  await import("./session");
const { DEFAULT_CREDENTIALS, loadCredentials, saveCredentials } = await import("./credentials");
const { WRONG_SIGN_IN } = await import("./sign-in");
const { adminAuth, adminState, requireAdminPage, sessionKeys } = await import("./guard");
const { login } = await import("./actions/auth");
const { changeAdminCredentials } = await import("./actions/account");

const root = await mkdtemp(join(tmpdir(), "encore-account-"));
afterAll(() => rm(root, { recursive: true, force: true }));
let file: string;
let n = 0;

const HOME = { host: "192.168.1.50.nip.io:4003", "x-forwarded-for": "192.168.1.20" };
const PUBLIC = { host: "encore.example.com" };
const AT_HOME =
  /^The default password only works on the home address: http:\/\/192\.168\.1\.50\.nip\.io:4003\/admin\./;

function form(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
const signInForm = (username: string, password: string) => form({ username, password });
type ChangeFields = Partial<Record<"current" | "username" | "password" | "repeat", string>>;
const change = (fields: ChangeFields) =>
  changeAdminCredentials(
    { ok: null },
    form({
      current: "admin",
      username: "sam",
      password: "new password 1",
      repeat: "new password 1",
      ...fields,
    }),
  );
const keysNow = async () => {
  const auth = await adminAuth();
  if (!auth.enabled) throw new Error(auth.reason);
  return auth.keys;
};

beforeEach(() => {
  file = join(root, `case-${++n}`, "admin-credentials.json");
  vi.stubEnv("ENCORE_ADMIN_CREDENTIALS_FILE", file);
  vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "1");
  vi.stubEnv("ENCORE_MEDIA_HOSTS", "");
  vi.stubEnv("ENCORE_KNOWN_HOSTS", "192.168.1.50.nip.io"); // an example install's home name
  vi.stubEnv("ENCORE_ADMIN_PUBLIC", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
  requestHeaders = { ...HOME };
  jar.clear();
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});

async function signInWithDefault() {
  await expect(login({ error: null }, signInForm("admin", "admin"))).rejects.toThrow(
    "NEXT_REDIRECT /admin/account",
  );
  expect(await adminState()).toBe("default");
  return jar.get(SESSION_COOKIE)!;
}

describe("signing in with the default admin / admin", () => {
  it("works at home, and lands on the Account page with a session of an hour at most", async () => {
    const token = await signInWithDefault();
    const keys = await keysNow();
    expect(verifySession(keys, token, new Date(), DEFAULT_SESSION_TTL_SECONDS).ok).toBe(true);
    const later = new Date(Date.now() + DEFAULT_SESSION_TTL_SECONDS * 1000 + 1000);
    expect(verifySession(keys, token, later).ok).toBe(false);
  });

  it("from a home-network name that isn't listed, says which address to use", async () => {
    for (const headers of [{ host: "karaoke.local:4003" }, { host: "localhost:4003" }]) {
      requestHeaders = headers;
      const r = await login({ error: null }, signInForm("admin", "admin"));
      expect(r.error).toMatch(AT_HOME);
      expect(jar.has(SESSION_COOKIE)).toBe(false);
    }
  });

  it("only listed hosts WITH a port count: a bare name in ENCORE_MEDIA_HOSTS doesn't", async () => {
    vi.stubEnv("ENCORE_MEDIA_HOSTS", "karaoke.lan, karaoke.lan:4003");
    requestHeaders = { host: "karaoke.lan" };
    expect((await login({ error: null }, signInForm("admin", "admin"))).error).toBe(
      "The default password only works on the home address: http://karaoke.lan:4003/admin. Sign in there, then choose your own password under Account.",
    );
    requestHeaders = { host: "karaoke.lan:4003" };
    await expect(login({ error: null }, signInForm("admin", "admin"))).rejects.toThrow(
      "NEXT_REDIRECT /admin/account",
    );
  });

  it.each([
    ["through the tunnel (admin made public)", { ...HOME, "cf-connecting-ip": "203.0.113.7" }],
    ["for the public hostname", { host: "encore.example.com" }],
  ])("from the internet (%s) reads like a wrong password", async (_label, headers) => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://encore.example.com");
    requestHeaders = headers;
    expect(await login({ error: null }, signInForm("admin", "admin"))).toEqual({
      error: WRONG_SIGN_IN,
    });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it("outside production, localhost counts as home only with the opt-in", async () => {
    vi.stubEnv("NODE_ENV", "development");
    requestHeaders = { host: "127.0.0.1:4001" };
    await expect(login({ error: null }, signInForm("admin", "admin"))).rejects.toThrow(
      "NEXT_REDIRECT /admin/account",
    );
    jar.clear();
    vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "0");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await login({ error: null }, signInForm("admin", "admin"))).toEqual({
        error: "Not available.",
      });
    } finally {
      log.mockRestore();
    }
  });
});

describe("a default-password session", () => {
  it("opens the Account page only", async () => {
    await signInWithDefault();
    await expect(requireAdminPage()).rejects.toThrow("NEXT_REDIRECT /admin/account");
    expect(await requireAdminPage({ allowDefault: true })).toBe("default");
  });

  it("doesn't come back to life when the file is deleted later", async () => {
    const old = await signInWithDefault();
    expect(await change({})).toMatchObject({ ok: true });
    await rm(file);
    jar.set(SESSION_COOKIE, old);
    expect(await adminState()).toBe("signed_out");
  });

  it("ends when the server restarts (a new epoch)", async () => {
    await signInWithDefault();
    delete (globalThis as { __encoreAdminEpoch?: unknown }).__encoreAdminEpoch;
    expect(await adminState()).toBe("signed_out");
  });
});

describe("changing the username and password", () => {
  it("saves them (0600), keeps this browser signed in and signs every other session out", async () => {
    await signInWithDefault();
    const otherDevice = signSession(await keysNow(), new Date(), 3600).token;
    const before = jar.get(SESSION_COOKIE);

    expect(await change({})).toEqual({ ok: true, message: expect.any(String), username: "sam" });

    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await loadCredentials(file)).toMatchObject({ kind: "custom", username: "sam" });
    expect(jar.get(SESSION_COOKIE)).not.toBe(before);
    expect(await adminState()).toBe("ok"); // the whole admin area now
    expect(verifySession(await keysNow(), before).ok).toBe(false);
    jar.set(SESSION_COOKIE, otherDevice);
    expect(await adminState()).toBe("signed_out");
  });

  it("afterwards admin / admin is wrong, and the new password works from any host the admin allows", async () => {
    await signInWithDefault();
    await change({});
    jar.clear();
    expect(await login({ error: null }, signInForm("admin", "admin"))).toEqual({
      error: WRONG_SIGN_IN,
    });
    requestHeaders = PUBLIC; // a direct request on another name: not "home", but allowed now
    await expect(login({ error: null }, signInForm("sam", "new password 1"))).rejects.toThrow(
      "NEXT_REDIRECT /admin",
    );
    expect(await adminState()).toBe("ok");
  });

  it("asks for the current password, and a wrong one changes nothing", async () => {
    await signInWithDefault();
    expect(await change({ current: "not it" })).toMatchObject({
      ok: false,
      code: "invalid",
      fields: { current: "That isn't the current password." },
      username: "sam",
    });
    expect(await loadCredentials(file)).toEqual(DEFAULT_CREDENTIALS);
    expect(await change({ current: "" })).toMatchObject({
      fields: { current: "Type the current password." },
    });
  });

  it("wrong current passwords count against the sign-in limiter, even all at once", async () => {
    await signInWithDefault();
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => change({ current: `guess ${i}` })),
    );
    const checked = results.filter(
      (r) => r.ok === false && r.fields?.current === "That isn't the current password.",
    ).length;
    expect(checked).toBe(10);
    expect(await change({})).toMatchObject({ ok: false, error: expect.stringMatching(/Too many/) });
    expect(await loadCredentials(file)).toEqual(DEFAULT_CREDENTIALS);
  });

  it("two changes at once: one is saved, the other is refused (compare-and-swap)", async () => {
    await signInWithDefault();
    const [a, b] = await Promise.all([
      change({ username: "first", password: "first password", repeat: "first password" }),
      change({ username: "second", password: "second password", repeat: "second password" }),
    ]);
    const results = [a, b];
    expect(results.filter((r) => r.ok === true)).toHaveLength(1);
    const lost = results.find((r) => r.ok === false);
    expect(lost).toMatchObject({ ok: false, code: "failed" });
    if (lost?.ok === false) expect(lost.error).toMatch(/changed somewhere else/);
    const saved = await loadCredentials(file);
    expect(saved).toMatchObject({ username: a.ok ? "first" : "second" });
  });

  it.each([
    [{ username: "   " }, "username", /Type a username/],
    [{ username: "x".repeat(33) }, "username", /At most 32/],
    [{ password: "short", repeat: "short" }, "password", /At least 8/],
    [{ password: "admin", repeat: "admin" }, "password", /./],
    [{ repeat: "new password 2" }, "repeat", /different/],
  ])("refuses %j with an inline message, and changes nothing", async (fields, field, msg) => {
    await signInWithDefault();
    const r = await change(fields);
    expect(r.ok).toBe(false);
    if (r.ok === false) expect(r.fields?.[field as "username"]).toMatch(msg);
    expect(await loadCredentials(file)).toEqual(DEFAULT_CREDENTIALS);
  });

  it("usernames and passwords are NFC-normalised: é typed either way matches", async () => {
    await signInWithDefault();
    const decomposed = "José";
    const pw = "café au lait";
    expect(await change({ username: decomposed, password: pw, repeat: pw })).toMatchObject({
      ok: true,
      username: "José",
    });
    jar.clear();
    await expect(login({ error: null }, signInForm("José", "café au lait"))).rejects.toThrow(
      "NEXT_REDIRECT /admin",
    );
  });

  it("a second change needs the new current password", async () => {
    await signInWithDefault();
    await change({});
    expect(
      await change({ current: "admin", password: "third one!", repeat: "third one!" }),
    ).toMatchObject({ ok: false, fields: { current: expect.any(String) } });
    expect(
      await change({ current: "new password 1", password: "third one!", repeat: "third one!" }),
    ).toMatchObject({ ok: true });
  });

  it("refuses without a session, and touches nothing", async () => {
    expect(await change({})).toMatchObject({ ok: false, code: "signed_out" });
    await expect(stat(file)).rejects.toThrow();
  });

  it("a file that can't be written: a clear failure, nothing changed, still signed in", async () => {
    await signInWithDefault();
    await mkdir(join(file, ".."), { recursive: true });
    await chmod(join(file, ".."), 0o500);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await change({});
      expect(r).toMatchObject({ ok: false, code: "failed" });
      if (r.ok === false) expect(r.error).toMatch(/nothing was changed.*ref [0-9a-f]{8}/);
      expect(log.mock.calls.flat().join(" ")).toContain(file);
      expect(await adminState()).toBe("default");
    } finally {
      log.mockRestore();
      await chmod(join(file, ".."), 0o700);
    }
  });
});

describe("a damaged credentials file", () => {
  it("switches the admin area off, says why in the log, and never falls back to admin / admin", async () => {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{ not json");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await login({ error: null }, signInForm("admin", "admin"))).toEqual({
        error: "Not available.",
      });
      expect(jar.has(SESSION_COOKIE)).toBe(false);
      const logged = log.mock.calls.flat().join(" ");
      expect(logged).toContain(file);
      // A command that works as typed: this file is neither --prod's nor --dev's.
      expect(logged).toContain(`pnpm admin:password --file ${file} --reset`);
      jar.set(SESSION_COOKIE, signSession(sessionKeys(SECRET, DEFAULT_CREDENTIALS, file)).token);
      expect(await adminState()).toBe("disabled");
    } finally {
      log.mockRestore();
    }
  });

  it("deleting it goes back to admin / admin where that is allowed (the documented reset)", async () => {
    await saveCredentials(file, { username: "sam", password: "forgotten one" });
    await rm(file);
    await signInWithDefault();
  });
});
