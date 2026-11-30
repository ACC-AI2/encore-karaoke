import { describe, expect, it } from "vitest";
import cases from "../../../supabase/tests/name-cases.json";
import { cleanName, foldName, isReservedName, nameUnfit } from "./name-rules";

// The same table the SQL side runs (supabase/tests/party-rules.test.ts).
describe("name rules (the table both sides run)", () => {
  it.each(cases.map((c) => [JSON.stringify(c.name), c] as const))("%s", (_label, c) => {
    expect(nameUnfit(cleanName(c.name)), "unfit").toBe(c.unfit);
    expect(isReservedName(c.name), "reserved").toBe(c.reserved);
    if ("fold" in c) expect(foldName(c.name)).toBe(c.fold);
  });
});
