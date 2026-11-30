/**
 * Every exported admin server action refuses a caller without a valid session, and
 * touches neither the database nor YouTube nor the router cache before refusing.
 *
 * The list of actions is every export of every file in this directory, found with
 * import.meta.glob, so a new action file or a new export is covered automatically.
 * Only the two sign-in actions are exempt from the session check, by name, below;
 * no action at all (those two included) is reachable through the public tunnel while
 * ENCORE_ADMIN_PUBLIC is off.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TEST_ADMIN_PASSWORD as PASSWORD,
  TEST_ADMIN_USER as USER,
  testAdminSession,
} from "../../../test/admin-session";

vi.mock("server-only", () => ({}));
// Every wrong sign-in spends a real scrypt (tens of ms); the flood tests make dozens.
vi.setConfig({ testTimeout: 30_000 });

const jar = new Map<string, string>();
const cookieOptions = new Map<string, Record<string, unknown>>();
let requestHeaders: Record<string, string> = {};
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, opts: Record<string, unknown>) => {
      if (value) jar.set(name, value);
      else jar.delete(name);
      cookieOptions.set(name, opts);
    },
  }),
  headers: async () => new Headers(requestHeaders),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
const redirect = vi.fn((to: string) => {
  throw new Error(`NEXT_REDIRECT ${to}`);
});
const NOT_FOUND = "NEXT_HTTP_ERROR_FALLBACK;404";
vi.mock("next/navigation", () => ({
  redirect: (to: string) => redirect(to),
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
}));
const refresh = vi.fn();
vi.mock("next/cache", () => ({ refresh: () => refresh() }));

// The only way to the database: if an action reaches it, this records it.
const getAdminClient = vi.fn((): unknown => {
  throw new Error("database reached");
});
vi.mock("../../supabase/admin", () => ({ getAdminClient: () => getAdminClient() }));

const fetchSpy = vi.fn(async () => {
  throw new Error("network reached");
});
vi.stubGlobal("fetch", fetchSpy);

const SECRET = "s".repeat(64);
// A real password in a temp credentials file (never the real one in ~/.config).
const admin = await testAdminSession(SECRET);
const KEYS = admin.keys;

const { DEVICE_COOKIE, SESSION_COOKIE, signSession } = await import("../session");
const { DEFAULT_CREDENTIALS } = await import("../credentials");
const { sessionKeys } = await import("../guard");
const { WRONG_SIGN_IN } = await import("../sign-in");

const modules = import.meta.glob<Record<string, unknown>>("./*.ts", { eager: true });
/** Sign-in itself, and sign-out (which only clears the cookie), run without a session. */
const EXEMPT = new Set(["./auth.ts:login", "./auth.ts:logout"]);
/** Actions that never need the database (the Account page writes the credentials file). */
const NO_DATABASE = new Set(["./account.ts:changeAdminCredentials"]);

const actions = Object.entries(modules)
  .filter(([file]) => !file.endsWith(".test.ts"))
  .flatMap(([file, mod]) =>
    Object.entries(mod)
      .filter(([, v]) => typeof v === "function")
      .map(([name, fn]) => ({
        id: `${file}:${name}`,
        fn: fn as (input: unknown) => Promise<unknown>,
      })),
  )
  .filter((a) => !EXEMPT.has(a.id));

// Plausible input for every action, so a refusal can't be put down to validation.
const INPUT = {
  videoId: "abcdefghijk",
  videoIds: ["abcdefghijk"],
  hidden: true,
  language: "en",
  artist: "A",
  song: "S",
  versionTags: [],
  note: "",
  keep: "abcdefghijk",
  hide: ["bcdefghijkl"],
  text: "https://youtu.be/abcdefghijk",
  token: "a".repeat(22),
  items: [{ videoId: "abcdefghijk", artist: null, song: "S" }],
  input: "@somechannel",
  channelId: "UCabcdefghijklmnopqrstuv",
  starred: true,
  sync: true,
  roomId: "00000000-0000-4000-8000-000000000001",
};

