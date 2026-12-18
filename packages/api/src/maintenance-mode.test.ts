import { describe, expect, it } from "vitest";
import { isWritesBlocked, MAINTENANCE_MODE } from "./maintenance.js";

describe("maintenance mode", () => {
  it("reads only the one on value", () => {
    expect(MAINTENANCE_MODE).toBe("MAINTENANCE_MODE");
    expect(isWritesBlocked("writes-blocked")).toBe(true);
    expect(isWritesBlocked("off")).toBe(false);
    expect(isWritesBlocked(undefined)).toBe(false);
  });
});
