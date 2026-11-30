import { describe, expect, it } from "vitest";
import { hostKeyHash, readHostKeyFromUrl, stripHostKeyFromUrl } from "./device";

describe("host key in the URL", () => {
  it("is generated as a fragment", () => {
    expect(hostKeyHash("abc123")).toBe("#key=abc123");
  });

  it("is read from the fragment first, then from an old ?key= link", () => {
    expect(readHostKeyFromUrl({ hash: "#key=frag", search: "?key=query" })).toBe("frag");
    expect(readHostKeyFromUrl({ hash: "", search: "?player=fake&key=query" })).toBe("query");
    expect(readHostKeyFromUrl({ hash: "", search: "" })).toBeNull();
  });

  it("is stripped from the address bar, keeping everything else", () => {
    window.history.replaceState(null, "", "/tv/ABCD?player=fake&key=old#key=new");
    stripHostKeyFromUrl();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(
      "/tv/ABCD?player=fake",
    );
  });
});