const LAN = { "x-forwarded-for": "192.168.1.20" };
const TUNNEL = { "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" };
const validCookie = () => signSession(KEYS).token;

beforeEach(() => {
  requestHeaders = { ...LAN };
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
  vi.stubEnv("ENCORE_ADMIN_PUBLIC", "");
  vi.stubEnv("ENCORE_KNOWN_HOSTS", "192.168.1.50.nip.io"); // an example install's home name
  cookieOptions.clear();
  jar.clear();
  getAdminClient.mockClear();
  fetchSpy.mockClear();
  refresh.mockClear();
});

describe("admin server actions refuse without a session", () => {
  it("finds the actions (and the exemptions still exist)", () => {
    expect(actions.length).toBeGreaterThanOrEqual(14);
    const all = Object.entries(modules).flatMap(([f, m]) => Object.keys(m).map((k) => `${f}:${k}`));
    for (const e of EXEMPT) expect(all).toContain(e);
  });

  const cookies: [string, () => string | null][] = [
    ["no cookie", () => null],
    ["garbage", () => "not-a-token"],
    ["expired", () => signSession(KEYS, new Date(Date.now() - 2 * 86400_000)).token],
    ["signed with another secret", () => signSession({ ...KEYS, secret: "x".repeat(64) }).token],
    [
      "signed under an old password",
      () =>
        signSession(
          sessionKeys(
            SECRET,
            { ...admin.saved, hash: admin.saved.hash.slice(0, -2) + "AA" },
            admin.file,
          ),
        ).token,
    ],
    [
      "signed under the default admin / admin, since changed",
      () => signSession(sessionKeys(SECRET, DEFAULT_CREDENTIALS, admin.file)).token,
    ],
    [
      "from another server (production's scope, same secret and file)",
      () =>
        signSession(
          sessionKeys(SECRET, admin.saved, admin.file, { NODE_ENV: "production", PORT: "4003" }),
        ).token,
    ],
  ];

  describe.each(cookies)("%s", (_label, cookie) => {
    it.each(actions.map((a) => [a.id, a.fn] as const))("%s", async (_id, fn) => {
      const c = cookie();
      if (c) jar.set(SESSION_COOKIE, c);
      for (const input of [INPUT, undefined, {}]) {
        const r = await fn(input);
        expect(r).toEqual({ ok: false, code: "signed_out", error: expect.any(String) });
      }
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });
  });

  it("with the admin area disabled every action says so", async () => {
    vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", "");
    try {
      for (const a of actions) {
        jar.set(SESSION_COOKIE, signSession(KEYS).token);
        expect(await a.fn(INPUT)).toMatchObject({ ok: false, code: "disabled" });
      }
      expect(getAdminClient).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", SECRET);
    }
  });

  it("control: with a valid session the same calls do get past the guard", async () => {
    for (const a of actions) {
      getAdminClient.mockClear();
      jar.set(SESSION_COOKIE, signSession(KEYS).token);
      const r = await a.fn(INPUT).catch(() => null);
      if (NO_DATABASE.has(a.id)) expect(r, a.id).toMatchObject({ ok: false, code: "invalid" });
      else expect(getAdminClient, a.id).toHaveBeenCalled();
    }
  });
});

