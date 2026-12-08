import { describe, expect, it } from "vitest";
import { isFixtureNow } from "./fixture-clock.js";

describe("isFixtureNow", () => {
  it("normalizes the D1 capture day but not seeded dates", () => {
    expect(isFixtureNow(Date.parse("2026-12-07T15:03:02.438Z"))).toBe(true);
    expect(isFixtureNow(Date.parse("2026-10-01T00:00:00.000Z"))).toBe(false);
  });
});
