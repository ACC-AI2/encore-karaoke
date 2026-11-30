import { z } from "zod";
import { CATALOGUE_ID } from "@/lib/room/ids";

/** Names of registered background animations (see ./animations). */
export const backgroundKeys = ["none", "marquee-glow", "snowfall", "fireworks"] as const;
/** Ornaments drawn along the top edge of TV screens. */
export const ornamentKeys = ["none", "bulb-row", "fairy-lights", "gold-rule"] as const;
export const interstitialVariants = ["spotlight", "greeting-card", "countdown"] as const;
export const specialKeys = ["none", "carol-round", "midnight-countdown"] as const;
export const displayFaces = ["marquee", "storybook", "deco"] as const;
export const soundKeys = [
  "applause",
  "sting",
  "countdown",
  "chime",
  "bells",
  "pop",
  "fanfare",
] as const;
export const lightCues = [
  "room_open",
  "singer_up",
  "song_playing",
  "song_ends",
  "countdown",
  "house_lights",
] as const;
export const lightEffects = ["hold", "fade", "flash", "pulse", "burst", "off"] as const;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "6-digit hex colour");

/**
 * Palette tokens, written onto the theme root as CSS custom properties
 * (`--color-bg`, ...). Every pair `x` / `on-x` must pass WCAG AA (tested).
 * `accent` is a fill (buttons) only, never text; `spotlight` is the one
 * colour allowed as highlight text on bg and surface.
 */
export const paletteSchema = z.object({
  bg: hex,
  surface: hex,
  raised: hex,
  line: hex,
  ink: hex,
  muted: hex,
  accent: hex,
  onAccent: hex,
  spotlight: hex,
  onSpotlight: hex,
  danger: hex,
  onDanger: hex,
  focus: hex,
});

export const lightStepSchema = z.object({
  colours: z.array(hex).min(1),
  brightness: z.number().int().min(0).max(100),
  effect: z.enum(lightEffects),
});

export const themeSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  /** One line shown on the theme picker. */
  tagline: z.string().min(1),
  palette: paletteSchema,
  typography: z.object({
    display: z.enum(displayFaces),
    /** CSS font-weight for display text. */
    displayWeight: z.number().int().min(100).max(900),
    /** Letter-spacing for display text, in em. */
    displayTracking: z.number().min(-0.1).max(0.2),
    /** Upper-case the singer's name on the TV (condensed faces only). */
    displayUppercase: z.boolean(),
  }),
  animation: z.object({
    background: z.enum(backgroundKeys),
    ornament: z.enum(ornamentKeys),
    /** 0..1, scales particle counts. */
    intensity: z.number().min(0).max(1),
    /** Run the background behind phone screens too (off when it would fight small text). */
    onPhones: z.boolean(),
  }),
  interstitial: z.enum(interstitialVariants),
  /** Avatar keys offered on the join screen (see ./avatars). */
  avatars: z.array(z.string()).min(6),
  /** Colours offered on the join screen. */
  colours: z.array(hex).min(4),
  sounds: z.object({
    applause: z.enum(soundKeys).nullable(),
    sting: z.enum(soundKeys).nullable(),
    countdown: z.enum(soundKeys).nullable(),
  }),
  /** Video ids from the catalogue, surfaced first on the add screen. */
  featured: z.array(z.string().regex(CATALOGUE_ID)),
  special: z.enum(specialKeys),
  /** For the lighting bridge (later): what each cue looks like in this theme. */
  lights: z.record(z.enum(lightCues), lightStepSchema),
});

export type Theme = z.infer<typeof themeSchema>;
export type Palette = z.infer<typeof paletteSchema>;
export type BackgroundKey = (typeof backgroundKeys)[number];
export type OrnamentKey = (typeof ornamentKeys)[number];
export type InterstitialVariant = (typeof interstitialVariants)[number];
export type SpecialKey = (typeof specialKeys)[number];