describe("through the public tunnel", () => {
  const all = Object.entries(modules)
    .filter(([file]) => !file.endsWith(".test.ts"))
    .flatMap(([file, mod]) =>
      Object.entries(mod)
        .filter(([, v]) => typeof v === "function")
        .map(
          ([name, fn]) => [`${file}:${name}`, fn as (...a: unknown[]) => Promise<unknown>] as const,
        ),
    );

  it.each(all)(
    "%s is a 404 while ENCORE_ADMIN_PUBLIC is off, even with a valid session",
    async (_id, fn) => {
      requestHeaders = { ...TUNNEL };
      jar.set(SESSION_COOKIE, validCookie());
      const f = form(PASSWORD);
      await expect(fn(INPUT, f)).rejects.toThrow(NOT_FOUND);
      await expect(fn({ error: null }, f)).rejects.toThrow(NOT_FOUND);
      expect(getAdminClient).not.toHaveBeenCalled();
      expect(cookieOptions.size).toBe(0); // login set nothing, logout cleared nothing
    },
  );

  it("with ENCORE_ADMIN_PUBLIC on, the tunnel can sign in, and gets a Secure cookie", async () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    requestHeaders = { ...TUNNEL };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
    expect(cookieOptions.get(SESSION_COOKIE)).toMatchObject({
      httpOnly: true,
      sameSite: "strict",
      secure: true,
      path: "/admin",
    });
  });

  it("a flood of wrong passwords through the tunnel can't lock the owner out at home", async () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    for (let i = 0; i < 40; i++) {
      requestHeaders = { "cf-connecting-ip": `203.0.113.${i}` };
      await login({ error: null }, form("wrong"));
    }
    requestHeaders = { "cf-connecting-ip": "198.51.100.99" };
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
    requestHeaders = { ...LAN };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
  });

  it("rotating X-Forwarded-For on direct requests doesn't reset the count", async () => {
    for (let i = 0; i < 10; i++) {
      requestHeaders = { "x-forwarded-for": `10.0.${i}.1` };
      expect((await login({ error: null }, form("wrong"))).error).toBe(WRONG_SIGN_IN);
    }
    requestHeaders = { "x-forwarded-for": "10.0.0.99" };
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
    requestHeaders = {};
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
  });

  it("direct failures don't consume the tunnel's counters", async () => {
    for (let i = 0; i < 10; i++) await login({ error: null }, form("wrong"));
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    requestHeaders = { "cf-connecting-ip": "198.51.100.5" };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
  });

  it("a spoofed CF-Connecting-IP on a direct request is a 404 while the admin isn't public", async () => {
    requestHeaders = { ...LAN, "cf-connecting-ip": "192.168.1.20" };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow(NOT_FOUND);
    expect(cookieOptions.size).toBe(0);
  });

  it("with the admin public, rotating a spoofed CF-Connecting-IP still hits the tunnel's global cap, and leaves the direct counter alone", async () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    for (let i = 0; i < 30; i++) {
      requestHeaders = { ...LAN, "cf-connecting-ip": `10.1.0.${i}` };
      await login({ error: null }, form("wrong"));
    }
    requestHeaders = { ...LAN, "cf-connecting-ip": "10.0.0.250" };
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
    requestHeaders = { ...LAN };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
  });

  it("a faked X-Forwarded-For on the LAN doesn't make a request public or spend the tunnel's cap", async () => {
    for (let i = 0; i < 40; i++) {
      requestHeaders = { "x-forwarded-for": `203.0.113.${i}` };
      await login({ error: null }, form("wrong"));
    }
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    requestHeaders = { "cf-connecting-ip": "198.51.100.99" };
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
  });
});

const { login } = modules["./auth.ts"] as typeof import("./auth");
function form(password: string, username = USER) {
  const f = new FormData();
  f.set("username", username);
  f.set("password", password);
  return f;
}

