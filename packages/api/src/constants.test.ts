import { expect, it } from "vitest";
import { truncateText } from "./constants.js";

// The server's page titles once counted UTF-16 units and the web app's characters, so a
// shared link and the open tab could cut the same post at different places.
it("counts an emoji as one character and never cuts one in half", () => {
  expect(truncateText("😀".repeat(68), 68)).toBe("😀".repeat(68));
  expect(truncateText("😀".repeat(69), 68)).toBe(`${"😀".repeat(67)}…`);
  expect(truncateText(`${"a".repeat(66)}😀bc`, 68)).toBe(`${"a".repeat(66)}😀…`);
});

it("leaves no space before the ellipsis", () => {
  expect(truncateText(`${"a".repeat(66)} bcd`, 68)).toBe(`${"a".repeat(66)}…`);
});
