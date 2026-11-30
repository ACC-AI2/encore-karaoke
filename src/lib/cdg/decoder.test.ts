import { describe, expect, test, vi } from "vitest";
import {
  CDG_FIXTURE_LAYOUT,
  CDG_TILE_HEIGHT,
  CDG_TILE_WIDTH,
  DIGIT_GLYPHS,
  FIXTURE_PALETTE,
  borderPreset,
  cdgFixture,
  cdgPacket,
  cdgRgb,
  cdgStream,
  emptyPacket,
  loadColourTable,
  loadPalette,
  memoryPreset,
  scrollCopy,
  scrollPreset,
  solidTile,
  tileBlock,
  transparentColour,
  type Rgb4,
} from "../library/fixtures";
import { CDG_SCREEN, CdgDecodeError, createCdgDecoder, type Rgba } from "./decoder";

/** One pixel of the 300 x 216 screen. */
function pixel(image: ImageData, x: number, y: number): Rgba {
  const i = (y * CDG_SCREEN.width + x) * 4;
  const d = image.data;
  return [d[i], d[i + 1], d[i + 2], d[i + 3]];
}

/** The centre pixel of tile (row, column). */
function tilePixel(image: ImageData, row: number, column: number): Rgba {
  return pixel(
    image,
    column * CDG_TILE_WIDTH + CDG_TILE_WIDTH / 2,
    row * CDG_TILE_HEIGHT + CDG_TILE_HEIGHT / 2,
  );
}

const opaque = (c: Rgb4): Rgba => [...cdgRgb(c), 255];
const colour = (index: number) => opaque(FIXTURE_PALETTE[index]);

/** The palette, a cleared screen in colour 0 and a border in colour 5, then `packets`. */
function stream(...packets: Uint8Array[]) {
  return cdgStream(
    [...loadPalette(FIXTURE_PALETTE), memoryPreset(0), borderPreset(5), ...packets],
    300,
  );
}

/** Which digit the screen shows at `at`, read one pixel per glyph tile. */
function readDigit(image: ImageData, at: { row: number; column: number }): number | null {
  const { ink, digitRows, digitColumns } = CDG_FIXTURE_LAYOUT;
  const inkRgba = colour(ink).join();
  const bits: string[] = [];
  for (let r = 0; r < digitRows; r++) {
    let line = "";
    for (let c = 0; c < digitColumns; c++) {
      line += tilePixel(image, at.row + r, at.column + c).join() === inkRgba ? "1" : "0";
    }
    bits.push(line);
  }
  const found = DIGIT_GLYPHS.findIndex((g) => g.join() === bits.join());
  return found === -1 ? null : found;
}

