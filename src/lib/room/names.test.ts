import { describe, expect, it } from "vitest";
import { invalidNameText, nameProblem, OWN_NAME_PROBLEMS, SINGER_NAME_PROBLEMS } from "./names";

// Built from code points so this file itself has nothing hidden in it.
const ch = (code: number) => String.fromCharCode(code);
const ZWSP = ch(0x200b);
const SOFT_HYPHEN = ch(0xad);
const RLO = ch(0x202e);
const BOM = ch(0xfeff);
const WORD_JOINER = ch(0x2060);

describe("nameProblem (the server's name rules)", () => {
  it("passes ordinary names, Thai included", () => {
    expect(nameProblem("Nok")).toBeNull();
    expect(nameProblem("  Grandma  ")).toBeNull();
    expect(nameProblem("น้องนก")).toBeNull();
  });

  it("refuses empty and over-long names", () => {
    expect(nameProblem("   ")).toBe("empty");
    expect(nameProblem("x".repeat(31))).toBe("too_long");
    expect(nameProblem("x".repeat(30))).toBeNull();
  });

  it.each([
    ["zero-width space", `No${ZWSP}k`],
    ["soft hyphen", `No${SOFT_HYPHEN}k`],
    ["right-to-left override", `${RLO}Nok`],
    ["byte-order mark at the end (JS trims it, the server doesn't)", `Nok${BOM}`],
    ["word joiner", `N${WORD_JOINER}ok`],
    ["control character", `Nok${ch(7)}`],
  ])("refuses invisible characters: %s", (_label, name) => {
    expect(nameProblem(name)).toBe("invisible");
    expect(nameProblem(name, { reservedOk: true })).toBe("invisible");
  });

  it("refuses the carol and midnight marker names for guests only", () => {
    for (const name of ["Everyone", "everyone, last song", "ÉVERYONE!", "Nok (midnight)"]) {
      expect(nameProblem(name)).toBe("reserved");
      expect(nameProblem(name, { reservedOk: true })).toBeNull();
    }
    expect(nameProblem("Everyonesky")).toBeNull();
  });
});

describe("invalidNameText (words for an invalid_name refusal)", () => {
  it("names the broken rule when the phone can tell", () => {
    expect(invalidNameText("Everyone", OWN_NAME_PROBLEMS)).toMatch(/kept for the host/);
    expect(invalidNameText(`No${ZWSP}k`, SINGER_NAME_PROBLEMS)).toMatch(/hidden character/);
  });

  it("falls back to every rule in one line, never a bare 'something went wrong'", () => {
    expect(invalidNameText("Nok", OWN_NAME_PROBLEMS)).toMatch(/1 to 30 .*hidden characters/);
  });
});
