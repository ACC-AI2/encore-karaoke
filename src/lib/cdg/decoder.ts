/**
 * Our CD+G decoder. Browser and test code alike: it needs `ImageData` (jsdom
 * has none; src/test/setup.ts polyfills it). See src/lib/library/fixtures.ts
 * for the format in one paragraph.
 *
 * ## The model
 *
 *   - Video memory is 300 x 216 colour indexes (0-15), 50 x 18 tiles of 6 x 12.
 *   - The screen shows the 288 x 192 window at (6, 12), read from video memory
 *     shifted by the fine scroll offsets (h 0-5, v 0-11), and the border ring
 *     around it in one colour. Tiles drawn in the ring stay in memory (a scroll
 *     can bring them into view) but are never shown there.
 *   - Memory Preset fills all of memory and the border with a colour (and
 *     resets the fine offsets); Border Preset changes the border colour only.
 *   - Scroll Preset and Scroll Copy move memory by a tile (6 pixels across,
 *     12 down); Preset fills the strip that comes in with a colour, Copy wraps
 *     what leaves one edge in at the other. Both set the fine offsets.
 *   - The transparent colour (instruction 28) has alpha 0 wherever it is shown.
 *
 * ## Junk
 *
 * Command, instruction and data bytes are masked to 6 bits. A packet that
 * isn't CD+G, an unknown instruction, or a tile outside the 50 x 18 grid is
 * skipped silently: real discs are full of them.
 *
 * ## Time
 *
 * Packet `i` is due at `i / 300` s; `render(t)` has applied packets
 * 0..floor(300 t). Going backwards restores the nearest keyframe (a snapshot
 * taken every 10 s of stream on the way forward, about 70 KB each) and replays
 * at most 3,000 packets from there. Without them a worst-case five-minute song
 * took ~65 ms to replay from the start; see decoder.test.ts for the numbers.
 */

export const CDG_PACKET_BYTES = 24;
const PACKETS_PER_SECOND = 300;
/** A keyframe every 10 s of stream. */
const KEYFRAME_PACKETS = 3000;
const COMMAND = 0x09;
const MASK = 0x3f;
const DATA = 4; // data bytes start here

const WIDTH = 300;
const HEIGHT = 216;
const TILE_W = 6;
const TILE_H = 12;
const COLUMNS = 50;
const ROWS = 18;
const VIS_X = 6;
const VIS_Y = 12;
const VIS_W = 288;
const VIS_H = 192;

/** The whole screen and the visible window inside its border, in CD+G pixels. */
export const CDG_SCREEN = {
  width: WIDTH,
  height: HEIGHT,
  visible: { x: VIS_X, y: VIS_Y, width: VIS_W, height: VIS_H },
} as const;

/** 8-bit red, green, blue, alpha (alpha 0 or 255). */
export type Rgba = readonly [r: number, g: number, b: number, a: number];

export interface CdgFrame {
  /**
   * The full 300 x 216 screen. The same object is reused (and overwritten) by
   * every later `render`, so copy it to keep it.
   */
  image: ImageData;
  /** Did anything change since the previous `render`? The first render always counts as changed. */
  changed: boolean;
  /** The memory-preset (background) colour; alpha 0 when it is the transparent colour. */
  background: Rgba;
  /** The colour painted in the border ring. Use it for letterboxing. */
  border: Rgba;
}

export interface CdgDecoder {
  /** Length of the graphics stream (300 packets a second). */
  readonly durationSeconds: number;
  /**
   * The screen at `seconds` (an `<audio>` element's currentTime). Going
   * backwards replays the stream from the start, so it always gives the same
   * frame as a fresh decoder would. Negative or non-finite times count as 0.
   */
  render(seconds: number): CdgFrame;
}

export type CdgErrorCode =
  /** No bytes at all. */
  | "empty"
  /** Not a whole number of 24-byte packets. */
  | "bad_length"
  /** Not one CD+G packet in the whole stream: not a CDG file. */
  | "no_graphics"
  /** The decoder itself failed while drawing (a bug: it shouldn't happen). */
  | "render_failed";

