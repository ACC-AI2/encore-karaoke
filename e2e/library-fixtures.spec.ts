import { expect, test, type Page } from "@playwright/test";
import { silentAudio, silentMp3, silentWav, type MediaFixture } from "../src/lib/library/fixtures";

/**
 * The synthetic audio in src/lib/library/fixtures.ts, in a real Chromium
 * <audio> element: it loads, reports the expected duration, plays (after a
 * click, as on the TV) and fires `ended` about when it should. Runs on
 * about:blank, so it needs no app server.
 */

interface Played {
  canPlay: string;
  duration: number;
  elapsed: number;
  ended: boolean;
  error: number | null;
}

async function play(page: Page, fixture: MediaFixture): Promise<Played> {
  await page.goto("about:blank");
  await page.setContent(`<button id="go">play</button>`);
  await page.evaluate(
    ({ bytes, type }) => {
      const audio = document.createElement("audio");
      audio.id = "a";
      audio.preload = "auto";
      audio.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      document.body.append(audio);
      const w = window as unknown as Record<string, unknown>;
      w.__loaded = new Promise<void>((resolve, reject) => {
        audio.addEventListener("loadedmetadata", () => resolve(), { once: true });
        audio.addEventListener("error", () => reject(new Error(`error ${audio.error?.code}`)), {
          once: true,
        });
      });
      document.getElementById("go")!.addEventListener("click", () => {
        const started = performance.now();
        w.__ended = new Promise<number>((resolve) =>
          audio.addEventListener("ended", () => resolve(performance.now() - started), {
            once: true,
          }),
        );
        w.__playing = audio.play();
      });
    },
    { bytes: Array.from(fixture.bytes), type: fixture.type },
  );
  const canPlay = await page.evaluate((type) => new Audio().canPlayType(type), fixture.type);
  await page.evaluate(() => (window as unknown as { __loaded: Promise<void> }).__loaded);
  const duration = await page.evaluate(
    () => (document.getElementById("a") as HTMLAudioElement).duration,
  );
  await page.click("#go");
  await page.evaluate(() => (window as unknown as { __playing: Promise<void> }).__playing);
  const elapsed = await page.evaluate(
    () => (window as unknown as { __ended: Promise<number> }).__ended,
  );
  const state = await page.evaluate(() => {
    const a = document.getElementById("a") as HTMLAudioElement;
    return { ended: a.ended, error: a.error?.code ?? null };
  });
  return { canPlay, duration, elapsed: elapsed / 1000, ...state };
}

for (const [name, make] of [
  ["mp3", silentMp3],
  ["wav", silentWav],
] as const) {
  for (const seconds of [1, 3.5, 6]) {
    test(`silent ${name}, ${seconds} s: loads, has its duration, plays, ends`, async ({ page }) => {
      const fixture = make(seconds);
      const result = await play(page, fixture);
      test.info().annotations.push({ type: "result", description: JSON.stringify(result) });
      expect(result.canPlay).not.toBe("");
      expect(result.error).toBeNull();
      expect(Math.abs(result.duration - seconds)).toBeLessThan(0.2);
      expect(result.ended).toBe(true);
      // Played in real time, not skipped to the end.
      expect(result.elapsed).toBeGreaterThan(seconds - 0.3);
      expect(result.elapsed).toBeLessThan(seconds + 1.5);
    });
  }
}

test("silentAudio is the MP3", () => {
  expect(silentAudio(2).type).toBe("audio/mpeg");
});
