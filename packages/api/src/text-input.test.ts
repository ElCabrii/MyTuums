import { expect, it } from "vitest";
import { z } from "zod";
import { textInput } from "./text-input.js";

it("keeps the limit the website counts, where one emoji is two characters", () => {
  const input = textInput(z.string().trim().max(10));
  expect(input.safeParse("😀".repeat(5)).success).toBe(true);
  expect(input.safeParse("😀".repeat(6)).success).toBe(false);
  expect(input.safeParse(` ${"a".repeat(10)} `).success).toBe(true);
  expect(input.safeParse("a".repeat(11)).success).toBe(false);
});
