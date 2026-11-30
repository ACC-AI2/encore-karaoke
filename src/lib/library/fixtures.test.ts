// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  CDG_BORDER_X,
  CDG_BORDER_Y,
  CDG_COMMAND,
  CDG_DATA_OFFSET,
  CDG_FIXTURE_LAYOUT,
  CDG_HEIGHT,
  CDG_INSTRUCTION,
  CDG_PACKET_SIZE,
  CDG_PACKETS_PER_SECOND,
  CDG_TILE_HEIGHT,
  CDG_TILE_WIDTH,
  CDG_WIDTH,
  DIGIT_GLYPHS,
  FIXTURE_PALETTE,
  SILENT_MP3,
  borderPreset,
  cdgFixture,
  cdgPacket,
  cdgRgb,
  cdgStream,
  loadColourTable,
  memoryPreset,
  scrollCopy,
  scrollPreset,
  silentAudio,
  silentMp3,
  silentWav,
  tileBlock,
  transparentColour,
} from "./fixtures";

/**
 * Just enough of a CD+G renderer to check what the fixture draws: presets,
 * colour tables, tile blocks (normal and XOR). Not the app's decoder.
 */
function render(stream: Uint8Array, untilPacket: number) {
  const screen = new Uint8Array(CDG_WIDTH * CDG_HEIGHT);
  const palette: number[][] = Array.from({ length: 16 }, () => [0, 0, 0]);
  let border = 0;
  for (let p = 0; p < untilPacket; p++) {
    const at = p * CDG_PACKET_SIZE;
    if ((stream[at] & 0x3f) !== CDG_COMMAND) continue;
    const ins = stream[at + 1] & 0x3f;
    const d = stream.subarray(at + CDG_DATA_OFFSET, at + CDG_DATA_OFFSET + 16).map((b) => b & 0x3f);
    if (ins === CDG_INSTRUCTION.memoryPreset) screen.fill(d[0] & 0xf);
    else if (ins === CDG_INSTRUCTION.borderPreset) border = d[0] & 0xf;
    else if (ins === CDG_INSTRUCTION.loadColoursLow || ins === CDG_INSTRUCTION.loadColoursHigh) {
      const base = ins === CDG_INSTRUCTION.loadColoursLow ? 0 : 8;
      for (let i = 0; i < 8; i++) {
        const hi = d[2 * i];
        const lo = d[2 * i + 1];
        palette[base + i] = [hi >> 2, ((hi & 3) << 2) | (lo >> 4), lo & 0xf];
      }
    } else if (ins === CDG_INSTRUCTION.tileBlock || ins === CDG_INSTRUCTION.tileBlockXor) {
      const x0 = (d[3] & 0x3f) * CDG_TILE_WIDTH;
      const y0 = (d[2] & 0x1f) * CDG_TILE_HEIGHT;
      for (let y = 0; y < 12; y++) {
        for (let x = 0; x < 6; x++) {
          const colour = (d[4 + y] >> (5 - x)) & 1 ? d[1] & 0xf : d[0] & 0xf;
          const i = (y0 + y) * CDG_WIDTH + x0 + x;
          screen[i] = ins === CDG_INSTRUCTION.tileBlockXor ? screen[i] ^ colour : colour;
        }
      }
    }
  }
  /** Colour index at the centre of tile (row, column). */
  const tile = (row: number, column: number) =>
    screen[(row * CDG_TILE_HEIGHT + 6) * CDG_WIDTH + column * CDG_TILE_WIDTH + 3];
  return { screen, palette, border, tile };
}

/** Read the two big digits back off the screen. */
function readNumber(view: ReturnType<typeof render>): number {
  const { tens, units, digitRows, digitColumns, ink } = CDG_FIXTURE_LAYOUT;
  const read = (at: { row: number; column: number }) => {
    const bits: string[] = [];
    for (let r = 0; r < digitRows; r++) {
      let line = "";
      for (let c = 0; c < digitColumns; c++)
        line += view.tile(at.row + r, at.column + c) === ink ? "1" : "0";
      bits.push(line);
    }
    return DIGIT_GLYPHS.findIndex((g) => g.join() === bits.join());
  };
  return read(tens) * 10 + read(units);
}

const at = (second: number) =>
  second * CDG_PACKETS_PER_SECOND + CDG_FIXTURE_LAYOUT.drawWithinPackets;

