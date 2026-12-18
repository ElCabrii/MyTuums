import { describe, expect, it } from "vitest";
import { clientVersionError, clientVersionPattern } from "./client-version.js";

describe("native client version gate", () => {
  const minimums = { ios: "1.4.2", android: "2.0.0", desktop: "" };

  it("compares numeric components and SemVer prereleases against a release minimum", () => {
    expect(clientVersionError("ios/1.4.1", minimums)).toEqual({
      platform: "ios",
      minimum: "1.4.2",
    });
    expect(clientVersionError("ios/1.4.2", minimums)).toBeNull();
    expect(clientVersionError("ios/1.10.0", minimums)).toBeNull();
    expect(clientVersionError("ios/999999999.0.0", minimums)).toBeNull();
    expect(clientVersionError("ios/1.4.2+123", minimums)).toBeNull();
    expect(clientVersionError("ios/1.4.2-rc.1", minimums)).toEqual({
      platform: "ios",
      minimum: "1.4.2",
    });
    expect(clientVersionError("ios/1.4.2-rc.1+123", minimums)).toEqual({
      platform: "ios",
      minimum: "1.4.2",
    });
    expect(clientVersionError("ios/1.4.3-rc.1", minimums)).toBeNull();
    expect(clientVersionError("android/1.99.99", minimums)).toEqual({
      platform: "android",
      minimum: "2.0.0",
    });
    expect(clientVersionError("desktop/0.0.1", minimums)).toBeNull();
    expect(clientVersionError(null, minimums)).toBeNull();
  });

  it.each([
    "",
    "web/1.0.0",
    "ios/1.2",
    "ios/01.2.3",
    "ios/1.2.3-",
    "ios/1.2.3+",
    "ios/1.2.3-rc..1",
    "ios/1.2.3-01",
    "ios/1.2.3+foo..bar",
    "ios/1.2.3+foo_bar",
    "ios/1000000000.0.0",
    "ios/1.1000000000.0",
    "ios/1.0.1000000000",
    "ios/1.2.3, ios/1.2.3",
  ])("rejects malformed or unknown header %s even with no minimum", (header) => {
    expect(() => clientVersionError(header, {})).toThrow();
  });

  it("accepts 64 header characters and rejects 65 before parsing", () => {
    expect(clientVersionError(`ios/1.4.2+${"a".repeat(54)}`, minimums)).toBeNull();
    expect(() => clientVersionError(`ios/1.4.2+${"a".repeat(55)}`, minimums)).toThrow();
  });

  it("accepts only bounded plain releases for configured minimums", () => {
    expect(clientVersionPattern.test("999999999.0.0")).toBe(true);
    for (const minimum of ["1000000000.0.0", "1.4.2-rc.1", "1.4.2+123", "1.4.2\n"]) {
      expect(clientVersionPattern.test(minimum)).toBe(false);
    }
  });
});
