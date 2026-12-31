import { describe, expect, it } from "vitest";
import { isNewerAppVersion, shouldShowChangelog } from "@/lib/changelog";

describe("isNewerAppVersion", () => {
  it.each([
    ["0.5.0", null, true],
    ["0.5.0", "0.4.9", true],
    ["0.10.0", "0.9.9", true],
    ["1.0.0", "0.10.0", true],
    ["0.5.0", "0.5.0", false],
    ["0.4.9", "0.5.0", false],
    ["not-a-version", "0.5.0", false],
    ["0.5.0", "not-a-version", true],
  ])("compares %s against %s", (candidate, seen, expected) => {
    expect(isNewerAppVersion(candidate, seen)).toBe(expected);
  });
});

describe("shouldShowChangelog", () => {
  it.each([
    ["a newer announced release", "0.20.0", "0.19.0", true],
    ["the release already seen", "0.20.0", "0.20.0", false],
    ["an older one, after a quiet release or a rollback", "0.20.0", "0.20.1", false],
    ["a device that has seen nothing yet", "0.20.0", null, false],
    ["no announced release", null, "0.19.0", false],
  ])("decides for %s", (_case, announcedVersion, seenVersion, expected) => {
    expect(shouldShowChangelog({ announcedVersion, seenVersion })).toBe(expected);
  });
});