describe("cdg packet builders", () => {
  it("packets are 24 bytes: command 0x09, instruction, 16 data bytes at offset 4, zero parity", () => {
    const p = cdgPacket(6, [1, 2, 3]);
    expect(p).toHaveLength(24);
    expect([...p.subarray(0, 8)]).toEqual([0x09, 6, 0, 0, 1, 2, 3, 0]);
    expect([...p.subarray(20)]).toEqual([0, 0, 0, 0]);
    expect(() => cdgPacket(6, [64])).toThrow(RangeError);
    expect(() => cdgPacket(6, Array(17).fill(0))).toThrow(RangeError);
  });

  it("encodes colours as 00RRRRGG 00GGBBBB", () => {
    const p = loadColourTable("high", [[15, 9, 3], ...Array(7).fill([0, 0, 0])]);
    expect(p[1]).toBe(31);
    expect(p[4]).toBe((15 << 2) | (9 >> 2));
    expect(p[5]).toBe(((9 & 3) << 4) | 3);
    expect(loadColourTable("low", Array(8).fill([0, 0, 0]))[1]).toBe(30);
  });

  it("builds presets, tiles, scrolls and the transparent colour", () => {
    expect([...memoryPreset(3, 15).subarray(0, 6)]).toEqual([9, 1, 0, 0, 3, 15]);
    expect([...borderPreset(5).subarray(0, 5)]).toEqual([9, 2, 0, 0, 5]);
    const tile = tileBlock({
      colour0: 1,
      colour1: 2,
      row: 17,
      column: 49,
      pixels: Array(12).fill(0x2a),
      xor: true,
    });
    expect([...tile.subarray(0, 9)]).toEqual([9, 38, 0, 0, 1, 2, 17, 49, 0x2a]);
    expect(() =>
      tileBlock({ colour0: 0, colour1: 0, row: 18, column: 0, pixels: Array(12).fill(0) }),
    ).toThrow();
    expect([
      ...scrollPreset({ colour: 4, horizontal: 2, hOffset: 5, vertical: 1, vOffset: 11 }).subarray(
        0,
        7,
      ),
    ]).toEqual([9, 20, 0, 0, 4, 0x25, 0x1b]);
    expect([...scrollCopy({ vertical: 2 }).subarray(0, 7)]).toEqual([9, 24, 0, 0, 0, 0, 0x20]);
    expect(() => scrollPreset({ colour: 0, hOffset: 6 })).toThrow(RangeError);
    expect([...transparentColour(7).subarray(0, 5)]).toEqual([9, 28, 0, 0, 7]);
  });

  it("cdgStream pads with empty packets", () => {
    const s = cdgStream([borderPreset(1)], 3);
    expect(s).toHaveLength(72);
    expect(s[0]).toBe(9);
    expect(s.subarray(24).every((b) => b === 0)).toBe(true);
    expect(() => cdgStream([borderPreset(1), borderPreset(2)], 1)).toThrow(RangeError);
  });
});

