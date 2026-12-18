import { describe, expect, it } from "vitest";
import { clientVersionError } from "./client-version.js";

describe("native client version gate", () => {
  const minimums = { ios: "1.4.2", android: "2.0.0", desktop: "" };

  it("compares all three numeric components without integer overflow", () => {
    expect(clientVersionError("ios/1.4.1", minimums)).toEqual({
      platform: "ios",
      minimum: "1.4.2",
    });
    expect(clientVersionError("ios/1.4.2", minimums)).toBeNull();
    expect(clientVersionError("ios/1.10.0", minimums)).toBeNull();
    expect(clientVersionError("ios/999999999999999999999.0.0", minimums)).toBeNull();
    expect(clientVersionError("android/1.99.99", minimums)).toEqual({
      platform: "android",
      minimum: "2.0.0",
    });
    expect(clientVersionError("desktop/0.0.1", minimums)).toBeNull();
    expect(clientVersionError(null, minimums)).toBeNull();
  });

  it.each(["", "web/1.0.0", "ios/1.2", "ios/01.2.3", "ios/1.2.3-beta", "ios/1.2.3, ios/1.2.3"])(
    "rejects malformed or unknown header %s even with no minimum",
    (header) => {
      expect(() => clientVersionError(header, {})).toThrow();
    },
  );
});
