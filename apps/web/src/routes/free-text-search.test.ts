import { describe, expect, it } from "vitest";
import { Route as discoverRoute } from "./discover";
import { Route as searchRoute } from "./search";

/**
 * TanStack Router JSON-parses each query value before `validateSearch` sees
 * it, so a typed or shared `?q=2077` arrives as the number 2077 and `?q=true`
 * as a boolean. A free-text param must degrade rather than throw — a throw
 * lands the visitor on the router's error panel.
 */
const validateDiscover = (search: Record<string, unknown>) =>
  discoverRoute.options.validateSearch(search);
const validateSearch = (search: Record<string, unknown>) =>
  searchRoute.options.validateSearch(search);

describe("/discover search params", () => {
  it("keeps a numeric or boolean-looking value as its text", () => {
    expect(validateDiscover({ q: 2077, game: 2048 })).toEqual({ q: "2077", game: "2048" });
    expect(validateDiscover({ q: true })).toEqual({ q: "true" });
  });

  it("keeps a string as typed, trimmed", () => {
    expect(validateDiscover({ q: " zelda  ", game: "halo" })).toEqual({
      q: "zelda",
      game: "halo",
    });
  });

  it("leaves an absent param absent", () => {
    expect(validateDiscover({})).toEqual({});
    expect(validateDiscover({ q: undefined })).toEqual({});
  });

  it("drops a value that is not text instead of throwing", () => {
    expect(validateDiscover({ q: { a: 1 }, game: [1, 2] })).toEqual({});
    expect(validateDiscover({ q: null })).toEqual({});
  });
});

describe("/search search params", () => {
  it("keeps a numeric or boolean-looking query as its text", () => {
    expect(validateSearch({ q: 2077 })).toEqual({ q: "2077" });
    expect(validateSearch({ q: true })).toEqual({ q: "true" });
  });

  it("keeps a string as typed, trimmed", () => {
    expect(validateSearch({ q: " elden ring " })).toEqual({ q: "elden ring" });
  });

  it("drops an absent, blank or non-text query", () => {
    expect(validateSearch({})).toEqual({});
    expect(validateSearch({ q: "   " })).toEqual({});
    expect(validateSearch({ q: { a: 1 } })).toEqual({});
    expect(validateSearch({ q: [1] })).toEqual({});
  });
});
