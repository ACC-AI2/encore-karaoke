import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { LOCALHOST } from "./e2e-env";
import {
  CDG_FIXTURE_LAYOUT,
  DIGIT_GLYPHS,
  FIXTURE_PALETTE,
  cdgRgb,
} from "../src/lib/library/fixtures";
import type { MockMediaFailure } from "../src/lib/room/mock-client";

/**
 * Library (MP3+CDG) songs on the mock: a guest queues one next to a YouTube
 * song, and the TV plays it in the real CdgPlayer (`?player=fake-youtube`
 * fakes only YouTube). The mock's getMedia serves a silent MP3 and a CD+G
 * stream that draws the current second as two big digits
 * (src/lib/library/fixtures.ts), so the test reads the canvas's pixels and
 * checks them against CDG_FIXTURE_LAYOUT at two different times.
 *
 * Media failures use the mock's seam: localStorage `encore:mock:media-fail`.
 * Screenshots: set SCREENS_DIR to save library-*.png there.
 */
test.use({ baseURL: LOCALHOST });

const SCREENS = process.env.SCREENS_DIR;
const PHONE = { width: 390, height: 844 };
const POLKA = { id: "file:encoremocksonga2", title: "Countdown Polka", query: "countdown" };
const LANTERN = { id: "file:encoremocksongc4", title: "Lantern Parade", query: "lantern" };
const FELIZ = { id: "C6VkxaOc1iw", title: "Feliz Navidad", query: "feliz" };
const TV_PARAMS = "player=fake-youtube&fakeSeconds=30&interstitialSeconds=1";

interface Party {
  context: BrowserContext;
  tv: Page;
  host: Page;
  guest: Page;
}

/** TV opens a room; the host claims it through the TV's QR link; a guest joins. */
async function party(
  context: BrowserContext,
  params = TV_PARAMS,
  tvSize = { width: 1920, height: 1080 },
): Promise<Party> {
  const tv = await context.newPage();
  await tv.setViewportSize(tvSize);
  await tv.goto(`/tv?${params}`);
  await tv.getByRole("button", { name: /Open the room/ }).click();
  await tv.waitForURL(/\/tv\/[A-Z]{4}\?/);
  const code = new URL(tv.url()).pathname.split("/")[2];
  const href = await tv.getByTestId("tv-host-qr").locator("[data-href]").getAttribute("data-href");
  const hostUrl = new URL(href!);
  const host = await context.newPage();
  await host.setViewportSize(PHONE);
  await host.goto(hostUrl.pathname + hostUrl.hash);
  await host.getByLabel("Your name").fill("Ploy");
  await host.getByRole("button", { name: "Take the host controls" }).click();
  await expect(host.getByTestId("remote-host")).toBeVisible();
  const guest = await context.newPage();
  await guest.setViewportSize(PHONE);
  await guest.goto(`/join/${code}`);
  await guest.getByLabel("Your name").fill("Nok");
  await guest.getByRole("button", { name: "Join the party" }).click();
  await expect(guest.getByTestId("remote-guest")).toBeVisible();
  return { context, tv, host, guest };
}

async function add(phone: Page, song: { title: string; query: string }) {
  await phone.getByRole("tab", { name: /Add a song/ }).click();
  await phone.getByRole("searchbox", { name: "Find a song" }).fill(song.query);
  await phone
    .getByRole("button", { name: `Add ${song.title}`, exact: true })
    .first()
    .click();
  await expect(phone.getByTestId("flash")).toContainText(`Added ${song.title}`);
}

async function failMedia(page: Page, videoId: string, mode: MockMediaFailure) {
  await page.evaluate(
    ([id, m]) => localStorage.setItem("encore:mock:media-fail", JSON.stringify({ [id]: m })),
    [videoId, mode] as const,
  );
}

interface Screen {
  time: number;
  paused: boolean;
  tens: number | null;
  units: number | null;
  scale: number;
  /** Distinct colours inside the picture that aren't in the fixture's palette (smoothing would add some). */
  foreign: number;
  /** Sampled CD+G pixels whose square on the canvas isn't one even colour (should be 0). */
  uneven: number;
}

