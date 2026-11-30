/**
 * Every avatar any theme can offer. Themes list which keys they offer; the
 * registry is global so an avatar picked under one theme still draws after the
 * host changes theme. Unknown keys fall back to the microphone.
 */
export interface Avatar {
  glyph: string;
  /** Spoken label for screen readers. */
  label: string;
}

export const AVATARS: Record<string, Avatar> = {
  mic: { glyph: "🎤", label: "Microphone" },
  guitar: { glyph: "🎸", label: "Guitar" },
  fox: { glyph: "🦊", label: "Fox" },
  octopus: { glyph: "🐙", label: "Octopus" },
  cat: { glyph: "🐱", label: "Cat" },
  frog: { glyph: "🐸", label: "Frog" },
  bee: { glyph: "🐝", label: "Bee" },
  unicorn: { glyph: "🦄", label: "Unicorn" },
  cactus: { glyph: "🌵", label: "Cactus" },
  headphones: { glyph: "🎧", label: "Headphones" },
  santa: { glyph: "🎅", label: "Santa" },
  reindeer: { glyph: "🦌", label: "Reindeer" },
  snowman: { glyph: "⛄", label: "Snowman" },
  tree: { glyph: "🎄", label: "Christmas tree" },
  gift: { glyph: "🎁", label: "Present" },
  bell: { glyph: "🔔", label: "Bell" },
  cookie: { glyph: "🍪", label: "Cookie" },
  penguin: { glyph: "🐧", label: "Penguin" },
  star: { glyph: "⭐", label: "Star" },
  firework: { glyph: "🎆", label: "Firework" },
  party: { glyph: "🎉", label: "Party popper" },
  glasses: { glyph: "🥂", label: "Clinking glasses" },
  clock: { glyph: "🕛", label: "Midnight clock" },
  disco: { glyph: "🪩", label: "Disco ball" },
  tophat: { glyph: "🎩", label: "Top hat" },
  sparkles: { glyph: "✨", label: "Sparkles" },
  tv: { glyph: "📺", label: "TV" },
};

export function avatarFor(key: string): Avatar {
  return AVATARS[key] ?? AVATARS.mic;
}
