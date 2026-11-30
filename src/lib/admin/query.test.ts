import { describe, expect, it } from "vitest";
import { libraryHref, parseLibraryQuery } from "./query";

describe("library query", () => {
  it("round-trips through the URL", () => {
    const q = parseLibraryQuery({
      q: "abba",
      channel: "UCabc",
      lang: "th",
      state: "hidden",
      page: "3",
    });
    expect(q).toEqual({
      query: "abba",
      channelId: "UCabc",
      language: "th",
      state: "hidden",
      page: 3,
    });
    expect(libraryHref(q)).toBe("/admin?q=abba&channel=UCabc&lang=th&state=hidden&page=3");
  });

  it("takes every song language, Indonesian included, and none", () => {
    for (const lang of ["en", "th", "id", "other", "none"])
      expect(parseLibraryQuery({ lang }).language).toBe(lang);
  });

  it("falls back to defaults on junk", () => {
    expect(
      parseLibraryQuery({ lang: "xx", state: "drop table", page: "-1", channel: "a b" }),
    ).toEqual({
      query: "",
      channelId: null,
      language: "any",
      state: "all",
      page: 1,
    });
    expect(libraryHref(parseLibraryQuery({}))).toBe("/admin");
  });
});
