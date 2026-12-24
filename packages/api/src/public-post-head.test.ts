import { expect, it } from "vitest";
import { truncate } from "./public-post-head.js";

it("never cuts an emoji in half at the limit", () => {
  // An emoji is two UTF-16 units, and the cut falls after unit 67: shared links
  // once ended in half of one, which every app draws as a broken character.
  expect(truncate(`${"a".repeat(66)}😀bc`, 68)).toBe(`${"a".repeat(66)}…`);
  expect(truncate(`${"a".repeat(65)}😀bcd`, 68)).toBe(`${"a".repeat(65)}😀…`);
  expect(truncate(`${"a".repeat(66)}😀`, 68)).toBe(`${"a".repeat(66)}😀`);
});
