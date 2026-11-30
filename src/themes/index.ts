import { christmas, classic, newYear } from "./configs";
import { themeSchema, type Palette, type Theme } from "./schema";

export type {
  Theme,
  Palette,
  InterstitialVariant,
  SpecialKey,
  BackgroundKey,
  OrnamentKey,
} from "./schema";

/** Validated at load: a malformed theme fails loudly in dev and in tests. */
export const THEMES: readonly Theme[] = [classic, christmas, newYear].map((t) =>
  themeSchema.parse(t),
);

export const DEFAULT_THEME_ID = "classic";

export function getTheme(id: string | null | undefined): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES.find((t) => t.id === DEFAULT_THEME_ID)!;
}

/**
 * Theme suggested for a date (local time): Christmas from 1 to 26 December,
 * New Year from 27 December to 1 January, otherwise the classic stage.
 */
export function suggestThemeId(date: Date): string {
  const month = date.getMonth(); // 0-based
  const day = date.getDate();
  if (month === 11 && day <= 26) return "christmas";
  if ((month === 11 && day >= 27) || (month === 0 && day === 1)) return "new-year";
  return DEFAULT_THEME_ID;
}

const TOKEN_NAMES: Record<keyof Palette, string> = {
  bg: "--color-bg",
  surface: "--color-surface",
  raised: "--color-raised",
  line: "--color-line",
  ink: "--color-ink",
  muted: "--color-muted",
  accent: "--color-accent",
  onAccent: "--color-on-accent",
  spotlight: "--color-spotlight",
  onSpotlight: "--color-on-spotlight",
  danger: "--color-danger",
  onDanger: "--color-on-danger",
  focus: "--color-focus",
};

const FACE_VARS = {
  marquee: "var(--font-marquee)",
  storybook: "var(--font-storybook)",
  deco: "var(--font-deco)",
} as const;

/** CSS custom properties for a theme root element. */
export function themeStyle(theme: Theme): Record<string, string> {
  const style: Record<string, string> = {};
  for (const [key, name] of Object.entries(TOKEN_NAMES)) {
    style[name] = theme.palette[key as keyof Palette];
  }
  // Thai has no glyphs in the display faces, so Anuphan follows every one.
  style["--font-display"] =
    `${FACE_VARS[theme.typography.display]}, var(--font-anuphan), system-ui, sans-serif`;
  style["--display-weight"] = String(theme.typography.displayWeight);
  style["--display-tracking"] = `${theme.typography.displayTracking}em`;
  style["--display-case"] = theme.typography.displayUppercase ? "uppercase" : "none";
  return style;
}
