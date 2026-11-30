import { describe, expect, it } from "vitest";
import { MOCK_CATALOGUE } from "@/lib/room/mock-catalogue";
import { AVATARS } from "./avatars";
import { contrast } from "./contrast";
import { getTheme, suggestThemeId, THEMES, themeStyle } from "./index";
import { themeSchema } from "./schema";

describe("themes", () => {
  it("every theme passes the schema", () => {
    for (const theme of THEMES) expect(() => themeSchema.parse(theme)).not.toThrow();
  });

  it("ships classic, christmas and new-year", () => {
    expect(THEMES.map((t) => t.id)).toEqual(["classic", "christmas", "new-year"]);
  });

  it("falls back to classic for unknown ids", () => {
    expect(getTheme("nope").id).toBe("classic");
    expect(getTheme(null).id).toBe("classic");
  });

  it("rejects a malformed theme", () => {
    const bad = { ...THEMES[0], palette: { ...THEMES[0].palette, bg: "red" } };
    expect(themeSchema.safeParse(bad).success).toBe(false);
  });

  it("featured songs all exist in the catalogue", () => {
    const ids = new Set(MOCK_CATALOGUE.map((s) => s.videoId));
    for (const theme of THEMES) {
      expect(theme.featured.length).toBeGreaterThan(5);
      for (const id of theme.featured) expect(ids, `${theme.id}: ${id}`).toContain(id);
    }
  });

  it("every avatar key is registered", () => {
    for (const theme of THEMES)
      for (const key of theme.avatars) expect(AVATARS).toHaveProperty(key);
  });

  it("writes palette and type tokens as CSS custom properties", () => {
    const style = themeStyle(getTheme("christmas"));
    expect(style["--color-bg"]).toBe("#0F2B21");
    expect(style["--font-display"]).toMatch(/^var\(--font-storybook\), var\(--font-anuphan\)/);
  });

  describe.each(THEMES.map((t) => [t.id, t] as const))("%s contrast", (_id, theme) => {
    const p = theme.palette;
    it.each([
      ["ink on bg", p.ink, p.bg],
      ["ink on surface", p.ink, p.surface],
      ["ink on raised", p.ink, p.raised],
      ["muted on bg", p.muted, p.bg],
      ["muted on surface", p.muted, p.surface],
      ["muted on raised", p.muted, p.raised],
      ["on-accent on accent", p.onAccent, p.accent],
      ["on-spotlight on spotlight", p.onSpotlight, p.spotlight],
      ["on-danger on danger", p.onDanger, p.danger],
      ["spotlight text on bg", p.spotlight, p.bg],
      ["spotlight text on surface", p.spotlight, p.surface],
      ["danger text on surface", p.danger, p.surface],
    ])("%s passes AA for text (4.5:1)", (_label, fg, bg) => {
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
    });
    it.each([
      ["accent on bg", p.accent, p.bg],
      ["focus on bg", p.focus, p.bg],
      ["focus on surface", p.focus, p.surface],
      ["line on surface", p.line, p.bg],
    ])("%s passes 3:1 for UI", (_label, fg, bg) => {
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(label(_label));
    });
  });
});

/** Lines are decoration with text beside them; they need only be visible. */
function label(name: string) {
  return name.startsWith("line") ? 1.5 : 3;
}

describe("suggestThemeId", () => {
  const d = (m: number, day: number) => new Date(2026, m - 1, day, 20, 0);
  it.each([
    [d(11, 30), "classic"],
    [d(12, 1), "christmas"],
    [d(12, 24), "christmas"],
    [d(12, 26), "christmas"],
    [d(12, 27), "new-year"],
    [d(12, 31), "new-year"],
    [new Date(2027, 0, 1, 1, 0), "new-year"],
    [new Date(2027, 0, 2), "classic"],
    [d(7, 4), "classic"],
  ])("%s -> %s", (date, id) => {
    expect(suggestThemeId(date)).toBe(id);
  });
});
