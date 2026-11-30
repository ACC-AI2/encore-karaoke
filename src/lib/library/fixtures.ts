/**
 * Synthetic MP3+CDG media for tests and the in-browser mock: a CD+G graphics
 * stream that draws a seconds counter, and silent audio of a given length.
 * Pure Uint8Array code (no Node APIs, no DOM), so it runs in the browser mock,
 * in vitest and in Playwright alike. Nothing here is taken from a real disc.
 *
 * ## CD+G in one paragraph
 *
 * A CD+G stream is a run of 24-byte subcode packets, 300 per second (75 CD
 * sectors of 4 packets). Byte 0 is the command, byte 1 the instruction (both
 * masked with 0x3F; command 0x09 is CD+G, anything else is ignored), bytes 2-3
 * and 20-23 are parity (ignored by players, zero here), and bytes 4-19 are the
 * 16 data bytes, of which only the low 6 bits are used. Packet `i` is due at
 * `i / 300` seconds.
 *
 * ## Display geometry
 *
 *   - The screen is 300 x 216 pixels: 50 columns x 18 rows of 6 x 12 tiles.
 *   - The outer ring of tiles is the border: 6 pixels left and right (column 0
 *     and 49), 12 pixels top and bottom (row 0 and 17). It shows the border
 *     colour; tile blocks drawn there are not visible.
 *   - The visible area is 288 x 192 pixels: columns 1-48, rows 1-16, starting
 *     at pixel (6, 12).
 *   - Each pixel is a 4-bit index into a 16-colour table of 12-bit RGB
 *     (4 bits per channel; `cdgRgb` widens it to 8 bits by multiplying by 17).
 *
 * ## What `cdgFixture` draws (see `CDG_FIXTURE_LAYOUT`)
 *
 *   - Packet 0-3: low and high colour tables (30, 31), memory preset to the
 *     background colour (1), border preset (2).
 *   - Every second `s`, starting at packet `s * 300` (after the header in
 *     second 0), within the first quarter second:
 *       - the number `s % 100` as two big 5 x 7-tile digits (each glyph pixel
 *         is one solid tile, 30 x 84 screen pixels per digit), centred;
 *       - one more progress tile on row 14, column `1 + s % 48` (yellow on the
 *         first lap, green on the next, and so on);
 *       - an XOR tile block (38) at row 2, column 46: a checkerboard XORed with
 *         colour 7, so that tile's set pixels are grey in even seconds and
 *         background in odd ones.
 *   - The rest is empty packets, to exactly `seconds * 300`.
 *
 * So at time `t` (whole seconds `s = floor(t)`, sampled after `s + 0.26`) the
 * screen shows the digits of `s % 100`: a test can tell second 3 from second 7
 * by sampling one pixel per glyph tile.
 *
 * ## Audio
 *
 * `silentMp3` is MPEG-1 Layer III, 48 kHz mono, 32 kbit/s CBR: 96-byte frames of
 * 1152 samples (24 ms each) whose side information and main data are all zero,
 * which decodes as silence. No ID3 or Xing/Info header, so a duration reader
 * must use frame count (or size / bitrate). `silentWav` is 8 kHz mono 8-bit PCM.
 * `silentAudio` is the MP3, checked in Playwright's Chromium
 * (e2e/library-fixtures.spec.ts): it loads, reports its duration, plays, ends.
 */

// ---------------------------------------------------------------------------
// Geometry and constants

/** Bytes over a plain ArrayBuffer, so they can go straight into a Blob or a Response. */
export type Bytes = Uint8Array<ArrayBuffer>;

export const CDG_PACKET_SIZE = 24;
export const CDG_PACKETS_PER_SECOND = 300;
export const CDG_DATA_OFFSET = 4;
export const CDG_DATA_SIZE = 16;
/** The CD+G command byte (after masking with 0x3F). */
export const CDG_COMMAND = 0x09;
export const CDG_MASK = 0x3f;

export const CDG_WIDTH = 300;
export const CDG_HEIGHT = 216;
export const CDG_TILE_WIDTH = 6;
export const CDG_TILE_HEIGHT = 12;
export const CDG_COLUMNS = 50;
export const CDG_ROWS = 18;
/** Border thickness: one tile on each side. */
export const CDG_BORDER_X = 6;
export const CDG_BORDER_Y = 12;
export const CDG_VISIBLE_WIDTH = 288;
export const CDG_VISIBLE_HEIGHT = 192;