/** What the CDG canvas shows now, and the audio's time, read in one go. */
async function screen(tv: Page): Promise<Screen> {
  return tv.getByTestId("cdg-player").evaluate(
    (root, { layout, glyphs, palette }) => {
      const canvas = root.querySelector("canvas")!;
      const audio = root.querySelector("audio")!;
      const time = audio.currentTime;
      const scale = Number(canvas.dataset.scale);
      const x0 = Number(canvas.dataset.x);
      const y0 = Number(canvas.dataset.y);
      const ctx = canvas.getContext("2d")!;
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const rgb = (x: number, y: number) => {
        const i = (y * canvas.width + x) * 4;
        return `${img.data[i]},${img.data[i + 1]},${img.data[i + 2]}`;
      };
      // CD+G screen pixel (sx, sy) -> the middle of its square on the canvas.
      const at = (sx: number, sy: number) =>
        rgb(
          x0 + (sx - 6) * scale + Math.floor(scale / 2),
          y0 + (sy - 12) * scale + Math.floor(scale / 2),
        );
      const ink = palette[layout.ink].join();
      const read = (pos: { row: number; column: number }) => {
        const bits: string[] = [];
        for (let r = 0; r < layout.digitRows; r++) {
          let line = "";
          for (let c = 0; c < layout.digitColumns; c++) {
            line += at((pos.column + c) * 6 + 3, (pos.row + r) * 12 + 6) === ink ? "1" : "0";
          }
          bits.push(line);
        }
        const i = glyphs.findIndex((g: string[]) => g.join() === bits.join());
        return i === -1 ? null : i;
      };
      const known = new Set(palette.map((p: number[]) => p.join()));
      const foreign = new Set<string>();
      const w = 288 * scale;
      const h = 192 * scale;
      for (let y = y0; y < y0 + h; y += 3) {
        for (let x = x0; x < x0 + w; x += 3) {
          const c = rgb(x, y);
          if (!known.has(c) && c !== "0,0,0") foreign.add(c);
        }
      }
      // Every CD+G pixel should be one even scale x scale square.
      let uneven = 0;
      for (let vy = 0; vy < 192; vy += 5) {
        for (let vx = 0; vx < 288; vx += 5) {
          const px = x0 + vx * scale;
          const py = y0 + vy * scale;
          const c = rgb(px, py);
          let even = true;
          for (let dy = 0; dy < scale && even; dy++) {
            for (let dx = 0; dx < scale && even; dx++) even = rgb(px + dx, py + dy) === c;
          }
          if (!even) uneven++;
        }
      }
      return {
        time,
        paused: audio.paused,
        tens: read(layout.tens),
        units: read(layout.units),
        scale,
        foreign: foreign.size,
        uneven,
      };
    },
    {
      layout: CDG_FIXTURE_LAYOUT,
      glyphs: DIGIT_GLYPHS.map((g) => [...g]),
      palette: FIXTURE_PALETTE.map((c) => cdgRgb(c)),
    },
  );
}

/** Waits until the audio is well inside a second (the fixture draws in its first quarter). */
async function settledScreen(tv: Page, notBefore = 0): Promise<Screen> {
  let last: Screen | null = null;
  await expect
    .poll(
      async () => {
        last = await screen(tv);
        const frac = last.time - Math.floor(last.time);
        return last.time >= notBefore && frac > 0.35 && frac < 0.9;
      },
      { timeout: 10_000, intervals: [50] },
    )
    .toBe(true);
  return last!;
}

const shown = (s: Screen) => (s.tens ?? 0) * 10 + (s.units ?? -100);

/** The Stage's columns, to show a file song's layout leaves the lane and the rail alone. */
async function stageColumns(tv: Page) {
  const box = async (sel: string) => {
    const b = (await tv.locator(sel).first().boundingBox())!;
    return { x: Math.round(b.x), width: Math.round(b.width), height: Math.round(b.height) };
  };
  return {
    frame: await box("[data-testid=player-frame]"),
    lane: await box("[data-testid=reaction-lane]"),
    rail: await box("[data-testid=tv] aside"),
  };
}

async function shot(page: Page, name: string) {
  if (!SCREENS) return;
  await page.screenshot({ path: `${SCREENS}/library-${name}.png` });
}

