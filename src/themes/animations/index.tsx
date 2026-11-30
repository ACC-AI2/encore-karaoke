"use client";

import type { ComponentType } from "react";
import type { BackgroundKey, OrnamentKey, Theme } from "../schema";
import { Fireworks } from "./fireworks";
import { Snowfall } from "./snowfall";

/**
 * Animation registry. Themes name a key; screens render `<ThemeBackground>` and
 * `<ThemeOrnament>` and never know which theme is on. All of it is CSS or a
 * single 30 fps canvas, sits behind content (never over the video), and
 * honours prefers-reduced-motion.
 */
type BackgroundProps = { intensity: number };

const MarqueeGlow: ComponentType<BackgroundProps> = () => (
  <div aria-hidden="true" className="theme-canvas marquee-glow" data-animation="marquee-glow">
    <span />
    <span />
  </div>
);

export const BACKGROUNDS: Record<BackgroundKey, ComponentType<BackgroundProps> | null> = {
  none: null,
  "marquee-glow": MarqueeGlow,
  snowfall: Snowfall,
  fireworks: Fireworks,
};

const BulbRow: ComponentType = () => (
  <div aria-hidden="true" className="ornament bulb-row" data-ornament="bulb-row">
    {Array.from({ length: 40 }, (_, i) => (
      <i key={i} style={{ animationDelay: `${(i % 3) * 0.4}s` }} />
    ))}
  </div>
);

const FairyLights: ComponentType = () => (
  <div aria-hidden="true" className="ornament fairy-lights" data-ornament="fairy-lights">
    <svg viewBox="0 0 1000 40" preserveAspectRatio="none" className="fairy-wire">
      <path d="M0 6 Q 62.5 30 125 6 T 250 6 T 375 6 T 500 6 T 625 6 T 750 6 T 875 6 T 1000 6" />
    </svg>
    <div className="fairy-bulbs">
      {Array.from({ length: 24 }, (_, i) => (
        <i
          key={i}
          data-hue={i % 4}
          style={{ animationDelay: `${((i * 7) % 11) * 0.27}s`, top: `${i % 2 === 0 ? 30 : 22}px` }}
        />
      ))}
    </div>
  </div>
);

const GoldRule: ComponentType = () => (
  <div aria-hidden="true" className="ornament gold-rule" data-ornament="gold-rule">
    <span />
  </div>
);

export const ORNAMENTS: Record<OrnamentKey, ComponentType | null> = {
  none: null,
  "bulb-row": BulbRow,
  "fairy-lights": FairyLights,
  "gold-rule": GoldRule,
};

export function ThemeBackground({ theme }: { theme: Theme }) {
  const Background = BACKGROUNDS[theme.animation.background];
  return Background ? <Background intensity={theme.animation.intensity} /> : null;
}

export function ThemeOrnament({ theme }: { theme: Theme }) {
  const Ornament = ORNAMENTS[theme.animation.ornament];
  return Ornament ? <Ornament /> : null;
}
