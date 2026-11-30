/**
 * Song list descriptions as guests and hosts read them.
 *
 * The theme-list seeder (src/lib/admin/theme-lists.ts) ends the descriptions it
 * writes with a marker, "(seed <16 hex>)": a hash of what it wrote, which is how it
 * knows a list is still its own. Lists it wrote before 29 Nov 2026 also start with a
 * note about the seed. Neither is meant for people: shownListDescription drops both,
 * and a description that was only those reads as none. The admin shows it raw.
 */

/** The seeder's marker at the end of a description. */
export const SEED_MARKER = /\s*\(seed [0-9a-f]{16}\)\s*$/;

/** The sentence the seeder wrote first until 29 Nov 2026 (still in seeded lists). */
export const LEGACY_SEED_NOTE = "Picked by the theme-list seed from the theme's featured songs.";

export function shownListDescription(description: string | null | undefined): string | null {
  if (!description) return null;
  const shown = description.replace(SEED_MARKER, "").replace(LEGACY_SEED_NOTE, "").trim();
  return shown || null;
}