test("a library song plays in the CDG player: pictures follow the audio, host controls work, then the queue moves on", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await browser.newContext();
  const { tv, host, guest } = await party(context);

  // The guest finds the file song (with its local placeholder, no YouTube thumbnail).
  await guest.getByRole("tab", { name: /Add a song/ }).click();
  await guest.getByRole("searchbox", { name: "Find a song" }).fill(POLKA.query);
  const row = guest.locator(`[data-testid=song-row][data-video-id="${POLKA.id}"]`);
  await expect(row).toContainText("My karaoke files");
  await expect(row.getByTestId("file-thumb")).toBeVisible();
  await expect(row.locator("img")).toHaveCount(0);
  await add(guest, POLKA);
  await add(guest, FELIZ);

  await tv.getByTestId("start-party").click();
  const player = tv.getByTestId("cdg-player");
  await expect(player).toHaveAttribute("data-video-id", POLKA.id, { timeout: 10_000 });
  await expect(player).toHaveAttribute("data-state", "playing", { timeout: 10_000 });
  await expect(tv.getByTestId("fake-player")).toHaveCount(0);

  const fileColumns = await stageColumns(tv);

  // Two different seconds, each showing its own number, crisply.
  const first = await settledScreen(tv);
  expect(shown(first)).toBe(Math.floor(first.time));
  const later = await settledScreen(tv, Math.floor(first.time) + 1);
  expect(shown(later)).toBe(Math.floor(later.time));
  expect(shown(later)).not.toBe(shown(first));
  expect(first.scale).toBeGreaterThanOrEqual(1);
  expect(Number.isInteger(first.scale)).toBe(true);
  expect(first.foreign).toBe(0);
  expect(first.uneven).toBe(0);
  expect(Number(await player.getAttribute("data-frame"))).toBeGreaterThan(1);
  await shot(tv, "tv-playing");

  // Pause really pauses the audio.
  await host.getByRole("tab", { name: "Host" }).click();
  await host.getByTestId("host-pause").click();
  await expect(player).toHaveAttribute("data-state", "paused");
  const pausedAt = await screen(tv);
  expect(pausedAt.paused).toBe(true);
  await tv.waitForTimeout(1200);
  const stillPaused = await screen(tv);
  expect(stillPaused.time).toBeCloseTo(pausedAt.time, 2);
  expect(shown(stillPaused)).toBe(shown(pausedAt));

  // Resume carries on from there.
  await host.getByTestId("host-pause").click();
  await expect(player).toHaveAttribute("data-state", "playing");
  await expect.poll(async () => (await screen(tv)).time).toBeGreaterThan(pausedAt.time + 0.3);

  // Restart goes back near the start (the mock media is 6 s, so this also buys time).
  await host.getByRole("button", { name: "Restart" }).click();
  await expect.poll(async () => (await screen(tv)).time, { intervals: [50] }).toBeLessThan(1);

  // The song ends by itself and the YouTube song comes on.
  const fake = tv.getByTestId("fake-player");
  await expect(fake).toHaveAttribute("data-video-id", FELIZ.id, { timeout: 15_000 });
  await expect(player).toHaveCount(0);
  // The file's wider 3:2 frame (48em) left the lane and the rail as they are for YouTube.
  const videoColumns = await stageColumns(tv);
  test.info().annotations.push({
    type: "columns",
    description: JSON.stringify({ file: fileColumns, video: videoColumns }),
  });
  expect(fileColumns.lane.width).toBe(videoColumns.lane.width);
  expect(fileColumns.rail.width).toBe(videoColumns.rail.width);
  expect(fileColumns.rail.height).toBe(videoColumns.rail.height);
  expect(Math.abs(fileColumns.rail.x - videoColumns.rail.x)).toBeLessThanOrEqual(12);
  expect(fileColumns.frame.width).toBe(1152);
  expect(fileColumns.frame.height).toBe(768);
  expect(videoColumns.frame).toMatchObject({ width: 1128, height: 635 });
  await guest.getByRole("tab", { name: /Queue/ }).click();
  await expect(guest.getByTestId("queue-list")).not.toContainText(POLKA.title);
  await context.close();
});

test("an unavailable file shows the file card and the queue moves on", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  const { tv, guest } = await party(context);
  await failMedia(tv, POLKA.id, "unavailable");
  const retries: string[] = [];
  tv.on("console", (m) => m.text().includes("trying once more") && retries.push(m.text()));
  await add(guest, POLKA);
  await add(guest, FELIZ);
  await tv.getByTestId("start-party").click();

  const card = tv.getByTestId("tv-refused");
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card).toHaveAttribute("data-reason", "file");
  await expect(card).toContainText("This song’s file couldn’t be played");
  await expect(card).not.toContainText("YouTube");
  await expect(card).toContainText(POLKA.title);
  await expect(card).toContainText("for Nok");
  await expect(card.getByTestId("ip-warning")).toHaveCount(0);
  // media_unavailable is final: no retry.
  expect(retries).toEqual([]);
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ.id, {
    timeout: 15_000,
  });
  await expect(guest.getByTestId("failed-notice")).toContainText(POLKA.title);
  await context.close();
});

