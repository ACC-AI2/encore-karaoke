import { describe, expect, it } from "vitest";
import { DEFAULT_UNITS_BUDGET, parseUnitsBudget, routeUnitsStop } from "./budget";
import { DEFAULT_BUDGETS } from "./sync";

describe("ENCORE_UNITS_BUDGET", () => {
  it("defaults to 9,000 and is what DEFAULT_BUDGETS (worker, admin) use", () => {
    expect(parseUnitsBudget(undefined)).toBe(9000);
    expect(parseUnitsBudget("  ")).toBe(DEFAULT_UNITS_BUDGET);
    expect(DEFAULT_BUDGETS.units).toBe(9000);
  });

  it("accepts a whole number from 100 to 10,000", () => {
    expect(parseUnitsBudget("5000")).toBe(5000);
    for (const bad of ["99", "10001", "9000.5", "-1", "nine", "9e3"])
      expect(() => parseUnitsBudget(bad), bad).toThrow(/ENCORE_UNITS_BUDGET/);
  });

  it("routes stop at 6,000, or two thirds of a lower budget", () => {
    expect(routeUnitsStop(9000)).toBe(6000);
    expect(routeUnitsStop(10000)).toBe(6000);
    expect(routeUnitsStop(3000)).toBe(2000);
  });
});