export class CdgDecodeError extends Error {
  readonly name = "CdgDecodeError";
  constructor(
    readonly code: CdgErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

const INSTRUCTION = {
  memoryPreset: 1,
  borderPreset: 2,
  tileBlock: 6,
  scrollPreset: 20,
  scrollCopy: 24,
  transparentColour: 28,
  loadColoursLow: 30,
  loadColoursHigh: 31,
  tileBlockXor: 38,
} as const;

/** True when the platform stores a Uint32's low byte first (all browsers we target). */
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function packRgba(r: number, g: number, b: number, a: number): number {
  return LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

/** The machine's whole state at one packet. */
interface Keyframe {
  memory: Uint8Array;
  rgb: Uint8Array;
  border: number;
  background: number | null;
  key: number | null;
  hOffset: number;
  vOffset: number;
}

/**
 * The CD+G machine: video memory, colour table, border, offsets, key colour.
 * Applies packets and paints the 300 x 216 screen. Exported for tests.
 */
export class CdgMachine {
  /** Colour indexes, row-major 300 x 216. */
  memory = new Uint8Array(WIDTH * HEIGHT);
  private spare = new Uint8Array(WIDTH * HEIGHT);
  /** 4-bit RGB per colour, widened to 8 bits (x 17). */
  readonly rgb = new Uint8Array(16 * 3);
  border = 0;
  /** The last Memory Preset's colour; null before the first. */
  background: number | null = null;
  key: number | null = null;
  hOffset = 0;
  vOffset = 0;

  reset(): void {
    this.memory.fill(0);
    this.rgb.fill(0);
    this.border = 0;
    this.background = null;
    this.key = null;
    this.hOffset = 0;
    this.vOffset = 0;
  }

  /** Apply one 24-byte packet at `at` in `bytes`. Returns whether it did anything. */
  apply(bytes: Uint8Array, at: number): boolean {
    if ((bytes[at] & MASK) !== COMMAND) return false;
    const d = at + DATA;
    switch (bytes[at + 1] & MASK) {
      case INSTRUCTION.memoryPreset: {
        const colour = bytes[d] & 0x0f;
        this.memory.fill(colour);
        this.border = colour;
        this.background = colour;
        this.hOffset = 0;
        this.vOffset = 0;
        return true;
      }
      case INSTRUCTION.borderPreset:
        this.border = bytes[d] & 0x0f;
        return true;
      case INSTRUCTION.tileBlock:
        return this.tile(bytes, d, false);
      case INSTRUCTION.tileBlockXor:
        return this.tile(bytes, d, true);
      case INSTRUCTION.scrollPreset:
        this.scroll(bytes, d, false);
        return true;
      case INSTRUCTION.scrollCopy:
        this.scroll(bytes, d, true);
        return true;
      case INSTRUCTION.transparentColour:
        this.key = bytes[d] & 0x0f;
        return true;
      case INSTRUCTION.loadColoursLow:
        this.colours(bytes, d, 0);
        return true;
      case INSTRUCTION.loadColoursHigh:
        this.colours(bytes, d, 8);
        return true;
      default:
        return false; // unknown instruction: ignore
    }
  }

  private tile(bytes: Uint8Array, d: number, xor: boolean): boolean {
    const colour0 = bytes[d] & 0x0f;
    const colour1 = bytes[d + 1] & 0x0f;
    const row = bytes[d + 2] & 0x1f;
    const column = bytes[d + 3] & MASK;
    if (row >= ROWS || column >= COLUMNS) return false; // off the grid: ignore
    const memory = this.memory;
    let p = row * TILE_H * WIDTH + column * TILE_W;
    for (let y = 0; y < TILE_H; y++, p += WIDTH) {
      const bits = bytes[d + 4 + y] & MASK;
      for (let x = 0; x < TILE_W; x++) {
        const colour = (bits >> (5 - x)) & 1 ? colour1 : colour0;
        if (xor) memory[p + x] ^= colour;
        else memory[p + x] = colour;
      }
    }
    return true;
  }

  private scroll(bytes: Uint8Array, d: number, copy: boolean): void {
    const fill = bytes[d] & 0x0f;
    const h = bytes[d + 1] & MASK;
    const v = bytes[d + 2] & MASK;
    this.hOffset = Math.min(h & 0x07, TILE_W - 1);
    this.vOffset = Math.min(v & 0x0f, TILE_H - 1);
    const hCmd = (h & 0x30) >> 4;
    const vCmd = (v & 0x30) >> 4;
    // 1: right / down; 2: left / up. dx, dy: where each pixel moves.
    const dx = hCmd === 1 ? TILE_W : hCmd === 2 ? -TILE_W : 0;
    const dy = vCmd === 1 ? TILE_H : vCmd === 2 ? -TILE_H : 0;
    if (dx === 0 && dy === 0) return;
    const from = this.memory;
    const to = this.spare;
    if (dx === 0) {
      // Up or down only: rows stay contiguous, so it is one block move plus a strip.
      const shift = Math.abs(dy) * WIDTH;
      const size = WIDTH * HEIGHT;
      if (dy > 0) {
        to.set(from.subarray(0, size - shift), shift);
        if (copy) to.set(from.subarray(size - shift), 0);
        else to.fill(fill, 0, shift);
      } else {
        to.set(from.subarray(shift), 0);
        if (copy) to.set(from.subarray(0, shift), size - shift);
        else to.fill(fill, size - shift, size);
      }
      this.memory = to;
      this.spare = from;
      return;
    }
    // Row by row, as block copies: a tile scroll is a whole-row move plus a strip.
    for (let y = 0; y < HEIGHT; y++) {
      let sy = y - dy;
      if (copy) sy = (sy + HEIGHT) % HEIGHT;
      const out = y * WIDTH;
      if (sy < 0 || sy >= HEIGHT) {
        to.fill(fill, out, out + WIDTH); // Preset: a strip from outside the screen
        continue;
      }
      const src = sy * WIDTH;
      if (dx === 0) {
        to.set(from.subarray(src, src + WIDTH), out);
      } else if (dx > 0) {
        // Right: x comes from x - dx; the left strip comes from outside (or wraps).
        to.set(from.subarray(src, src + WIDTH - dx), out + dx);
        if (copy) to.set(from.subarray(src + WIDTH - dx, src + WIDTH), out);
        else to.fill(fill, out, out + dx);
      } else {
        const k = -dx;
        // Left: x comes from x + k; the right strip comes from outside (or wraps).
        to.set(from.subarray(src + k, src + WIDTH), out);
        if (copy) to.set(from.subarray(src, src + k), out + WIDTH - k);
        else to.fill(fill, out + WIDTH - k, out + WIDTH);
      }
    }
    this.memory = to;
    this.spare = from;
  }

  private colours(bytes: Uint8Array, d: number, first: number): void {
    for (let i = 0; i < 8; i++) {
      const hi = bytes[d + 2 * i] & MASK; // 00RRRRGG
      const lo = bytes[d + 2 * i + 1] & MASK; // 00GGBBBB
      const o = (first + i) * 3;
      this.rgb[o] = (hi >> 2) * 17;
      this.rgb[o + 1] = (((hi & 0x03) << 2) | (lo >> 4)) * 17;
      this.rgb[o + 2] = (lo & 0x0f) * 17;
    }
  }

  /** Paint the 300 x 216 screen into `out` (RGBA, 4 bytes a pixel). */
  paint(out: Uint8ClampedArray): void {
    const palette = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const o = i * 3;
      palette[i] = packRgba(
        this.rgb[o],
        this.rgb[o + 1],
        this.rgb[o + 2],
        i === this.key ? 0 : 255,
      );
    }
    const px = new Uint32Array(out.buffer, out.byteOffset, WIDTH * HEIGHT);
    const border = palette[this.border];
    px.fill(border);
    const memory = this.memory;
    for (let y = 0; y < VIS_H; y++) {
      const dst = (VIS_Y + y) * WIDTH + VIS_X;
      const src = (VIS_Y + y + this.vOffset) * WIDTH + VIS_X + this.hOffset;
      for (let x = 0; x < VIS_W; x++) px[dst + x] = palette[memory[src + x]];
    }
  }

  snapshot(): Keyframe {
    return {
      memory: this.memory.slice(),
      rgb: this.rgb.slice(),
      border: this.border,
      background: this.background,
      key: this.key,
      hOffset: this.hOffset,
      vOffset: this.vOffset,
    };
  }

  restore(k: Keyframe): void {
    this.memory.set(k.memory);
    this.rgb.set(k.rgb);
    this.border = k.border;
    this.background = k.background;
    this.key = k.key;
    this.hOffset = k.hOffset;
    this.vOffset = k.vOffset;
  }

  colour(index: number | null, keyed = true): Rgba {
    if (index === null) return [0, 0, 0, 255];
    const o = index * 3;
    return [this.rgb[o], this.rgb[o + 1], this.rgb[o + 2], keyed && index === this.key ? 0 : 255];
  }
}

function toBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof ArrayBuffer ? new Uint8Array(data) : data;
}

function validate(bytes: Uint8Array): void {
  if (bytes.byteLength === 0) throw new CdgDecodeError("empty", "the CDG file is empty");
  if (bytes.byteLength % CDG_PACKET_BYTES !== 0) {
    throw new CdgDecodeError(
      "bad_length",
      `the CDG file is ${bytes.byteLength} bytes, not a whole number of ${CDG_PACKET_BYTES}-byte packets`,
    );
  }
  for (let i = 0; i < bytes.byteLength; i += CDG_PACKET_BYTES) {
    if ((bytes[i] & MASK) === COMMAND) return;
  }
  throw new CdgDecodeError("no_graphics", "the file has no CD+G graphics packets");
}

/**
 * A decoder for one CDG stream. Throws `CdgDecodeError` for input that can't
 * be a CDG file. `render` never throws on any packet content; if it ever
 * fails anyway, that is `CdgDecodeError("render_failed")`.
 */
export function createCdgDecoder(data: ArrayBuffer | Uint8Array): CdgDecoder {
  const bytes = toBytes(data);
  validate(bytes);
  const packets = bytes.byteLength / CDG_PACKET_BYTES;
  const machine = new CdgMachine();
  const image = new ImageData(WIDTH, HEIGHT);
  /** The last packet applied; -1 before any. */
  let applied = -1;
  let dirty = true;
  /** keyframes[k]: the state with packets 0..k * 3000 - 1 applied (k >= 1). */
  const keyframes: Keyframe[] = [];

  return {
    durationSeconds: packets / PACKETS_PER_SECOND,
    render(seconds) {
      const time = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      try {
        const target = Math.min(Math.floor(time * PACKETS_PER_SECOND), packets - 1);
        if (target < applied) {
          const k = Math.min(Math.floor((target + 1) / KEYFRAME_PACKETS), keyframes.length - 1);
          if (k >= 1 && keyframes[k]) {
            machine.restore(keyframes[k]);
            applied = k * KEYFRAME_PACKETS - 1;
          } else {
            machine.reset();
            applied = -1;
          }
          dirty = true;
        }
        while (applied < target) {
          applied += 1;
          if (machine.apply(bytes, applied * CDG_PACKET_BYTES)) dirty = true;
          const next = applied + 1;
          if (next % KEYFRAME_PACKETS === 0 && !keyframes[next / KEYFRAME_PACKETS]) {
            keyframes[next / KEYFRAME_PACKETS] = machine.snapshot();
          }
        }
        const changed = dirty;
        if (dirty) {
          machine.paint(image.data);
          dirty = false;
        }
        return {
          image,
          changed,
          background: machine.colour(machine.background),
          border: machine.colour(machine.border),
        };
      } catch (cause) {
        throw new CdgDecodeError("render_failed", `the CDG decoder failed at ${time}s`, { cause });
      }
    },
  };
}