test("a broken file is retried once with fresh links, then fails", async ({ browser }) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  const { tv, guest } = await party(context);
  await failMedia(tv, POLKA.id, "broken");
  const logs: string[] = [];
  tv.on("console", (m) => logs.push(m.text()));
  await add(guest, POLKA);
  await add(guest, FELIZ);
  await tv.getByTestId("start-party").click();

  const card = tv.getByTestId("tv-refused");
  await expect(card).toContainText("This song’s file couldn’t be played", { timeout: 10_000 });
  const retries = logs.filter((l) => l.includes("trying once more"));
  const failures = logs.filter((l) => l.includes("[encore] video failed"));
  expect(retries).toHaveLength(1);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatch(/video failed \(-(4|5): /);
  await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ.id, {
    timeout: 15_000,
  });
  await context.close();
});

test("if the browser still blocks sound, the player waits for a click (the watchdog doesn't fail it)", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const context = await browser.newContext();
  // Stand-in for a strict autoplay policy: play() is refused until the test allows it.
  await context.addInitScript(() => {
    const real = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (!(window as unknown as { __allowPlay?: boolean }).__allowPlay) {
        return Promise.reject(new DOMException("blocked for the test", "NotAllowedError"));
      }
      return real.call(this);
    };
  });
  const { tv, guest } = await party(context, `${TV_PARAMS}&watchdogSeconds=2`);
  await add(guest, LANTERN);
  await tv.getByTestId("start-party").click();
  const player = tv.getByTestId("cdg-player");
  await expect(player).toHaveAttribute("data-state", "blocked", { timeout: 10_000 });
  const button = player.getByRole("button", { name: "Click to start the sound" });
  await expect(button).toBeVisible();
  await expect(button).toBeFocused();
  await shot(tv, "tv-blocked");
  // Well past the 2 s watchdog: still waiting, not failed.
  await tv.waitForTimeout(4500);
  await expect(player).toHaveAttribute("data-state", "blocked");
  await expect(tv.getByTestId("tv-refused")).toHaveCount(0);

  await tv.evaluate(() => ((window as unknown as { __allowPlay: boolean }).__allowPlay = true));
  await button.click();
  await expect(player).toHaveAttribute("data-state", "playing");
  await expect(button).toHaveCount(0);
  await expect.poll(async () => (await screen(tv)).time).toBeGreaterThan(0.5);
  await context.close();
});

/** Collects the TV's retry and failure log lines. */
function watchLogs(tv: Page) {
  const logs: string[] = [];
  tv.on("console", (m) => logs.push(m.text()));
  return {
    retries: () => logs.filter((l) => l.includes("trying once more")),
    failures: () => logs.filter((l) => l.includes("[encore] video failed")),
  };
}

for (const mode of ["broken-once", "broken-audio-once", "broken-cdg-once"] as const) {
  test(`${mode}: the one retry gets working links and the song plays`, async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext();
    const { tv, guest } = await party(context);
    await failMedia(tv, LANTERN.id, mode);
    const logs = watchLogs(tv);
    await add(guest, LANTERN);
    await tv.getByTestId("start-party").click();
    const player = tv.getByTestId("cdg-player");
    await expect(player).toHaveAttribute("data-state", "playing", { timeout: 10_000 });
    await expect(player).toHaveAttribute("data-reloads", "1");
    const s = await settledScreen(tv, 1);
    expect(shown(s)).toBe(Math.floor(s.time));
    expect(logs.retries()).toHaveLength(1);
    expect(logs.failures()).toEqual([]);
    await expect(tv.getByTestId("tv-refused")).toHaveCount(0);
    await context.close();
  });
}

for (const [mode, code] of [
  ["broken-audio", -4],
  ["broken-cdg", -5],
] as const) {
  test(`${mode}: retried once, then the file card (code ${code})`, async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext();
    const { tv, guest } = await party(context);
    await failMedia(tv, POLKA.id, mode);
    const logs = watchLogs(tv);
    await add(guest, POLKA);
    await add(guest, FELIZ);
    await tv.getByTestId("start-party").click();
    const card = tv.getByTestId("tv-refused");
    await expect(card).toHaveAttribute("data-reason", "file", { timeout: 10_000 });
    expect(logs.retries()).toHaveLength(1);
    expect(logs.failures()).toHaveLength(1);
    expect(logs.failures()[0]).toContain(`video failed (${code}: `);
    await expect(tv.getByTestId("fake-player")).toHaveAttribute("data-video-id", FELIZ.id, {
      timeout: 15_000,
    });
    await context.close();
  });
}