describe("createCdgDecoder: input", () => {
  test("refuses an empty file", () => {
    expect(() => createCdgDecoder(new ArrayBuffer(0))).toThrow(
      expect.objectContaining({ name: "CdgDecodeError", code: "empty" }),
    );
  });

  test("refuses a length that isn't whole packets", () => {
    const err = (() => {
      try {
        createCdgDecoder(new Uint8Array(24 * 3 + 5));
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(CdgDecodeError);
    expect((err as CdgDecodeError).code).toBe("bad_length");
  });

  test("refuses a stream with no CD+G packets at all", () => {
    expect(() => createCdgDecoder(cdgStream([emptyPacket(), emptyPacket()]))).toThrow(
      expect.objectContaining({ code: "no_graphics" }),
    );
  });

  test("accepts a Uint8Array view into a bigger buffer", () => {
    const bytes = cdgFixture(2);
    const padded = new Uint8Array(bytes.length + 48);
    padded.set(bytes, 24);
    const decoder = createCdgDecoder(padded.subarray(24, 24 + bytes.length));
    expect(decoder.durationSeconds).toBe(2);
    expect(readDigit(decoder.render(1.5).image, CDG_FIXTURE_LAYOUT.units)).toBe(1);
  });
});

describe("createCdgDecoder: the fixture", () => {
  const fixture = cdgFixture(12);
  const { tens, units } = CDG_FIXTURE_LAYOUT;

  test("shows the seconds counter as laid out in CDG_FIXTURE_LAYOUT", () => {
    const decoder = createCdgDecoder(fixture);
    expect(decoder.durationSeconds).toBe(12);
    const at3 = decoder.render(3.5);
    expect([readDigit(at3.image, tens), readDigit(at3.image, units)]).toEqual([0, 3]);
    const snapshot3 = at3.image.data.slice();
    const at7 = decoder.render(7.5);
    expect([readDigit(at7.image, tens), readDigit(at7.image, units)]).toEqual([0, 7]);
    expect(at7.image.data).not.toEqual(snapshot3);
    const at11 = decoder.render(11.3);
    expect([readDigit(at11.image, tens), readDigit(at11.image, units)]).toEqual([1, 1]);
  });

  test("reports background and border colours", () => {
    const frame = createCdgDecoder(fixture).render(1);
    expect(frame.background).toEqual(colour(CDG_FIXTURE_LAYOUT.background));
    expect(frame.border).toEqual(colour(CDG_FIXTURE_LAYOUT.border));
    // The border ring really is the border colour; the visible area the background.
    expect(pixel(frame.image, 299, 215)).toEqual(colour(CDG_FIXTURE_LAYOUT.border));
    expect(pixel(frame.image, 7, 13)).toEqual(colour(CDG_FIXTURE_LAYOUT.background));
  });

  test("progress tiles accumulate, one per second", () => {
    const { progress } = CDG_FIXTURE_LAYOUT;
    const image = createCdgDecoder(fixture).render(4.5).image;
    for (let s = 0; s <= 4; s++) {
      expect(tilePixel(image, progress.row, progress.firstColumn + s)).toEqual(
        colour(progress.colours[0]),
      );
    }
    expect(tilePixel(image, progress.row, progress.firstColumn + 5)).toEqual(colour(0));
  });

  test("going backwards gives the same frame as a fresh decoder", () => {
    const decoder = createCdgDecoder(fixture);
    decoder.render(9.5);
    const back = decoder.render(3.5);
    expect(back.changed).toBe(true);
    const fresh = createCdgDecoder(fixture).render(3.5);
    expect(back.image.data).toEqual(fresh.image.data);
    expect(back.background).toEqual(fresh.background);
    expect(back.border).toEqual(fresh.border);
  });

  test("changed is true on the first render and only when packets did something", () => {
    const decoder = createCdgDecoder(fixture);
    expect(decoder.render(0.5).changed).toBe(true);
    // 0.5 s to 0.9 s: only empty packets.
    expect(decoder.render(0.9).changed).toBe(false);
    expect(decoder.render(0.9).changed).toBe(false);
    expect(decoder.render(1.1).changed).toBe(true);
  });

  test("the first render counts as changed even when the stream opens with empty packets", () => {
    const decoder = createCdgDecoder(cdgStream([emptyPacket(), emptyPacket(), memoryPreset(2)]));
    expect(decoder.render(0).changed).toBe(true);
  });

  test("negative and non-finite times render as 0", () => {
    const decoder = createCdgDecoder(fixture);
    expect(() => decoder.render(-1)).not.toThrow();
    expect(() => decoder.render(Number.NaN)).not.toThrow();
    decoder.render(5.5);
    const negative = decoder.render(-3).image.data.slice();
    expect(negative).toEqual(createCdgDecoder(fixture).render(0).image.data);
  });

  test("XOR tiles: the fixture's blink tile alternates every second", () => {
    const { xor, background } = CDG_FIXTURE_LAYOUT;
    const decoder = createCdgDecoder(fixture);
    // Row 0 of the checkerboard is 101010: pixel 0 is set, pixel 1 is not.
    const set = { x: xor.column * CDG_TILE_WIDTH, y: xor.row * CDG_TILE_HEIGHT };
    for (const [t, expected] of [
      [2.5, xor.colour],
      [3.5, background],
      [4.5, xor.colour],
    ] as const) {
      const image = decoder.render(t).image;
      expect(pixel(image, set.x, set.y), `set pixel at ${t}s`).toEqual(colour(expected));
      expect(pixel(image, set.x + 1, set.y), `clear pixel at ${t}s`).toEqual(colour(background));
    }
  });
});

describe("createCdgDecoder: instructions", () => {
  test("XOR combines colour indexes, not RGB", () => {
    // Colour 1 XOR colour 6 = colour 7.
    const xorTile = (c: number) => ({
      colour0: 0,
      colour1: c,
      row: 5,
      column: 10,
      pixels: Array(12).fill(0x3f),
      xor: true,
    });
    const image = createCdgDecoder(stream(solidTile(5, 10, 1), tileBlock(xorTile(6)))).render(
      1,
    ).image;
    expect(tilePixel(image, 5, 10)).toEqual(colour(1 ^ 6));
  });

  test("Scroll Preset moves the screen by a tile and fills the uncovered strip", () => {
    // Right by 6 pixels: the tile at column 10 is now at column 11.
    const right = createCdgDecoder(
      stream(solidTile(5, 10, 1), scrollPreset({ colour: 3, horizontal: 1 })),
    ).render(1).image;
    expect(tilePixel(right, 5, 11)).toEqual(colour(1));
    expect(tilePixel(right, 5, 10)).toEqual(colour(0));
    // Up by 12: row 5 is now row 4; the strip scrolled in at the bottom (row 17, the border ring)
    // is the fill colour; row 16 came from the old row 17.
    const up = createCdgDecoder(
      stream(solidTile(5, 10, 1), scrollPreset({ colour: 3, vertical: 2 })),
    ).render(1).image;
    expect(tilePixel(up, 4, 10)).toEqual(colour(1));
    expect(tilePixel(up, 5, 10)).toEqual(colour(0));
  });

  test("Scroll Preset's fill colour appears once the border is scrolled into view", () => {
    // Left by 6, twice: the strip filled at the right edge reaches visible column 48.
    const image = createCdgDecoder(
      stream(
        scrollPreset({ colour: 3, horizontal: 2 }),
        scrollPreset({ colour: 3, horizontal: 2 }),
      ),
    ).render(1).image;
    expect(tilePixel(image, 5, 48)).toEqual(colour(3));
    expect(tilePixel(image, 5, 47)).toEqual(colour(0));
  });

  // cdgraphics 7.0.0 lost these (its getPixel used `x > 0 && y > 0`).
  test("Scroll Preset keeps pixel column 0 as it scrolls in", () => {
    const image = createCdgDecoder(
      stream(solidTile(5, 0, 1), scrollPreset({ colour: 3, horizontal: 1 })),
    ).render(1).image;
    // The tile was at x 0-5 (in the border ring), so after scrolling right it covers x 6-11.
    for (let x = 6; x < 12; x++) expect(pixel(image, x, 66)).toEqual(colour(1));
    expect(pixel(image, 12, 66)).toEqual(colour(0));
  });

  test("Scroll Preset keeps pixel row 0 as it scrolls in, and fills the top strip", () => {
    const decoder = createCdgDecoder(
      stream(
        solidTile(0, 5, 1),
        scrollPreset({ colour: 3, vertical: 1 }),
        // Down once more: the strip filled with 3 by the first scroll comes into view.
        scrollPreset({ colour: 3, vertical: 1 }),
      ),
    );
    const image = decoder.render(1).image;
    // The tile was at y 0-11; two scrolls down put it at y 24-35.
    for (let y = 24; y < 36; y++) expect(pixel(image, 33, y)).toEqual(colour(1));
    for (let y = 12; y < 24; y++) expect(pixel(image, 33, y)).toEqual(colour(3));
  });

  test("Scroll Copy wraps what leaves one edge in at the other", () => {
    // Column 1 left by 6 three times: 0, then 49 (wrapped), then 48.
    const image = createCdgDecoder(
      stream(
        solidTile(5, 1, 1),
        scrollCopy({ horizontal: 2 }),
        scrollCopy({ horizontal: 2 }),
        scrollCopy({ horizontal: 2 }),
      ),
    ).render(1).image;
    expect(tilePixel(image, 5, 48)).toEqual(colour(1));
    expect(tilePixel(image, 5, 1)).toEqual(colour(0));
  });

  test("Scroll Copy wraps vertically too", () => {
    // Row 1 up by 12 twice: 0, then 17 (wrapped); down by 12 from 16 to 17 and back is symmetric.
    const image = createCdgDecoder(
      stream(
        solidTile(1, 10, 1),
        scrollCopy({ vertical: 2 }),
        scrollCopy({ vertical: 2 }),
        scrollCopy({ vertical: 2 }),
      ),
    ).render(1).image;
    expect(tilePixel(image, 16, 10)).toEqual(colour(1));
  });

  test("fine scroll offsets shift the picture by whole pixels", () => {
    // hOffset 3: what was at x shows at x - 3. The tile at column 10 spans x 60-65.
    const image = createCdgDecoder(
      stream(solidTile(5, 10, 1), scrollPreset({ colour: 0, hOffset: 3 })),
    ).render(1).image;
    expect(pixel(image, 56, 66)).toEqual(colour(0));
    expect(pixel(image, 57, 66)).toEqual(colour(1));
    expect(pixel(image, 62, 66)).toEqual(colour(1));
    expect(pixel(image, 63, 66)).toEqual(colour(0));
  });

  // cdgraphics 7.0.0 threw a TypeError here (it read past its pixel array).
  test("a fine offset right after a Memory Preset renders, with the preset's border", () => {
    const decoder = createCdgDecoder(
      cdgStream([
        ...loadPalette(FIXTURE_PALETTE),
        memoryPreset(6),
        solidTile(5, 10, 1),
        scrollPreset({ colour: 0, hOffset: 3, vOffset: 5 }),
      ]),
    );
    const frame = decoder.render(1);
    expect(frame.border).toEqual(colour(6));
    expect(frame.background).toEqual(colour(6));
    expect(pixel(frame.image, 0, 0)).toEqual(colour(6));
    expect(pixel(frame.image, 299, 215)).toEqual(colour(6));
    // The tile (x 60-65, y 60-71) shows 3 left and 5 up.
    expect(pixel(frame.image, 57, 55)).toEqual(colour(1));
    expect(pixel(frame.image, 56, 55)).toEqual(colour(6));
    expect(pixel(frame.image, 57, 54)).toEqual(colour(6));
    expect(pixel(frame.image, 62, 66)).toEqual(colour(1));
    expect(pixel(frame.image, 63, 66)).toEqual(colour(6));
  });

  test("the largest fine offsets (5, 11) stay inside memory", () => {
    // Offsets beyond 5 and 11 fit in the 3- and 4-bit fields; write them by hand.
    const scroll = scrollPreset({ colour: 0 });
    scroll[5] = 7;
    scroll[6] = 15;
    const decoder = createCdgDecoder(stream(solidTile(17, 49, 1), scroll));
    const image = decoder.render(1).image;
    // Offsets clamp to 5 and 11: the bottom-right visible pixel shows memory (298, 214), in that tile.
    expect(pixel(image, 293, 203)).toEqual(colour(1));
  });

  test("tiles drawn in the border ring are not shown there", () => {
    const image = createCdgDecoder(stream(solidTile(0, 0, 1), solidTile(17, 49, 1))).render(
      1,
    ).image;
    expect(pixel(image, 3, 6)).toEqual(colour(5));
    expect(pixel(image, 297, 210)).toEqual(colour(5));
  });

  test("the transparent colour has alpha 0, and the background reports it", () => {
    const frame = createCdgDecoder(stream(solidTile(5, 10, 1), transparentColour(0))).render(1);
    expect(frame.background).toEqual([...cdgRgb(FIXTURE_PALETTE[0]), 0]);
    expect(tilePixel(frame.image, 5, 11)[3]).toBe(0);
    expect(tilePixel(frame.image, 5, 10)).toEqual(colour(1));
    // The border (colour 5) stays opaque.
    expect(frame.border[3]).toBe(255);
  });

  test("a colour table change repaints existing pixels in the new colour", () => {
    const red: Rgb4 = [15, 0, 0];
    const changedLow = [...FIXTURE_PALETTE.slice(0, 8)];
    changedLow[1] = red;
    const bytes = cdgStream(
      [
        ...loadPalette(FIXTURE_PALETTE),
        memoryPreset(0),
        borderPreset(5),
        solidTile(5, 10, 1),
        // Half a second later (packet 150) ink turns red.
        ...Array.from({ length: 146 }, emptyPacket),
        loadColourTable("low", changedLow),
      ],
      300,
    );
    const decoder = createCdgDecoder(bytes);
    expect(tilePixel(decoder.render(0.4).image, 5, 10)).toEqual(colour(1));
    const after = decoder.render(0.6);
    expect(after.changed).toBe(true);
    expect(tilePixel(after.image, 5, 10)).toEqual(opaque(red));
    // High half: colours 8-15.
    const high = createCdgDecoder(
      stream(
        solidTile(5, 10, 15),
        loadColourTable("high", [...FIXTURE_PALETTE.slice(8, 15), [0, 15, 0]]),
      ),
    ).render(1);
    expect(tilePixel(high.image, 5, 10)).toEqual(opaque([0, 15, 0]));
  });

  test("Border Preset changes the border colour the frame reports", () => {
    const frame = createCdgDecoder(stream(borderPreset(6))).render(1);
    expect(frame.border).toEqual(colour(6));
    expect(frame.background).toEqual(colour(0));
  });
});

/** Index of the first differing byte, or -1 (toEqual is slow on 259,200 bytes). */
function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) return 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Packets of random bytes, mostly CD+G with known instructions, junk in every byte. */
function junkStream(seed: number, packets: number): Uint8Array {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const known = [1, 2, 6, 20, 24, 28, 30, 31, 38];
  const out = new Uint8Array(packets * 24);
  for (let i = 0; i < packets; i++) {
    for (let b = 0; b < 24; b++) out[i * 24 + b] = int(256);
    out[i * 24] = r() < 0.85 ? 0x09 | (int(4) << 6) : int(256);
    const ins = r() < 0.15 ? int(256) : known[int(known.length)] | (int(4) << 6);
    out[i * 24 + 1] = (ins & 0x3f) === 1 && r() < 0.8 ? 6 : ins; // keep presets rare
  }
  return out;
}

describe("createCdgDecoder: junk and masking", () => {
  test("random junk never throws and never logs", () => {
    const quiet = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    for (let seed = 1; seed <= 60; seed++) {
      const decoder = createCdgDecoder(junkStream(seed, 900));
      for (const t of [0.5, 1.7, 2.99, 0.2, 3]) expect(() => decoder.render(t)).not.toThrow();
    }
    expect(quiet).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    quiet.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  test("on random streams, any time gives the same frame as a fresh decoder", () => {
    for (let seed = 100; seed < 130; seed++) {
      const bytes = junkStream(seed, 900);
      const r = rng(seed);
      const decoder = createCdgDecoder(bytes);
      for (let i = 0; i < 8; i++) {
        const t = r() * 3;
        const frame = decoder.render(t);
        const fresh = createCdgDecoder(bytes).render(t);
        expect(firstDifference(frame.image.data, fresh.image.data), `seed ${seed} t ${t}`).toBe(-1);
        expect(frame.border).toEqual(fresh.border);
        expect(frame.background).toEqual(fresh.background);
      }
    }
  }, 30_000);

  test("seeking across keyframes (every 10 s) gives the same frame as a fresh decoder", () => {
    // 45 s of junk: keyframes at 10, 20, 30 and 40 s.
    const bytes = junkStream(7, 45 * 300);
    const decoder = createCdgDecoder(bytes);
    decoder.render(44.9); // forward through every keyframe
    const r = rng(7);
    const times = [
      9.99,
      10,
      10.004,
      19.996,
      20.5,
      33.3,
      5,
      40,
      39.999,
      44.9,
      0,
      30.0034,
      ...Array.from({ length: 10 }, () => r() * 45),
    ];
    for (const t of times) {
      const frame = decoder.render(t);
      const fresh = createCdgDecoder(bytes).render(t);
      expect(firstDifference(frame.image.data, fresh.image.data), `t ${t}`).toBe(-1);
      expect(frame.border).toEqual(fresh.border);
      expect(frame.background).toEqual(fresh.background);
    }
  }, 30_000);

  test("unknown instructions, other subcode modes and off-grid tiles change nothing", () => {
    const junk = [
      cdgPacket(5, [1, 1, 1]), // unknown instruction
      cdgPacket(63, Array(16).fill(63)),
      Object.assign(solidTile(5, 10, 3), { 0: 0x08 }), // not CD+G (command 8)
      tileBlock({ colour0: 3, colour1: 3, row: 17, column: 49, pixels: Array(12).fill(63) }),
    ];
    // Off-grid: row 18-31 and column 50-63 fit in the masked bytes but not on screen.
    const offGrid = solidTile(5, 10, 3);
    offGrid[6] = 20;
    const offGridColumn = solidTile(5, 10, 3);
    offGridColumn[7] = 55;
    const decoder = createCdgDecoder(
      cdgStream([...loadPalette(FIXTURE_PALETTE), memoryPreset(0), borderPreset(5)], 300),
    );
    const before = decoder.render(0.1).image.data.slice();
    const withJunk = createCdgDecoder(
      cdgStream(
        [
          ...loadPalette(FIXTURE_PALETTE),
          memoryPreset(0),
          borderPreset(5),
          ...junk.slice(0, 3),
          offGrid,
          offGridColumn,
        ],
        300,
      ),
    );
    expect(withJunk.render(0.1).image.data).toEqual(before);
    // The changed flag ignores junk too.
    const quiet = createCdgDecoder(
      cdgStream([memoryPreset(0), ...Array.from({ length: 10 }, emptyPacket), junk[0], offGrid]),
    );
    quiet.render(0);
    expect(quiet.render(1).changed).toBe(false);
  });

  test("command, instruction and data bytes are read as 6 bits", () => {
    const masked = solidTile(5, 10, 1);
    masked[0] |= 0xc0; // P and Q channel bits
    masked[1] |= 0x80;
    masked[4] |= 0x40; // colour 1 with junk above bit 5
    masked[5] |= 0x40;
    masked[6] |= 0x40 | 0x20; // row 5: bit 5 is masked by the row's 5-bit field
    masked[7] |= 0xc0;
    const preset = memoryPreset(2);
    preset[4] |= 0x30; // colour 2 + junk in bits 4-5: the colour is the low 4 bits
    const image = createCdgDecoder(
      cdgStream([...loadPalette(FIXTURE_PALETTE), preset, borderPreset(5), masked]),
    ).render(1).image;
    expect(tilePixel(image, 5, 10)).toEqual(colour(1));
    expect(tilePixel(image, 5, 11)).toEqual(colour(2));
  });
});

/**
 * A worst-case five-minute song: a tile in every one of the 90,000 packets
 * (real discs leave most packets empty), a Scroll Copy four times a second
 * and a colour change every ten seconds.
 */
function denseSong(seconds: number): Uint8Array {
  const r = rng(42);
  const int = (n: number) => Math.floor(r() * n);
  const packets: Uint8Array[] = [...loadPalette(FIXTURE_PALETTE), memoryPreset(0), borderPreset(5)];
  for (let i = packets.length; i < seconds * 300; i++) {
    if (i % 75 === 0)
      packets.push(scrollCopy({ horizontal: 2, vertical: (i / 75) % 3 === 0 ? 2 : 0 }));
    else if (i % 3000 === 0) packets.push(...loadPalette(FIXTURE_PALETTE).slice(0, 1));
    else
      packets.push(
        tileBlock({
          colour0: int(16),
          colour1: int(16),
          row: int(18),
          column: int(50),
          pixels: Array.from({ length: 12 }, () => int(64)),
          xor: r() < 0.3,
        }),
      );
  }
  return cdgStream(packets);
}

describe("createCdgDecoder: speed", () => {
  // Its own ceilings are inside (below); the harness timeout only has to survive a busy
  // machine, where the whole run can take several times longer.
  test(
    "a five-minute song: full decode, seeks back, and 60 fps playback",
    { timeout: 30_000 },
    () => {
      const bytes = denseSong(300);
      expect(bytes.length / 24).toBe(90_000);
      const ms = (fn: () => void) => {
        const t0 = performance.now();
        fn();
        return performance.now() - t0;
      };
      const decoder = createCdgDecoder(bytes);
      // Warm up the JIT the way a song does.
      createCdgDecoder(bytes).render(300);
      const full = ms(() => decoder.render(299.99));
      // Seeking back a moment: from the keyframe at 290 s, at most 3,000 packets.
      const seekBack = ms(() => decoder.render(299.5));
      // The worst seek: to just before a keyframe (2,999 packets from the one before).
      const worstSeek = ms(() => decoder.render(289.996));
      // Back to the start (restart): no replay at all.
      const restart = ms(() => decoder.render(0));
      // Playback: every 1/60 s for a minute, each render applying ~5 packets and repainting.
      const play = createCdgDecoder(bytes);
      const frames: number[] = [];
      play.render(120); // reach the starting point first: that is a decode, not a frame
      for (let t = 120 + 1 / 60; t < 180; t += 1 / 60) frames.push(ms(() => play.render(t)));
      frames.sort((a, b) => a - b);
      const mean = frames.reduce((a, b) => a + b, 0) / frames.length;
      const p99 = frames[Math.floor(frames.length * 0.99)];
      const timings = {
        fullDecodeMs: +full.toFixed(2),
        seekBackMs: +seekBack.toFixed(2),
        worstSeekMs: +worstSeek.toFixed(2),
        restartMs: +restart.toFixed(2),
        frameMeanMs: +mean.toFixed(3),
        frameP99Ms: +p99.toFixed(3),
        frameMaxMs: +frames[frames.length - 1].toFixed(3),
      };
      console.info("CDG_TIMINGS", JSON.stringify(timings));
      // A ceiling, not a benchmark: a loaded test run can be several times slower
      // than these numbers in the log. What must hold anywhere: a seek back costs a
      // small fraction of a full decode (the keyframes), and a frame stays far
      // under a 60 fps budget (16.7 ms).
      expect(full).toBeLessThan(2000);
      expect(seekBack).toBeLessThan(full / 5);
      expect(worstSeek).toBeLessThan(full / 5);
      expect(mean).toBeLessThan(4);
    },
  );
});
