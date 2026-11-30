import { describe, expect, test } from "vitest";
import { cdgLayout } from "./layout";

describe("cdgLayout", () => {
  test("whole-number scale, centred, at the largest that fits", () => {
    // 1000 x 562 CSS pixels at 1x: 3.47 across, 2.93 down, so 2.
    expect(cdgLayout({ width: 1000, height: 562 })).toEqual({
      canvasWidth: 1000,
      canvasHeight: 562,
      scale: 2,
      x: 212,
      y: 89,
      width: 576,
      height: 384,
    });
  });

  test("device pixels count: the same box at 2x scales 5", () => {
    const l = cdgLayout({ width: 1000, height: 562.5 }, 2);
    expect(l).toMatchObject({ canvasWidth: 2000, canvasHeight: 1125, scale: 5 });
    expect(l.width).toBe(1440);
    expect(l.height).toBe(960);
    expect(l.x).toBe(280);
    expect(l.y).toBe(82);
  });

  test("an exact fit has no letterbox", () => {
    expect(cdgLayout({ width: 1152, height: 768 })).toMatchObject({
      scale: 4,
      x: 0,
      y: 0,
      width: 1152,
      height: 768,
    });
  });

  test("odd leftovers round down, so the picture stays on whole pixels", () => {
    const l = cdgLayout({ width: 577, height: 385 });
    expect(l).toMatchObject({ scale: 2, x: 0, y: 0 });
    const m = cdgLayout({ width: 579, height: 387 });
    expect(m).toMatchObject({ scale: 2, x: 1, y: 1 });
  });

  test("fractional device pixel ratios round the canvas, not the scale", () => {
    const l = cdgLayout({ width: 853.33, height: 480 }, 1.5);
    expect(l.canvasWidth).toBe(1280);
    expect(l.canvasHeight).toBe(720);
    expect(l.scale).toBe(3);
    expect(Number.isInteger(l.x) && Number.isInteger(l.y)).toBe(true);
  });

  test("smaller than 288 x 192: shrinks smoothly rather than overflow", () => {
    const l = cdgLayout({ width: 144, height: 192 });
    expect(l.scale).toBe(0.5);
    expect(l).toMatchObject({ width: 144, height: 96, x: 0, y: 48 });
  });

  test("an empty or hidden box gives an empty layout", () => {
    expect(cdgLayout({ width: 0, height: 0 })).toMatchObject({ scale: 0, width: 0, height: 0 });
  });

  test("a bad device pixel ratio counts as 1", () => {
    expect(cdgLayout({ width: 576, height: 384 }, Number.NaN).scale).toBe(2);
    expect(cdgLayout({ width: 576, height: 384 }, 0).scale).toBe(2);
  });
});
