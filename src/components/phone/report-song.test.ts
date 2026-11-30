import { describe, expect, it } from "vitest";
import { cleanNote, REASON_LABELS } from "./report-song";
import { REPORT_REASONS } from "@/lib/room/types";

describe("report note", () => {
  it("never holds more than 200 characters", () => {
    expect(cleanNote("x".repeat(250))).toHaveLength(200);
  });
  it("drops control characters but keeps tabs and line breaks", () => {
    expect(cleanNote("ad\u0007vert\tbefore\nthe song\u000b")).toBe("advert\tbefore\nthe song");
  });
});

describe("report reasons", () => {
  it("has a plain label for every reason in the contract", () => {
    for (const r of REPORT_REASONS) expect(REASON_LABELS[r]).toBeTruthy();
  });
});
