/**
 * The largest files the household's songs may have: the scanner refuses bigger
 * ones in a zip (./zip.ts), the media route refuses to serve bigger ones, and
 * the TV's CD+G player stops reading past the CDG limit. Plain constants, safe
 * to import in the browser.
 */
export const MEDIA_LIMITS = {
  mp3Bytes: 60 * 1024 * 1024,
  cdgBytes: 20 * 1024 * 1024,
} as const;