export const CDG_INSTRUCTION = {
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

/** A colour-table entry: red, green, blue, 0-15 each. */
export type Rgb4 = readonly [r: number, g: number, b: number];

/** The fixture's 16 colours. Index 0 is the background, 5 the border. */
export const FIXTURE_PALETTE: readonly Rgb4[] = [
  [0, 0, 4], // 0 background, dark blue
  [15, 15, 15], // 1 ink (digits), white
  [15, 13, 0], // 2 progress, first lap, yellow
  [15, 2, 2], // 3 red
  [2, 13, 4], // 4 progress, second lap, green
  [6, 2, 10], // 5 border, purple
  [0, 12, 14], // 6 cyan
  [8, 8, 8], // 7 XOR blink, grey
  [1, 1, 1],
  [3, 3, 3],
  [5, 5, 5],
  [7, 7, 7],
  [9, 9, 9],
  [11, 11, 11],
  [13, 13, 13],
  [14, 6, 0], // 15 orange
];

/** 12-bit colour to 8-bit RGB, as a player paints it. */
export function cdgRgb([r, g, b]: Rgb4): [number, number, number] {
  return [r * 17, g * 17, b * 17];
}

/** 5 x 7 glyphs for 0-9, one string per row, "1" = ink. */
export const DIGIT_GLYPHS: readonly (readonly string[])[] = [
  ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
];

/** Where `cdgFixture` draws, in tiles (row, column) and colour indexes. */
export const CDG_FIXTURE_LAYOUT = {
  background: 0,
  ink: 1,
  border: 5,
  digitRows: 7,
  digitColumns: 5,
  /** Top-left tile of the tens digit and of the units digit. */
  tens: { row: 5, column: 19 },
  units: { row: 5, column: 25 },
  progress: { row: 14, firstColumn: 1, length: 48, colours: [2, 4] as const },
  xor: { row: 2, column: 46, colour: 7, pixels: checkerboard() },
  /** Each second's drawing is done within this many packets of the second's start (76: 0.25 s). */
  drawWithinPackets: 76,
} as const;

function checkerboard(): readonly number[] {
  return Array.from({ length: CDG_TILE_HEIGHT }, (_, i) => (i % 2 === 0 ? 0b101010 : 0b010101));
}

// ---------------------------------------------------------------------------
// Packet builders (also used by decoder tests)

function check(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer 0-${max}, got ${value}`);
  }
  return value;
}

/**
 * One CD+G packet: command 0x09, `instruction`, up to 16 data bytes (each 0-63;
 * the rest zero), parity zero.
 */
export function cdgPacket(instruction: number, data: ArrayLike<number> = []): Bytes {
  check("instruction", instruction, CDG_MASK);
  if (data.length > CDG_DATA_SIZE) throw new RangeError("a packet has 16 data bytes");
  const packet = new Uint8Array(CDG_PACKET_SIZE);
  packet[0] = CDG_COMMAND;
  packet[1] = instruction;
  for (let i = 0; i < data.length; i++) packet[CDG_DATA_OFFSET + i] = check("data", data[i], 63);
  return packet;
}

/** A packet with command 0: players skip it (the padding between drawings). */
export function emptyPacket(): Bytes {
  return new Uint8Array(CDG_PACKET_SIZE);
}

/** Fill the whole screen (border included) with `colour`. Discs repeat it with `repeat` 0-15. */
export function memoryPreset(colour: number, repeat = 0): Bytes {
  return cdgPacket(CDG_INSTRUCTION.memoryPreset, [
    check("colour", colour, 15),
    check("repeat", repeat, 15),
  ]);
}

/** Fill the border with `colour`. */
export function borderPreset(colour: number): Bytes {
  return cdgPacket(CDG_INSTRUCTION.borderPreset, [check("colour", colour, 15)]);
}

/**
 * Load eight colour-table entries: "low" is colours 0-7 (instruction 30), "high"
 * 8-15 (31). Each entry is two bytes: 00RRRRGG, 00GGBBBB.
 */
export function loadColourTable(half: "low" | "high", colours: readonly Rgb4[]): Bytes {
  if (colours.length !== 8) throw new RangeError("a colour table half has 8 colours");
  const data: number[] = [];
  for (const [r, g, b] of colours) {
    check("red", r, 15);
    check("green", g, 15);
    check("blue", b, 15);
    data.push((r << 2) | (g >> 2), ((g & 0x3) << 4) | b);
  }
  return cdgPacket(
    half === "low" ? CDG_INSTRUCTION.loadColoursLow : CDG_INSTRUCTION.loadColoursHigh,
    data,
  );
}

/** Both colour-table packets for a 16-colour palette. */
export function loadPalette(palette: readonly Rgb4[]): Bytes[] {
  if (palette.length !== 16) throw new RangeError("a palette has 16 colours");
  return [loadColourTable("low", palette.slice(0, 8)), loadColourTable("high", palette.slice(8))];
}

export interface TileBlock {
  /** Colour for pixels whose bit is 0. */
  colour0: number;
  /** Colour for pixels whose bit is 1. */
  colour1: number;
  /** Tile row 0-17 and column 0-49 (the border ring included). */
  row: number;
  column: number;
  /** 12 rows of 6 pixel bits; bit 5 is the leftmost pixel. */
  pixels: readonly number[];
  /** Instruction 38: XOR the colour indexes into the screen instead of replacing them. */
  xor?: boolean;
}

/** Draw one 6 x 12 tile (instruction 6, or 38 with `xor`). */
export function tileBlock(tile: TileBlock): Bytes {
  if (tile.pixels.length !== CDG_TILE_HEIGHT) throw new RangeError("a tile has 12 pixel rows");
  return cdgPacket(tile.xor ? CDG_INSTRUCTION.tileBlockXor : CDG_INSTRUCTION.tileBlock, [
    check("colour0", tile.colour0, 15),
    check("colour1", tile.colour1, 15),
    check("row", tile.row, CDG_ROWS - 1),
    check("column", tile.column, CDG_COLUMNS - 1),
    ...tile.pixels.map((p) => check("pixel row", p, 63)),
  ]);
}

/** A tile of one colour. */
export function solidTile(row: number, column: number, colour: number): Bytes {
  return tileBlock({
    colour0: colour,
    colour1: colour,
    row,
    column,
    pixels: Array(CDG_TILE_HEIGHT).fill(0x3f),
  });
}

/** 0: none; horizontal 1 = 6 pixels right, 2 = 6 pixels left; vertical 1 = 12 down, 2 = 12 up. */
export type ScrollCommand = 0 | 1 | 2;

export interface Scroll {
  /** Fill colour for the strip scrolled in (Scroll Preset only; Scroll Copy wraps instead). */
  colour: number;
  horizontal?: ScrollCommand;
  /** Fine horizontal offset, 0-5 pixels. */
  hOffset?: number;
  vertical?: ScrollCommand;
  /** Fine vertical offset, 0-11 pixels. */
  vOffset?: number;
}

function scrollData(s: Scroll): number[] {
  const h = (s.horizontal ?? 0) << 4;
  const v = (s.vertical ?? 0) << 4;
  return [
    check("colour", s.colour, 15),
    h | check("hOffset", s.hOffset ?? 0, 5),
    v | check("vOffset", s.vOffset ?? 0, 11),
  ];
}

/** Scroll the screen, filling the uncovered strip with `colour` (instruction 20). */
export function scrollPreset(scroll: Scroll): Bytes {
  return cdgPacket(CDG_INSTRUCTION.scrollPreset, scrollData(scroll));
}

/** Scroll the screen, wrapping what leaves one edge in at the other (instruction 24). */
export function scrollCopy(scroll: Omit<Scroll, "colour"> & { colour?: number }): Bytes {
  return cdgPacket(CDG_INSTRUCTION.scrollCopy, scrollData({ colour: 0, ...scroll }));
}

/** Mark colour `index` as transparent (instruction 28; the index in data byte 0). */
export function transparentColour(index: number): Bytes {
  return cdgPacket(CDG_INSTRUCTION.transparentColour, [check("index", index, 15)]);
}

/** Join packets into a stream, padded with empty packets to `totalPackets` when given. */
export function cdgStream(packets: readonly Uint8Array[], totalPackets?: number): Bytes {
  const count = totalPackets ?? packets.length;
  if (packets.length > count)
    throw new RangeError(`${packets.length} packets do not fit in ${count}`);
  const out = new Uint8Array(count * CDG_PACKET_SIZE);
  packets.forEach((p, i) => {
    if (p.length !== CDG_PACKET_SIZE) throw new RangeError("a packet is 24 bytes");
    out.set(p, i * CDG_PACKET_SIZE);
  });
  return out;
}

// ---------------------------------------------------------------------------
// The fixture stream

export interface CdgFixtureOptions {
  /** 16 colours; default FIXTURE_PALETTE. */
  palette?: readonly Rgb4[];
}

function positiveSeconds(seconds: number, integer: boolean): number {
  if (!Number.isFinite(seconds) || seconds <= 0 || (integer && !Number.isInteger(seconds))) {
    throw new RangeError(
      `seconds must be a positive ${integer ? "whole " : ""}number, got ${seconds}`,
    );
  }
  return seconds;
}

function digitTiles(digit: number, at: { row: number; column: number }): Bytes[] {
  const { background, ink } = CDG_FIXTURE_LAYOUT;
  const glyph = DIGIT_GLYPHS[digit];
  const out: Bytes[] = [];
  glyph.forEach((line, r) => {
    for (let c = 0; c < line.length; c++) {
      out.push(solidTile(at.row + r, at.column + c, line[c] === "1" ? ink : background));
    }
  });
  return out;
}

/** What `cdgFixture` draws at the start of second `s` (header excluded). */
function secondPackets(s: number): Bytes[] {
  const { tens, units, progress, xor } = CDG_FIXTURE_LAYOUT;
  const n = s % 100;
  const lap = Math.floor(s / progress.length);
  return [
    ...digitTiles(Math.floor(n / 10), tens),
    ...digitTiles(n % 10, units),
    solidTile(
      progress.row,
      progress.firstColumn + (s % progress.length),
      progress.colours[lap % progress.colours.length],
    ),
    tileBlock({
      colour0: 0,
      colour1: xor.colour,
      row: xor.row,
      column: xor.column,
      pixels: xor.pixels,
      xor: true,
    }),
  ];
}

/**
 * A valid CD+G stream of exactly `seconds * 300` packets that shows the
 * elapsed whole seconds (see the header for the layout). `seconds` is a
 * positive whole number. 7,200 bytes per second.
 */
export function cdgFixture(seconds: number, options: CdgFixtureOptions = {}): Bytes {
  positiveSeconds(seconds, true);
  const { background, border } = CDG_FIXTURE_LAYOUT;
  const total = seconds * CDG_PACKETS_PER_SECOND;
  const out = new Uint8Array(total * CDG_PACKET_SIZE);
  const header = [
    ...loadPalette(options.palette ?? FIXTURE_PALETTE),
    memoryPreset(background),
    borderPreset(border),
  ];
  for (let s = 0; s < seconds; s++) {
    const packets = s === 0 ? [...header, ...secondPackets(0)] : secondPackets(s);
    const base = s * CDG_PACKETS_PER_SECOND;
    packets.forEach((p, i) => out.set(p, (base + i) * CDG_PACKET_SIZE));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Audio

export interface MediaFixture {
  bytes: Bytes;
  /** MIME type for a Blob or a Content-Type header. */
  type: string;
  /** The exact playing time the bytes encode. */
  durationSeconds: number;
}

/** The format `silentMp3` writes. */
export const SILENT_MP3 = {
  sampleRate: 48_000,
  bitrate: 32_000,
  samplesPerFrame: 1152,
  /** 144 * bitrate / sampleRate, no padding needed at 48 kHz. */
  frameBytes: 96,
  /** Sync, MPEG-1, Layer III, no CRC; 32 kbit/s, 48 kHz, no padding; mono. */
  header: [0xff, 0xfb, 0x14, 0xc0] as const,
  /** MPEG-1 mono side information, zero: no main data, silence. */
  sideInfoBytes: 17,
} as const;

/**
 * Silent MPEG-1 Layer III (`audio/mpeg`): `round(seconds / 0.024)` frames, so
 * the duration is within 12 ms of `seconds`.
 */
export function silentMp3(seconds: number): MediaFixture {
  positiveSeconds(seconds, false);
  const { sampleRate, samplesPerFrame, frameBytes, header } = SILENT_MP3;
  const frames = Math.max(1, Math.round((seconds * sampleRate) / samplesPerFrame));
  const bytes = new Uint8Array(frames * frameBytes);
  for (let f = 0; f < frames; f++) bytes.set(header, f * frameBytes);
  return { bytes, type: "audio/mpeg", durationSeconds: (frames * samplesPerFrame) / sampleRate };
}

/** Silent PCM WAV (`audio/wav`), 8 kHz mono 8-bit: 44 + 8,000 bytes a second. */
export function silentWav(seconds: number): MediaFixture {
  positiveSeconds(seconds, false);
  const rate = 8000;
  const samples = Math.max(1, Math.round(seconds * rate));
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true); // byte rate
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, samples, true);
  bytes.fill(0x80, 44); // 8-bit PCM is unsigned: 128 is silence
  return { bytes, type: "audio/wav", durationSeconds: samples / rate };
}

/** Silent audio a browser `<audio>` plays for `seconds`: the MP3 (verified in Chromium). */
export function silentAudio(seconds: number): MediaFixture {
  return silentMp3(seconds);
}