describe("cdgFixture", () => {
  it("is exactly seconds * 300 packets, every byte in the 6-bit subcode range", () => {
    for (const seconds of [1, 7, 180]) {
      const s = cdgFixture(seconds);
      expect(s.length).toBe(seconds * 300 * 24);
      expect(s.every((b) => b <= 0x3f)).toBe(true);
    }
    expect(() => cdgFixture(0)).toThrow(RangeError);
    expect(() => cdgFixture(2.5)).toThrow(RangeError);
  });

  it("starts with the colour tables, memory preset and border preset", () => {
    const s = cdgFixture(2);
    const ins = [0, 1, 2, 3].map((p) => s[p * 24 + 1]);
    expect(ins).toEqual([30, 31, 1, 2]);
    const view = render(s, 4);
    expect(view.palette).toEqual(FIXTURE_PALETTE.map((c) => [...c]));
    expect(view.border).toBe(CDG_FIXTURE_LAYOUT.border);
    expect(view.screen.every((c) => c === CDG_FIXTURE_LAYOUT.background)).toBe(true);
  });

  it("uses tile blocks and at least one XOR tile, and pads the rest", () => {
    const s = cdgFixture(3);
    const counts = new Map<number, number>();
    let empty = 0;
    for (let p = 0; p < s.length / 24; p++) {
      if (s[p * 24] === 0) empty++;
      else counts.set(s[p * 24 + 1], (counts.get(s[p * 24 + 1]) ?? 0) + 1);
    }
    expect(counts.get(6)).toBe(3 * 71);
    expect(counts.get(38)).toBe(3);
    expect(empty).toBe(900 - 4 - 3 * 72);
  });

  it("shows the elapsed seconds: second 3 and second 7 differ by pixels", () => {
    const s = cdgFixture(120);
    for (const second of [0, 3, 7, 42, 99, 100, 119]) {
      expect(readNumber(render(s, at(second)))).toBe(second % 100);
    }
    const three = render(s, at(3)).screen;
    const seven = render(s, at(7)).screen;
    const differing = three.reduce((n, c, i) => n + Number(c !== seven[i]), 0);
    expect(differing).toBeGreaterThan(1000);
    // Before second 3 is drawn, second 2 is still showing.
    expect(readNumber(render(s, 3 * 300))).toBe(2);
  });

  it("advances a progress tile and blinks the XOR tile", () => {
    const s = cdgFixture(60);
    const { progress, xor, background } = CDG_FIXTURE_LAYOUT;
    const v5 = render(s, at(5));
    for (let c = 0; c <= 5; c++) expect(v5.tile(progress.row, progress.firstColumn + c)).toBe(2);
    expect(v5.tile(progress.row, progress.firstColumn + 6)).toBe(background);
    // Second lap (from 48 s) paints green over the yellow.
    expect(render(s, at(50)).tile(progress.row, progress.firstColumn + 2)).toBe(4);
    // XOR: checkerboard pixels toggle between grey and background each second.
    const xorPixel = (second: number) => {
      const view = render(s, at(second));
      return view.screen[xor.row * 12 * CDG_WIDTH + xor.column * 6]; // top-left pixel: bit 5 of 0b101010
    };
    expect([0, 1, 2, 3].map(xorPixel)).toEqual([xor.colour, background, xor.colour, background]);
  });

  it("documents the visible window inside the border", () => {
    expect(CDG_BORDER_X * 2 + 288).toBe(CDG_WIDTH);
    expect(CDG_BORDER_Y * 2 + 192).toBe(CDG_HEIGHT);
    expect(cdgRgb([15, 8, 0])).toEqual([255, 136, 0]);
  });
});

describe("silent audio", () => {
  it("MP3: back-to-back 96-byte MPEG-1 Layer III frames, zero payload", () => {
    const { bytes, type, durationSeconds } = silentMp3(3);
    expect(type).toBe("audio/mpeg");
    expect(bytes.length % SILENT_MP3.frameBytes).toBe(0);
    const frames = bytes.length / 96;
    expect(frames).toBe(125);
    expect(durationSeconds).toBeCloseTo(3, 2);
    for (let f = 0; f < frames; f++) {
      const h = bytes.subarray(f * 96, f * 96 + 4);
      expect([...h]).toEqual([0xff, 0xfb, 0x14, 0xc0]);
      expect(bytes.subarray(f * 96 + 4, f * 96 + 96).every((b) => b === 0)).toBe(true);
    }
    // The header says what it is.
    const [, b1, b2, b3] = bytes;
    expect((b1 >> 3) & 3).toBe(3); // MPEG-1
    expect((b1 >> 1) & 3).toBe(1); // Layer III
    expect(b2 >> 4).toBe(1); // 32 kbit/s
    expect((b2 >> 2) & 3).toBe(1); // 48 kHz
    expect(b3 >> 6).toBe(3); // mono
    expect(Math.abs(silentMp3(3.5).durationSeconds - 3.5)).toBeLessThan(0.013);
  });

  it("WAV: RIFF PCM header, 8 kHz mono 8-bit, silent samples", () => {
    const { bytes, type, durationSeconds } = silentWav(2);
    expect(type).toBe("audio/wav");
    expect(bytes.length).toBe(44 + 16_000);
    const text = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4));
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(4, true)).toBe(bytes.length - 8);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(8000);
    expect(view.getUint16(34, true)).toBe(8);
    expect(view.getUint32(40, true)).toBe(16_000);
    expect(bytes.subarray(44).every((b) => b === 0x80)).toBe(true);
    expect(durationSeconds).toBe(2);
  });

  it("silentAudio is the MP3; bad lengths are refused", () => {
    expect(silentAudio(1).type).toBe("audio/mpeg");
    expect(() => silentAudio(0)).toThrow(RangeError);
    expect(() => silentWav(Number.NaN)).toThrow(RangeError);
  });
});
