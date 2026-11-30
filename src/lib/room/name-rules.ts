/**
 * Name rules, identical to migration 0015's SQL (private.has_invisible,
 * is_blank_name, name_unfit, fold_name, reserved_name), range for range. The
 * parity test in supabase/tests/party-rules.test.ts runs both over the same table
 * (supabase/tests/name-cases.json) and over every BMP code point; change one side
 * and it fails until the other matches.
 *
 * Plain functions with no imports, so the mock, the themes and the server can all
 * use them.
 */

const ranges = (...r: [number, number][]) =>
  r.map(([a, b]) => (a === b ? cp(a) : `${cp(a)}-${cp(b)}`)).join("");
const cp = (n: number) => `\\u{${n.toString(16)}}`;

/** Spaces of every kind (SQL: the same list). */
const WS = ranges(
  [0x09, 0x0d],
  [0x20, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
);
/** Combining marks (the common blocks). */
const MARKS = ranges(
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x20d0, 0x20ff],
  [0xfe20, 0xfe2f],
);

/** Characters that hide or reorder text: refused anywhere in a name given now. */
const HARD = new RegExp(
  `[${ranges(
    [0x01, 0x1f],
    [0x7f, 0x9f],
    [0xad, 0xad],
    [0x061c, 0x061c],
    [0x115f, 0x1160],
    [0x180e, 0x180e],
    [0x200b, 0x200b],
    [0x200e, 0x200f],
    [0x202a, 0x202e],
    [0x2060, 0x2069],
    [0x3164, 0x3164],
    [0xfeff, 0xfeff],
    [0xffa0, 0xffa0],
    [0xe0000, 0xe007f],
  )}]`,
  "u",
);
/** A flag tag sequence (England, Scotland, Wales): its tag characters are fine. */
const FLAG_TAGS = /\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}/gu;
/** What doesn't show on its own: a name of only these is blank. */
const SOFT = new RegExp(
  `[${WS}${MARKS}${ranges([0x200c, 0x200d], [0xfe00, 0xfe0f], [0xe0100, 0xe01ef], [0xe0000, 0xe007f])}]`,
  "gu",
);
/** Removed before comparing names. */
const FOLD_STRIP = new RegExp(
  `[${ranges(
    [0xad, 0xad],
    [0x0300, 0x036f],
    [0x1ab0, 0x1aff],
    [0x1dc0, 0x1dff],
    [0x200b, 0x200f],
    [0x2060, 0x2064],
    [0x20d0, 0x20ff],
    [0xfe00, 0xfe0f],
    [0xfe20, 0xfe2f],
    [0xfeff, 0xfeff],
    [0xe0000, 0xe007f],
    [0xe0100, 0xe01ef],
  )}]`,
  "gu",
);
const WS_RUN = new RegExp(`[${WS}]+`, "gu");

/**
 * private.clean_name: at most 200 characters, runs of whitespace as one space,
 * trimmed. ASCII whitespace only, as Postgres' \s is in the database's C-type
 * rules: JS's \s and trim() would also take a byte-order mark, which the server
 * keeps and refuses.
 */
export function cleanName(raw: string): string {
  return [...(raw ?? "")]
    .slice(0, 200)
    .join("")
    .replace(/[\t\n\v\f\r ]+/g, " ")
    .replace(/^ +| +$/g, "");
}

/** private.has_invisible. */
export function hasInvisible(name: string): boolean {
  return HARD.test(name.replace(FLAG_TAGS, ""));
}

/** private.is_blank_name. */
export function isBlankName(name: string): boolean {
  return name.replace(SOFT, "") === "";
}

/** private.name_unfit, for a cleaned name given now: 1-30 characters, no controls, nothing hidden, something visible. */
export function nameUnfit(name: string): boolean {
  const n = [...name].length; // char_length counts code points
  return n < 1 || n > 30 || /\p{Cc}/u.test(name) || hasInvisible(name) || isBlankName(name);
}

/**
 * private.fold_name: compatibility decomposition; combining marks, variation
 * selectors and invisible characters removed; ASCII lower case only; whitespace
 * runs to one space; trimmed.
 */
export function foldName(name: string): string {
  return (name ?? "")
    .normalize("NFKD")
    .replace(FOLD_STRIP, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(WS_RUN, " ")
    .replace(/^ +| +$/g, "");
}

/**
 * private.reserved_name: "everyone" alone or followed by anything but an ASCII
 * letter or digit ("Everyone, last song", "Everyone!"), or ending in "(midnight)".
 * For the host and the TV; a guest can't take one as their name.
 */
export function isReservedName(name: string): boolean {
  const n = foldName(name);
  return /^everyone(?![a-z0-9])/.test(n) || /\( *midnight *\)$/.test(n);
}