describe("login", () => {
  it("refuses a wrong password, or a wrong username, with the same words, and sets no cookie", async () => {
    expect(await login({ error: null }, form("wrong"))).toEqual({ error: WRONG_SIGN_IN });
    expect(await login({ error: null }, form(PASSWORD, "someone"))).toEqual({
      error: WRONG_SIGN_IN,
    });
    expect(await login({ error: null }, form(PASSWORD, ""))).toEqual({ error: WRONG_SIGN_IN });
    expect(await login({ error: null }, form("admin", "admin"))).toEqual({ error: WRONG_SIGN_IN });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it("varying the username doesn't buy more attempts: every miss counts against one counter", async () => {
    for (let i = 0; i < 10; i++)
      await login({ error: null }, form(i % 2 ? "wrong" : PASSWORD, `user${i}`));
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
  });

  it("signs in with the right password: a valid cookie, then a redirect to the library", async () => {
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
    const { verifySession } = await import("../session");
    expect(verifySession(KEYS, jar.get(SESSION_COOKIE)).ok).toBe(true);
  });

  it("the cookie is not Secure on the LAN dev server, and is Secure in production with an https URL", async () => {
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT");
    expect(cookieOptions.get(SESSION_COOKIE)).toMatchObject({ secure: false, httpOnly: true });
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://encore.example");
    try {
      await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT");
      expect(cookieOptions.get(SESSION_COOKIE)).toMatchObject({
        secure: true,
        httpOnly: true,
        sameSite: "strict",
        path: "/admin",
      });
    } finally {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    }
  });

  it("with the admin area disabled, says only that it isn't available", async () => {
    vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", "short"); // a reason not logged yet: each is logged once
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await login({ error: null }, form(PASSWORD))).toEqual({ error: "Not available." });
      expect(log.mock.calls.flat().join(" ")).toMatch(/SESSION_SECRET must be at least 32/);
    } finally {
      vi.stubEnv("ENCORE_ADMIN_SESSION_SECRET", SECRET);
      log.mockRestore();
    }
  });

  it("locks direct sign-in after 10 wrong passwords, even for the right one", async () => {
    for (let i = 0; i < 10; i++) await login({ error: null }, form(`wrong ${i}`));
    const r = await login({ error: null }, form(PASSWORD));
    expect(r.error).toMatch(/Too many wrong attempts/);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });
});

describe("while the password is still the default admin / admin", () => {
  const dir = mkdtempSync(join(tmpdir(), "encore-guard-default-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const none = join(dir, "admin-credentials.json"); // never created
  const defaultToken = (ttl?: number) =>
    signSession(sessionKeys(SECRET, DEFAULT_CREDENTIALS, none), new Date(), ttl).token;

  beforeEach(() => {
    vi.stubEnv("ENCORE_ADMIN_CREDENTIALS_FILE", none);
    vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "1");
    return () => {
      vi.stubEnv("ENCORE_ADMIN_CREDENTIALS_FILE", admin.file);
      vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "");
    };
  });

  it("a session opens the Account action only: every other action refuses, untouched", async () => {
    for (const a of actions) {
      jar.set(SESSION_COOKIE, defaultToken(3600));
      const r = await a.fn(INPUT).catch((e: unknown) => e);
      if (NO_DATABASE.has(a.id)) expect(r, a.id).toMatchObject({ ok: false, code: "invalid" });
      else
        expect(r, a.id).toEqual({ ok: false, code: "change_password", error: expect.any(String) });
    }
    expect(getAdminClient).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a default session lasts an hour at most: one claiming a day is refused", async () => {
    jar.set(SESSION_COOKIE, defaultToken(24 * 3600));
    const { setVideosHidden } = modules["./library.ts"] as typeof import("./library");
    expect(await setVideosHidden({ videoIds: ["abcdefghijk"], hidden: true })).toMatchObject({
      code: "signed_out",
    });
  });

  it("signing in with it goes to the Account page, with a one-hour cookie", async () => {
    requestHeaders = { host: "192.168.1.50.nip.io:4003" };
    await expect(login({ error: null }, form("admin", "admin"))).rejects.toThrow(
      "NEXT_REDIRECT /admin/account",
    );
    const expires = cookieOptions.get(SESSION_COOKIE)?.expires as Date;
    expect(expires.getTime() - Date.now()).toBeLessThanOrEqual(3600_000);
  });

  it("without ENCORE_ADMIN_ALLOW_DEFAULT there is no default: the admin area is off", async () => {
    vi.stubEnv("ENCORE_ADMIN_ALLOW_DEFAULT", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      requestHeaders = { host: "192.168.1.50.nip.io:4001" };
      expect(await login({ error: null }, form("admin", "admin"))).toEqual({
        error: "Not available.",
      });
      expect(log.mock.calls.flat().join(" ")).toMatch(/ENCORE_ADMIN_ALLOW_DEFAULT is off/);
      jar.set(SESSION_COOKIE, defaultToken(3600));
      for (const a of actions)
        expect(await a.fn(INPUT).catch(() => null), a.id).toMatchObject({ code: "disabled" });
    } finally {
      log.mockRestore();
    }
  });
});

