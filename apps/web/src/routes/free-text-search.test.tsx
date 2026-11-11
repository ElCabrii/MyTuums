import { describe, expect, it } from "vitest";
import { discoverSearchSchema } from "./discover";
import { searchPageSchema } from "./search";

/**
 * TanStack Router JSON-parses each query value before `validateSearch` sees
 * it, so a typed or shared `?q=2077` arrives as the number 2077 and `?q=true`
 * as a boolean. A free-text param must degrade rather than throw — a throw
 * lands the visitor on the router's error panel.
 */

describe("/discover search params", () => {
  it("keeps a numeric or boolean-looking value as its text", () => {
    expect(discoverSearchSchema.parse({ q: 2077, game: 2048 })).toEqual({
      q: "2077",
      game: "2048",
    });
    expect(discoverSearchSchema.parse({ q: true })).toEqual({ q: "true" });
  });

  it("keeps a string as typed, trimmed", () => {
    expect(discoverSearchSchema.parse({ q: " zelda  ", game: "halo" })).toEqual({
      q: "zelda",
      game: "halo",
    });
  });

  it("leaves an absent param absent", () => {
    expect(discoverSearchSchema.parse({})).toEqual({});
    expect(discoverSearchSchema.parse({ q: undefined })).toEqual({});
  });

  it("drops a value that is not text instead of throwing", () => {
    expect(discoverSearchSchema.parse({ q: { a: 1 }, game: [1, 2] })).toEqual({});
    expect(discoverSearchSchema.parse({ q: null })).toEqual({});
  });
});

describe("/search search params", () => {
  it("keeps a numeric or boolean-looking query as its text", () => {
    expect(searchPageSchema.parse({ q: 2077 })).toEqual({ q: "2077" });
    expect(searchPageSchema.parse({ q: true })).toEqual({ q: "true" });
  });

  it("keeps a string as typed, trimmed", () => {
    expect(searchPageSchema.parse({ q: " elden ring " })).toEqual({ q: "elden ring" });
  });

  it("drops an absent or non-text query", () => {
    expect(searchPageSchema.parse({})).toEqual({});
    expect(searchPageSchema.parse({ q: { a: 1 } })).toEqual({});
    expect(searchPageSchema.parse({ q: [1] })).toEqual({});
  });
});
