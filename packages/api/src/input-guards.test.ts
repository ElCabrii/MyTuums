import { describe, expect, it } from "vitest";
import { containsNul } from "./input-guards.js";

const NUL = "hello\u0000world";

describe("the central NUL input check", () => {
  it("finds a NUL at any depth, and skips bytes and non-plain values", () => {
    expect(containsNul(NUL)).toBe(true);
    expect(containsNul({ a: [1, { b: NUL }] })).toBe(true);
    expect(containsNul({ file: new File([new Uint8Array([0])], "a.png") })).toBe(false);
    expect(containsNul({ q: NUL })).toBe(true);
    expect(containsNul({ outer: { q: NUL } })).toBe(true);
    expect(containsNul({ a: 1, b: null })).toBe(false);
    expect(containsNul({ when: new Date(), map: new Map([["a", NUL]]) })).toBe(false);
    expect(containsNul({ words: "MYTUUMS_NUL_MARKER" })).toBe(false);
  });
});
