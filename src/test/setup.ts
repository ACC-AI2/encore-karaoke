import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom has no ImageData; the CD+G decoder (src/lib/cdg) builds one. Just enough of it.
if (typeof globalThis.ImageData === "undefined") {
  class ImageDataPolyfill {
    readonly colorSpace = "srgb";
    readonly data: Uint8ClampedArray<ArrayBuffer>;
    constructor(
      readonly width: number,
      readonly height: number,
    ) {
      this.data = new Uint8ClampedArray(width * height * 4);
    }
  }
  globalThis.ImageData = ImageDataPolyfill as unknown as typeof ImageData;
}

// Vitest globals are off, so Testing Library can't register its own cleanup.
afterEach(() => {
  cleanup();
});
