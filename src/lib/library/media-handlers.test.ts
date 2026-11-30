// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { MEDIA_LIMITS } from "./limits";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AttemptLimiter } from "../admin/limiter";
import { parseMediaUrls } from "../room/supabase-rows";
import { Readable } from "node:stream";
import {
  cachedLookup,
  guardedStream,
  handleMediaFile,
  handleMediaTicket,
  handleScreenStatus,
  parseRange,
  StreamGuard,
  TICKETS_PER_HOUR,
  type GateAnswer,
  type LibraryFileRef,
  type MediaDeps,
} from "./media-handlers";
import { mintMediaToken, verifyMediaToken } from "./media-token";
import { mediaNetworkConfig } from "./media-network";

const SECRET = "m".repeat(40);
const SONG = "file:abcdefghijklmnop";
const ZIP_SONG = "file:qrstuvwxyz234567";
const NOW = new Date("2026-11-29T10:00:00Z");
const ROOM = "11111111-1111-4111-8111-111111111111";
const ITEM = "22222222-2222-4222-8222-222222222222";

let base: string;
let lib: string;
let cache: string;
let outside: string;
const audio = Buffer.alloc(300_000);
for (let i = 0; i < audio.length; i++) audio[i] = i % 251;
const cdg = Buffer.alloc(7200 * 3, 9);

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-media-"));
  lib = path.join(base, "library");
  cache = path.join(base, "cache");
  outside = path.join(base, "outside");
  await mkdir(path.join(lib, "Queen"), { recursive: true });
  await mkdir(path.join(cache, "qrstuvwxyz234567"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(lib, "Queen", "Song.mp3"), audio);
  await writeFile(path.join(lib, "Queen", "Song.CDG"), cdg);
  await writeFile(path.join(lib, "notes.txt"), "hello");
  await writeFile(path.join(cache, "qrstuvwxyz234567", "audio.mp3"), audio.subarray(0, 1000));
  await writeFile(path.join(cache, "qrstuvwxyz234567", "lyrics.cdg"), cdg);
  await writeFile(path.join(outside, "secret.mp3"), "not yours");
  await writeFile(path.join(lib, "empty.mp3"), "");
  // Escapes: a file symlink and a directory symlink pointing out of the library,
  // and a symlink that stays inside it.
  await symlink(path.join(outside, "secret.mp3"), path.join(lib, "escape.mp3"));
  await symlink(outside, path.join(lib, "outdir"));
  await symlink(path.join(lib, "Queen", "Song.mp3"), path.join(lib, "alias.mp3"));
  await symlink(path.join(lib, "notes.txt"), path.join(lib, "notes.mp3"));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const PAIR: LibraryFileRef = {
  container: "pair",
  audioPath: "Queen/Song.mp3",
  cdgPath: "Queen/Song.CDG",
};

function deps(over: Partial<MediaDeps> & { files?: Record<string, LibraryFileRef> } = {}) {
  const files = over.files ?? {
    [SONG]: PAIR,
    [ZIP_SONG]: {
      container: "zip",
      audioPath: "qrstuvwxyz234567/audio.mp3",
      cdgPath: "qrstuvwxyz234567/lyrics.cdg",
    },
  };
  const gateCalls: [string, string][] = [];
  const logs: string[] = [];
  const d: MediaDeps = {
    secret: SECRET,
    verifyToken: async (t) => ({ "tv-token": "user-tv", "guest-token": "user-guest" })[t] ?? null,
    mediaItemForTv: async (user, item): Promise<GateAnswer> => {
      gateCalls.push([user, item]);
      return user === "user-tv" ? { songId: SONG } : { refused: "not_allowed" };
    },
    findFile: async (id) => files[id] ?? null,
    libraryDir: lib,
    cacheDir: cache,
    network: mediaNetworkConfig({ ENCORE_MEDIA_HOSTS: "localhost:4001" }),
    screenTrust: async (user) =>
      user === "user-tv"
        ? { trusted: true, label: "Living room" }
        : { trusted: false, label: null },
    streams: new StreamGuard(),
    screenLimiter: new AttemptLimiter({
      perIp: 120,
      windowMs: 3_600_000,
      global: Number.MAX_SAFE_INTEGER,
      now: () => NOW.getTime(),
    }),
    limiter: new AttemptLimiter({
      perIp: TICKETS_PER_HOUR,
      windowMs: 3_600_000,
      global: Number.MAX_SAFE_INTEGER,
      now: () => NOW.getTime(),
    }),
    now: () => NOW,
    log: (l) => void logs.push(l),
    ...over,
  };
  return { d, gateCalls, logs };
}

function ticket(
  body: unknown = { roomId: ROOM, itemId: ITEM },
  token: string | null = "tv-token",
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost:4001/api/media/ticket", {
    method: "POST",
    headers: {
      host: "localhost:4001",
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function json(res: Response) {
  return { status: res.status, body: await res.json() };
}

const tokenFor = (song = SONG, now = NOW, ttlSeconds?: number) =>
  mintMediaToken(song, { secret: SECRET, now, ttlSeconds }).token;

function get(
  kind: string,
  opts: {
    token?: string;
    method?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
) {
  const token = opts.token ?? tokenFor();
  const req = new Request(`http://localhost:4001/media/${token}/${kind}`, {
    method: opts.method ?? "GET",
    headers: { host: "localhost:4001", ...opts.headers },
    signal: opts.signal,
  });
  return { req, params: { token, kind } };
}

async function file(kind: string, opts: Parameters<typeof get>[1] = {}, d = deps().d) {
  const { req, params } = get(kind, opts);
  return handleMediaFile(req, params, d);
}

const bytes = async (res: Response) => Buffer.from(await res.arrayBuffer());

describe("POST /api/media/ticket", () => {
  it("the TV gets same-origin URLs the room client accepts, for 30 minutes", async () => {
    const { d, gateCalls } = deps();
    const res = await handleMediaTicket(ticket(), d);
    const { status, body } = await json(res);
    expect(status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(gateCalls).toEqual([["user-tv", ITEM]]);
    const urls = parseMediaUrls(body);
    expect(urls.audioUrl).toMatch(/^\/media\/v1\.file:abcdefghijklmnop\.\d+\.[\w-]{43}\/audio$/);
    expect(urls.cdgUrl).toBe(urls.audioUrl.replace(/audio$/, "cdg"));
    expect(Date.parse(urls.expiresAt) - NOW.getTime()).toBe(30 * 60 * 1000);
    const token = urls.audioUrl.split("/")[2];
    expect(verifyMediaToken(token, { secret: SECRET, now: NOW })).toMatchObject({
      ok: true,
      songId: SONG,
    });
  });

  it("needs a valid session", async () => {
    const { d, gateCalls } = deps();
    expect(await json(await handleMediaTicket(ticket(undefined, null), d))).toMatchObject({
      status: 401,
      body: { error: { code: "not_allowed" } },
    });
    expect((await handleMediaTicket(ticket(undefined, "nope"), d)).status).toBe(401);
    expect(gateCalls).toEqual([]);
  });

  it.each([
    ["not_allowed", 403],
    ["not_joined", 403],
    ["removed", 403],
    ["room_ended", 409],
    ["song_not_found", 404],
    ["media_unavailable", 409],
  ] as const)("passes the gate's %s on as %i", async (code, status) => {
    const { d } = deps({ mediaItemForTv: async () => ({ refused: code }) });
    expect(await json(await handleMediaTicket(ticket(), d))).toMatchObject({
      status,
      body: { error: { code } },
    });
  });

  it("an unexpected refusal is unknown; a failing gate is network", async () => {
    const odd = deps({ mediaItemForTv: async () => ({ refused: "too_many_rooms" }) });
    expect(await json(await handleMediaTicket(ticket(), odd.d))).toMatchObject({
      status: 502,
      body: { error: { code: "unknown" } },
    });
    const down = deps({
      mediaItemForTv: async () => {
        throw new Error("fetch failed");
      },
    });
    expect(await json(await handleMediaTicket(ticket(), down.d))).toMatchObject({
      status: 503,
      body: { error: { code: "network" } },
    });
    expect(down.logs[0]).toMatch(/media_item_for_tv failed/);
  });

  it("validates the body", async () => {
    const { d, gateCalls } = deps();
    for (const body of [
      { roomId: ROOM },
      { roomId: "r", itemId: ITEM },
      { roomId: ROOM, itemId: "file:x" },
      [],
    ]) {
      expect((await handleMediaTicket(ticket(body), d)).status).toBe(400);
    }
    expect(gateCalls).toEqual([]);
  });

  it("60 tickets per user per hour, then too_fast; other users are not affected", async () => {
    const { d } = deps();
    for (let i = 0; i < TICKETS_PER_HOUR; i++)
      expect((await handleMediaTicket(ticket(), d)).status).toBe(200);
    expect(await json(await handleMediaTicket(ticket(), d))).toMatchObject({
      status: 429,
      body: { error: { code: "too_fast" } },
    });
    expect((await handleMediaTicket(ticket(undefined, "guest-token"), d)).status).toBe(403);
  });

  it("through the public tunnel: 404, unless ENCORE_MEDIA_ALLOW_INTERNET", async () => {
    const tunnel = { "cf-connecting-ip": "203.0.113.7" };
    const { d, gateCalls } = deps();
    expect(
      await json(await handleMediaTicket(ticket(undefined, "tv-token", tunnel), d)),
    ).toMatchObject({
      status: 404,
      body: { error: { code: "media_unavailable" } },
    });
    expect(gateCalls).toEqual([]);
    const open = deps({
      network: mediaNetworkConfig({
        ENCORE_MEDIA_ALLOW_INTERNET: "1",
        ENCORE_MEDIA_HOSTS: "localhost:4001",
      }),
    });
    expect((await handleMediaTicket(ticket(undefined, "tv-token", tunnel), open.d)).status).toBe(
      200,
    );
  });

  it("not configured: no backend, or no secret of 32+ characters", async () => {
    for (const over of [
      { verifyToken: null },
      { mediaItemForTv: null },
      { secret: undefined },
      { secret: "short" },
    ]) {
      const { d } = deps(over);
      expect(await json(await handleMediaTicket(ticket(), d))).toMatchObject({
        status: 503,
        body: { error: { code: "not_configured" } },
      });
    }
  });
});

describe("parseRange", () => {
  it.each([
    [null, 100, { kind: "full" }],
    ["bytes=0-9", 100, { kind: "partial", start: 0, end: 9 }],
    ["bytes=90-", 100, { kind: "partial", start: 90, end: 99 }],
    ["bytes=-10", 100, { kind: "partial", start: 90, end: 99 }],
    ["bytes=-500", 100, { kind: "partial", start: 0, end: 99 }],
    ["bytes=50-5000", 100, { kind: "partial", start: 50, end: 99 }],
    ["Bytes = 1 - 2", 100, { kind: "partial", start: 1, end: 2 }],
    ["bytes=0-1,5-6", 100, { kind: "full" }],
    ["bytes=9-1", 100, { kind: "full" }],
    ["bytes=abc", 100, { kind: "full" }],
    ["bytes=-", 100, { kind: "full" }],
    ["items=0-1", 100, { kind: "full" }],
    ["bytes=1234567890123456-", 100, { kind: "full" }],
    ["bytes=100-", 100, { kind: "unsatisfiable" }],
    ["bytes=200-300", 100, { kind: "unsatisfiable" }],
    ["bytes=-0", 100, { kind: "unsatisfiable" }],
    ["bytes=0-", 0, { kind: "unsatisfiable" }],
    ["bytes=-5", 0, { kind: "unsatisfiable" }],
  ] as const)("%s of %i bytes", (header, size, expected) => {
    expect(parseRange(header, size)).toEqual(expected);
  });
});

describe("GET /media/<token>/<kind>", () => {
  it("streams the whole file with the right headers", async () => {
    const res = await file("audio");
    expect(res.status).toBe(200);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "audio/mpeg",
      "content-length": String(audio.length),
      "accept-ranges": "bytes",
      "cache-control": "private, no-store, no-transform",
    });
    expect((await bytes(res)).equals(audio)).toBe(true);
    const lyrics = await file("cdg");
    expect(lyrics.headers.get("content-type")).toBe("application/octet-stream");
    expect((await bytes(lyrics)).equals(cdg)).toBe(true);
  });

  it("one range: 206 with Content-Range; several: the whole file; past the end: 416", async () => {
    const res = await file("audio", { headers: { range: "bytes=1000-1999" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 1000-1999/${audio.length}`);
    expect(res.headers.get("content-length")).toBe("1000");
    expect((await bytes(res)).equals(audio.subarray(1000, 2000))).toBe(true);

    const tail = await file("audio", { headers: { range: "bytes=-100" } });
    expect(tail.status).toBe(206);
    expect((await bytes(tail)).equals(audio.subarray(audio.length - 100))).toBe(true);

    const multi = await file("audio", { headers: { range: "bytes=0-1,10-11" } });
    expect(multi.status).toBe(200);
    expect((await bytes(multi)).length).toBe(audio.length);

    const past = await file("audio", { headers: { range: `bytes=${audio.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${audio.length}`);
    expect((await bytes(past)).length).toBe(0);
  });

  it("HEAD: the same headers, no body", async () => {
    const head = await file("audio", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(audio.length));
    expect(head.body).toBeNull();
    const ranged = await file("audio", { method: "HEAD", headers: { range: "bytes=0-99" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe(`bytes 0-99/${audio.length}`);
    expect(ranged.headers.get("content-length")).toBe("100");
  });

  it("an empty file: 200 with no body", async () => {
    const d = deps({ files: { [SONG]: { ...PAIR, audioPath: "empty.mp3" } } }).d;
    const res = await file("audio", {}, d);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("0");
  });

  it("an extracted zip is served from the cache root", async () => {
    const res = await file("audio", { token: tokenFor(ZIP_SONG) });
    expect(res.status).toBe(200);
    expect((await bytes(res)).length).toBe(1000);
  });

  it("bad, forged and expired tokens: 403", async () => {
    const good = tokenFor();
    const expired = tokenFor(SONG, new Date(NOW.getTime() - 3 * 3600_000));
    const forged = mintMediaToken(SONG, { secret: "x".repeat(40), now: NOW }).token;
    const otherSong = good.replace("abcdefghijklmnop", "qrstuvwxyz234567");
    for (const token of [expired, forged, otherSong, "v1.nope", "%E0%A4%A"]) {
      const res = await file("audio", { token });
      expect(res.status, token).toBe(token === "%E0%A4%A" ? 404 : 403);
    }
  });

  it("an unknown kind, an unknown song, a lookup failure", async () => {
    expect((await file("video")).status).toBe(404);
    expect((await file("audio", { token: tokenFor("file:zzzzzzzzzzzzzzzz") })).status).toBe(404);
    const d = deps({
      findFile: async () => {
        throw new Error("db down");
      },
    }).d;
    expect((await file("audio", {}, d)).status).toBe(503);
  });

  it("refuses traversal, absolute paths, symlinks out of the root and wrong extensions", async () => {
    const cases: [string, Partial<LibraryFileRef>][] = [
      ["..", { audioPath: "../outside/secret.mp3" }],
      ["deep ..", { audioPath: "Queen/../../outside/secret.mp3" }],
      ["absolute", { audioPath: path.join(outside, "secret.mp3") }],
      ["backslash", { audioPath: "Queen\\..\\..\\outside\\secret.mp3" }],
      ["file symlink out", { audioPath: "escape.mp3" }],
      ["directory symlink out", { audioPath: "outdir/secret.mp3" }],
      ["symlink to a .txt", { audioPath: "notes.mp3" }],
      ["not .mp3", { audioPath: "notes.txt" }],
      ["lyrics path for audio", { audioPath: "Queen/Song.CDG" }],
      ["missing file", { audioPath: "Queen/Gone.mp3" }],
      ["a directory", { audioPath: "Queen.mp3" }],
    ];
    await mkdir(path.join(lib, "Queen.mp3"), { recursive: true });
    for (const [label, over] of cases) {
      const { d, logs } = deps({ files: { [SONG]: { ...PAIR, ...over } } });
      const res = await file("audio", {}, d);
      expect(res.status, label).toBe(404);
      expect(await res.text(), label).toBe("Not Found");
      if (label !== "a directory") expect(logs.join(), label).toMatch(/not found under its root/);
    }
    // A symlink that stays inside the library is fine.
    const inside = deps({ files: { [SONG]: { ...PAIR, audioPath: "alias.mp3" } } }).d;
    expect((await file("audio", {}, inside)).status).toBe(200);
    // A pair is never served from the cache root, nor a zip from the library.
    const wrongRoot = deps({ files: { [SONG]: { ...PAIR, container: "zip" } } }).d;
    expect((await file("audio", {}, wrongRoot)).status).toBe(404);
  });

  it("a missing library folder (unmounted disk) is a 404, not a crash", async () => {
    const d = deps({ libraryDir: path.join(base, "not-mounted") }).d;
    expect((await file("audio", {}, d)).status).toBe(404);
  });

  it("through the public tunnel: 404, unless ENCORE_MEDIA_ALLOW_INTERNET", async () => {
    const tunnel = { "cf-connecting-ip": "203.0.113.7" };
    expect((await file("audio", { headers: tunnel })).status).toBe(404);
    expect(
      (
        await file(
          "audio",
          { headers: tunnel },
          deps({
            network: mediaNetworkConfig({
              ENCORE_MEDIA_ALLOW_INTERNET: "1",
              ENCORE_MEDIA_HOSTS: "localhost:4001",
            }),
          }).d,
        )
      ).status,
    ).toBe(200);
  });

  it("not configured: no secret", async () => {
    expect((await file("audio", {}, deps({ secret: undefined }).d)).status).toBe(503);
  });

  it("a file over its limit (swapped on disk since the scan) is refused with 413; one at the limit is served", async () => {
    // Sparse files: the size is what matters, nothing is written.
    const sized = async (name: string, size: number) => {
      const p = path.join(lib, name);
      await writeFile(p, "");
      await truncate(p, size);
      return name;
    };
    const cdgAt = await sized("at.cdg", MEDIA_LIMITS.cdgBytes);
    const cdgOver = await sized("over.cdg", MEDIA_LIMITS.cdgBytes + 1);
    const mp3At = await sized("at.mp3", MEDIA_LIMITS.mp3Bytes);
    const mp3Over = await sized("over.mp3", MEDIA_LIMITS.mp3Bytes + 1);
    const with_ = (audioPath: string, cdgPath: string) =>
      deps({ files: { [SONG]: { container: "pair", audioPath, cdgPath } } });

    const over = with_(mp3Over, cdgOver);
    const cdg = await file("cdg", {}, over.d);
    expect(cdg.status).toBe(413);
    expect(await cdg.text()).toMatch(/lyrics file is too large to play \(over 20 MiB\)/);
    const audio = await file("audio", { method: "HEAD" }, over.d);
    expect(audio.status).toBe(413);
    expect(over.logs.join("\n")).toMatch(/over the \d+-byte limit/);

    const at = with_(mp3At, cdgAt).d;
    expect((await file("cdg", { method: "HEAD" }, at)).status).toBe(200);
    const head = await file("audio", { method: "HEAD" }, at);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(MEDIA_LIMITS.mp3Bytes));
  });

  it("a client that goes away: the read stream is destroyed and the file closed", async () => {
    const big = path.join(lib, "big.mp3");
    await writeFile(big, Buffer.alloc(8 * 1024 * 1024, 1));
    const openFds = async () => {
      let n = 0;
      for (const fd of await readdir("/proc/self/fd")) {
        try {
          if ((await readlink(`/proc/self/fd/${fd}`)) === big) n++;
        } catch {
          // closed meanwhile
        }
      }
      return n;
    };
    const ac = new AbortController();
    const d = deps({ files: { [SONG]: { ...PAIR, audioPath: "big.mp3" } } }).d;
    const res = await file("audio", { signal: ac.signal }, d);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(await openFds()).toBe(1);
    ac.abort();
    for (let i = 0; i < 50 && (await openFds()) > 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(await openFds()).toBe(0);

    // And a consumer that cancels the body (the web side of the same thing).
    const res2 = await file("audio", {}, d);
    const r2 = res2.body!.getReader();
    await r2.read();
    await r2.cancel();
    for (let i = 0; i < 50 && (await openFds()) > 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(await openFds()).toBe(0);
  });
});

describe("cachedLookup", () => {
  it("keeps hits 60 s and misses 10 s", async () => {
    let t = 0;
    const calls: string[] = [];
    const lookup = cachedLookup(
      async (k: string) => {
        calls.push(k);
        return k === "hit" ? 1 : null;
      },
      { now: () => t },
    );
    await lookup("hit");
    await lookup("miss");
    t = 9_000;
    await lookup("hit");
    await lookup("miss");
    expect(calls).toEqual(["hit", "miss"]);
    t = 11_000;
    await lookup("miss");
    t = 61_000;
    await lookup("hit");
    expect(calls).toEqual(["hit", "miss", "miss", "hit"]);
  });
});

describe("network, trust, limits, retries", () => {
  it("a Host that isn't ours (DNS rebinding) gets a 404 from both routes", async () => {
    const { d, gateCalls } = deps();
    expect(
      (await handleMediaTicket(ticket(undefined, "tv-token", { host: "evil.example:4001" }), d))
        .status,
    ).toBe(404);
    expect(gateCalls).toEqual([]);
    expect((await file("audio", { headers: { host: "evil.example:4001" } })).status).toBe(404);
  });

  it("an untrusted screen: tv_not_trusted (403)", async () => {
    const { d } = deps({ mediaItemForTv: async () => ({ refused: "tv_not_trusted" }) });
    expect(await json(await handleMediaTicket(ticket(), d))).toMatchObject({
      status: 403,
      body: { error: { code: "tv_not_trusted" } },
    });
  });

  it("at most 6 streams per token (429) and 32 per process (503); finished streams free their slot", async () => {
    const streams = new StreamGuard({ maxOpen: 8, perToken: 6 });
    const d = deps({ streams }).d;
    const token = tokenFor();
    const open: Response[] = [];
    for (let i = 0; i < 6; i++) open.push(await file("audio", { token }, d));
    expect(open.every((r) => r.status === 200)).toBe(true);
    const seventh = await file("audio", { token }, d);
    expect(seventh.status).toBe(429);
    expect(seventh.headers.get("retry-after")).toBe("5");
    const other = tokenFor(ZIP_SONG);
    expect((await file("audio", { token: other }, d)).status).toBe(200);
    expect((await file("audio", { token: other }, d)).status).toBe(200);
    expect(
      (await file("cdg", { token: tokenFor(SONG, new Date(NOW.getTime() + 1000)) }, d)).status,
    ).toBe(503);
    expect(streams.openStreams).toBe(8);
    await bytes(open[0]); // read to the end
    await open[1].body!.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(streams.openStreams).toBe(6);
    expect((await file("audio", { token }, d)).status).toBe(200);
  });

  it("a reader that stops reading for the idle time: the stream is closed and its slot freed", async () => {
    const streams = new StreamGuard({ idleMs: 50 });
    const { d, logs } = deps({ streams });
    const res = await file("audio", {}, d);
    const reader = res.body!.getReader();
    await reader.read();
    expect(streams.openStreams).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    expect(streams.openStreams).toBe(0);
    await expect(reader.read()).rejects.toThrow(/idle/);
    expect(logs.join()).toMatch(/reader idle/);
  });

  it("a disk read that never comes back: the read deadline frees the slot and errors the stream", async () => {
    const streams = new StreamGuard({ idleMs: 10_000, readMs: 50 });
    const release = streams.acquire("t");
    if (typeof release !== "function") throw new Error("no slot");
    const hung = new Readable({ read() {} }); // never pushes, never ends: a hung share
    const body = guardedStream(hung, streams.idleMs, release, () => {}, streams.readMs);
    expect(streams.openStreams).toBe(1);
    const reader = body.getReader();
    const t0 = Date.now();
    await expect(reader.read()).rejects.toThrow(/read timed out/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(streams.openStreams).toBe(0);
    expect(hung.destroyed).toBe(true);
  });

  it("a stale cached file: forgotten and looked up once more", async () => {
    let calls = 0;
    const forgotten: string[] = [];
    const d = deps({
      findFile: async () => (++calls === 1 ? { ...PAIR, audioPath: "Queen/Moved.mp3" } : PAIR),
      forgetFile: (id) => void forgotten.push(id),
    }).d;
    expect((await file("audio", {}, d)).status).toBe(200);
    expect(forgotten).toEqual([SONG]);
    expect(calls).toBe(2);
    // Without a cache to forget, no second lookup.
    let once = 0;
    const plain = deps({
      findFile: async () => (once++, { ...PAIR, audioPath: "Queen/Moved.mp3" }),
    }).d;
    expect((await file("audio", {}, plain)).status).toBe(404);
    expect(once).toBe(1);
  });

  it("cachedLookup.forget drops one answer", async () => {
    let n = 0;
    const lookup = cachedLookup(async (k: string) => `${k}${++n}`);
    expect(await lookup("a")).toBe("a1");
    expect(await lookup("a")).toBe("a1");
    lookup.forget("a");
    expect(await lookup("a")).toBe("a2");
  });
});

describe("GET /api/media/screen", () => {
  const status = (token: string | null, headers: Record<string, string> = {}) =>
    new Request("http://localhost:4001/api/media/screen", {
      headers: {
        host: "localhost:4001",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
    });

  it("tells a signed-in browser whether it is a trusted screen, and whether this network may fetch media", async () => {
    const { d } = deps();
    expect(await json(await handleScreenStatus(status("tv-token"), d))).toEqual({
      status: 200,
      body: { trusted: true, label: "Living room", network: "ok" },
    });
    expect(await json(await handleScreenStatus(status("guest-token"), d))).toEqual({
      status: 200,
      body: { trusted: false, label: null, network: "ok" },
    });
    expect(
      (
        await json(
          await handleScreenStatus(status("tv-token", { "cf-connecting-ip": "203.0.113.7" }), d),
        )
      ).body,
    ).toMatchObject({ trusted: true, network: "blocked" });
    expect((await handleScreenStatus(status(null), d)).status).toBe(401);
    expect(
      (await handleScreenStatus(status("tv-token"), deps({ screenTrust: null }).d)).status,
    ).toBe(503);
  });

  it("120 a user an hour", async () => {
    const { d } = deps();
    for (let i = 0; i < 120; i++) await handleScreenStatus(status("tv-token"), d);
    expect((await handleScreenStatus(status("tv-token"), d)).status).toBe(429);
  });
});
