/**
 * Colours for Home Assistant's `rgb_color`. Theme colours are 6-digit hex; a
 * participant's colour is any CSS colour the database allows, so anything this
 * can't read (named colours, hsl(), oklch()) returns null and the caller falls
 * back to the theme's colour.
 */
export type Rgb = [number, number, number];

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

export function parseColour(value: string | null | undefined): Rgb | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,4})$/.exec(v);
  if (m) {
    const [r, g, b] = m[1].split("").map((c) => parseInt(c + c, 16));
    return [r, g, b];
  }
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  m = /^rgba?\(\s*([\d.]+)%?[\s,]+([\d.]+)%?[\s,]+([\d.]+)%?(?:[\s,/]+[\d.]+%?)?\s*\)$/.exec(v);
  if (m && !v.includes("%")) {
    const parts = [m[1], m[2], m[3]].map(Number);
    if (parts.every(Number.isFinite)) return parts.map(clamp255) as Rgb;
  }
  return null;
}

/** Theme brightness (0-100 %) to Home Assistant's 0-255. */
export function toHaBrightness(percent: number): number {
  return clamp255((Math.max(0, Math.min(100, percent)) * 255) / 100);
}
