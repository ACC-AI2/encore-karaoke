import type { Language } from "./types";

/**
 * Every song language (`Language`), in the order lists show them: ISO 639-1
 * codes, then "other" for any language not listed. The database's check
 * constraints and language-taking functions name the same list
 * (supabase/migrations/20261130100000_indonesian.sql); add a language there too.
 */
export const SONG_LANGUAGES = ["en", "th", "id", "other"] as const satisfies readonly Language[];

// Fails to compile when types.ts gains a Language this list lacks.
const allLanguages: [Exclude<Language, (typeof SONG_LANGUAGES)[number]>] extends [never]
  ? true
  : never = true;
void allLanguages;

export function isSongLanguage(value: unknown): value is Language {
  return typeof value === "string" && (SONG_LANGUAGES as readonly string[]).includes(value);
}
