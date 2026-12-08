import { describe, it, expect } from "vitest";
import { checkLimits } from "../src/limits/limits.js";

describe("checkLimits", () => {
  it("returns max_turns when turns reach the limit", () => {
    expect(checkLimits({ turns: 200, costUsd: 0, elapsedMin: 1 }, { maxTurns: 200 })).toEqual({ reason: "max_turns", value: 200 });
  });
  it("returns max_cost and max_minutes", () => {
    expect(checkLimits({ turns: 1, costUsd: 2.5, elapsedMin: 1 }, { maxCostUsd: 2 })).toEqual({ reason: "max_cost", value: 2 });
    expect(checkLimits({ turns: 1, costUsd: 0, elapsedMin: 31 }, { maxMinutes: 30 })).toEqual({ reason: "max_minutes", value: 30 });
  });
  it("returns null below limits or with none set", () => {
    expect(checkLimits({ turns: 199, costUsd: 1, elapsedMin: 1 }, { maxTurns: 200, maxCostUsd: 2, maxMinutes: 30 })).toBeNull();
    expect(checkLimits({ turns: 999, costUsd: 999, elapsedMin: 999 }, {})).toBeNull();
  });
});
