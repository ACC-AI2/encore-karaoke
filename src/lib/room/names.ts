/**
 * The server's rules for display names and singer names, checked on the phone
 * first so a refusal (`invalid_name`) can say which rule the name broke.
 * The server stays the judge: these only choose the words.
 */
import { isReservedName } from "../../themes/specials";
import { hasInvisible, isBlankName } from "./name-rules";

export const MAX_NAME = 30;

export type NameProblem = "empty" | "too_long" | "invisible" | "reserved";

/** The name as the server keeps it: trimmed, runs of spaces as one. */
export function cleanName(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/**
 * Why the server would refuse this name, or null. `reservedOk`: the host and
 * the TV may use the carol and midnight marker names ("Everyone…",
 * "… (midnight)"); guests can't.
 */
export function nameProblem(raw: string, { reservedOk = false } = {}): NameProblem | null {
  // The server's sets (./name-rules.ts): hidden characters, checked before trimming
  // (JS trims a byte-order mark the server refuses). Emoji joiners and variation
  // selectors are fine; a name of nothing but those is empty.
  if (hasInvisible(raw)) return "invisible";
  const name = cleanName(raw);
  if (!name || isBlankName(name)) return "empty";
  if ([...name].length > MAX_NAME) return "too_long"; // the server counts code points
  if (!reservedOk && isReservedName(name)) return "reserved";
  return null;
}

/** What to tell someone typing their own name. */
export const OWN_NAME_PROBLEMS: Record<NameProblem, string> = {
  empty: "Type the name everyone knows you by.",
  too_long: `Keep it to ${MAX_NAME} characters or fewer.`,
  invisible:
    "That name has a hidden character in it (often from copying and pasting). Type it in by hand.",
  reserved:
    "“Everyone…” and “… (midnight)” are kept for the host’s carol and midnight songs. Pick another name.",
};

/** What to tell a host typing a singer's name. */
export const SINGER_NAME_PROBLEMS: Record<NameProblem, string> = {
  empty: "Type the singer's name.",
  too_long: `Keep the singer's name to ${MAX_NAME} characters or fewer.`,
  invisible:
    "That name has a hidden character in it (often from copying and pasting). Type it in by hand.",
  reserved:
    "“Everyone…” and “… (midnight)” are kept for the carol and midnight songs. Use another name.",
};

/**
 * The words for an `invalid_name` refusal of `raw`: the rule it broke, when
 * the phone can tell; otherwise everything the server checks, in one line.
 */
export function invalidNameText(
  raw: string,
  messages: Record<NameProblem, string>,
  { reservedOk = false } = {},
): string {
  const problem = nameProblem(raw, { reservedOk });
  if (problem) return messages[problem];
  return `That name didn't work. Use 1 to ${MAX_NAME} letters, numbers or spaces, with no hidden characters.`;
}