describe("the limiter under a concurrent burst", () => {
  it("200 wrong sign-ins at once: exactly 10 are checked, the rest refused", async () => {
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) => login({ error: null }, form(`wrong ${i}`))),
    );
    const checked = results.filter((r) => r.error === WRONG_SIGN_IN).length;
    const refused = results.filter((r) => /Too many/.test(r.error ?? "")).length;
    expect({ checked, refused }).toEqual({ checked: 10, refused: 190 });
  });

  it("through the tunnel too: 5 per address, 30 in all, even all at once", async () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    const results = await Promise.all(
      Array.from({ length: 120 }, async (_, i) => {
        requestHeaders = { "cf-connecting-ip": `203.0.113.${i % 40}` };
        return login({ error: null }, form("wrong"));
      }),
    );
    expect(results.filter((r) => r.error === WRONG_SIGN_IN).length).toBe(30);
  });
});

describe("known devices: a guest's flood can't lock the owner's own browser out", () => {
  async function signInAndKeepDevice() {
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
    const device = jar.get(DEVICE_COOKIE);
    expect(device).toBeTruthy();
    expect(cookieOptions.get(DEVICE_COOKIE)).toMatchObject({
      httpOnly: true,
      sameSite: "strict",
      path: "/admin",
    });
    return device!;
  }

  it("a browser that signed in before has its own counter", async () => {
    const device = await signInAndKeepDevice();
    jar.clear(); // a guest's browser: no cookies
    for (let i = 0; i < 30; i++) await login({ error: null }, form(`guess ${i}`));
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
    jar.set(DEVICE_COOKIE, device); // the owner's browser
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
  });

  it("the owner signing in doesn't empty the shared counter for everyone else", async () => {
    const device = await signInAndKeepDevice();
    jar.clear();
    for (let i = 0; i < 10; i++) await login({ error: null }, form(`guess ${i}`));
    jar.set(DEVICE_COOKIE, device);
    await expect(login({ error: null }, form(PASSWORD))).rejects.toThrow("NEXT_REDIRECT /admin");
    jar.clear();
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
  });

  it("a forged or foreign device cookie counts for nothing", async () => {
    jar.set(
      DEVICE_COOKIE,
      `d1.${Math.floor(Date.now() / 1000)}.${"a".repeat(22)}.${"b".repeat(43)}`,
    );
    for (let i = 0; i < 10; i++) await login({ error: null }, form(`guess ${i}`));
    jar.clear();
    expect((await login({ error: null }, form(PASSWORD))).error).toMatch(/Too many/);
  });
});

describe("failures", () => {
  it("a database error reaches the browser only as a reference; the detail goes to the log", async () => {
    const failing = {
      rpc: async () => ({
        data: null,
        error: { message: 'relation "secret_table" does not exist', details: null },
      }),
    };
    getAdminClient.mockImplementation(() => failing);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      jar.set(SESSION_COOKIE, validCookie());
      const { setVideosHidden } = modules["./library.ts"] as typeof import("./library");
      const r = await setVideosHidden({ videoIds: ["abcdefghijk"], hidden: true });
      expect(r).toMatchObject({ ok: false, code: "failed" });
      const msg = (r as { error: string }).error;
      expect(msg).not.toMatch(/secret_table|relation/);
      const ref = /\(ref ([0-9a-f]{8})\)/.exec(msg)?.[1];
      expect(ref).toBeTruthy();
      expect(log.mock.calls.flat().join(" ")).toMatch(new RegExp(`ref ${ref}.*secret_table`));
    } finally {
      log.mockRestore();
      getAdminClient.mockImplementation(() => {
        throw new Error("database reached");
      });
    }
  });
});