for (const how of ["stall", "audio error"] as const) {
  test(`a mid-song ${how} is retried with fresh links and resumes where it was`, async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext();
    const { tv, guest } = await party(context, `${TV_PARAMS}&watchdogSeconds=2`);
    const logs = watchLogs(tv);
    await add(guest, LANTERN);
    await tv.getByTestId("start-party").click();
    const player = tv.getByTestId("cdg-player");
    await expect(player).toHaveAttribute("data-state", "playing", { timeout: 10_000 });
    await settledScreen(tv, 4);
    const audio = player.locator("audio");
    const before = await audio.evaluate((a: HTMLAudioElement) => a.currentTime);
    if (how === "stall") {
      // Stop the audio behind the player's back: the room still says "playing".
      await audio.evaluate((a: HTMLAudioElement) => a.pause());
    } else {
      // A network error part-way through (an expired link, a dropped connection).
      await audio.evaluate((a: HTMLAudioElement) => a.dispatchEvent(new Event("error")));
    }
    await expect(player).toHaveAttribute("data-reloads", "1", { timeout: 10_000 });
    await expect(player).toHaveAttribute("data-state", "playing", { timeout: 10_000 });
    // Fresh links, and it carries on from about where it was, not from 0.
    const after = await screen(tv);
    expect(after.time).toBeGreaterThan(before - 0.5);
    expect(after.time).toBeLessThan(before + 4);
    const settled = await settledScreen(tv, Math.ceil(after.time));
    expect(shown(settled)).toBe(Math.floor(settled.time));
    expect(logs.retries()).toHaveLength(1);
    expect(logs.failures()).toEqual([]);
    await context.close();
  });
}

for (const tvSize of [
  { name: "1080p", width: 1920, height: 1080, dpr: 1, scale: 4 },
  { name: "4k", width: 3840, height: 2160, dpr: 1, scale: 8 },
  { name: "4k-dpr2", width: 1920, height: 1080, dpr: 2, scale: 8 },
  { name: "720p", width: 1280, height: 720, dpr: 1, scale: 2 },
]) {
  test(`whole-number scaling at ${tvSize.name}: even pixels, no smoothing`, async ({ browser }) => {
    test.setTimeout(60_000);
    const context = await browser.newContext({ deviceScaleFactor: tvSize.dpr });
    const { tv, guest } = await party(context, TV_PARAMS, tvSize);
    await add(guest, LANTERN);
    await tv.getByTestId("start-party").click();
    const player = tv.getByTestId("cdg-player");
    await expect(player).toHaveAttribute("data-state", "playing", { timeout: 10_000 });
    const s = await settledScreen(tv, 2);
    expect(shown(s)).toBe(Math.floor(s.time));
    expect(s.scale).toBe(tvSize.scale);
    expect(s.foreign).toBe(0);
    expect(s.uneven).toBe(0);
    // The canvas's backing store matches its CSS size in device pixels.
    const canvas = await tv.getByTestId("cdg-canvas").evaluate((c: HTMLCanvasElement) => ({
      width: c.width,
      height: c.height,
      css: c.getBoundingClientRect().width * devicePixelRatio,
      x: Number(c.dataset.x),
      y: Number(c.dataset.y),
    }));
    expect(Math.abs(canvas.width - canvas.css)).toBeLessThanOrEqual(1);
    // At 1080p and 4K the picture fills the 3:2 frame exactly: no letterbox at all.
    if (tvSize.scale !== 2) expect(canvas).toMatchObject({ x: 0, y: 0 });
    // The taller frame leaves "Singing now" inside the stage.
    const fits = await tv.evaluate(() => {
      const stage = document.querySelector("[data-testid=tv]")!.getBoundingClientRect();
      const singing = document
        .querySelector("[data-testid=tv-now-singing]")!
        .getBoundingClientRect();
      return singing.bottom <= stage.bottom - 1 && singing.right <= stage.right;
    });
    expect(fits).toBe(true);
    test.info().annotations.push({
      type: "layout",
      description: JSON.stringify({ ...canvas, scale: s.scale }),
    });
    await shot(tv, `tv-${tvSize.name}`);
    await context.close();
  });
}
