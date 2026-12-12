import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";
import { createStore } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { QueryClient } from "@tanstack/react-query";
import { installTestRestFetch } from "@/api/rest-client";

// The typeahead now calls the generated REST operation (plan 005 step 3), so
// the transport seam records requests instead of an oRPC fake procedure.
const typeaheadRequests: string[] = [];
installTestRestFetch((url: string) => {
  typeaheadRequests.push(url);
  return Promise.resolve({ users: [], games: [], posts: [] });
});

import {
  clearSearchFamilies,
  debounceMs,
  debouncedSearchQueryAtom,
  resetSearchAtomsAtom,
  searchInputAtom,
  searchPostsAtom,
  searchUsersAtom,
  setSearchQueryAtom,
  typeaheadAtom,
} from "@/atoms/search";
import { sessionAtom } from "@/atoms/session";
import { setTestSession, signedInSession } from "@/test/auth-fixture";

function freshStore() {
  // Product queries stay idle until the session is ready (issue #353) — the
  // typeahead tests drive a complete session and pre-seed the store with it
  // so the atoms mount already-enabled. Harmless for the pure debounce
  // tests, which never read the session.
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  store.set(queryClientAtom, new QueryClient());
  // SAFETY: the complete session the fake store holds — the search atoms
  // read only whether the viewer may fire, never the store identity.
  store.set(sessionAtom, session as never);
  return store;
}

describe("search input debounce", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the input box immediately and the debounced copy only after the delay", () => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "ali");

    expect(store.get(searchInputAtom)).toBe("ali");
    expect(store.get(debouncedSearchQueryAtom)).toBe("");

    vi.advanceTimersByTime(debounceMs - 1);
    expect(store.get(debouncedSearchQueryAtom)).toBe("");

    vi.advanceTimersByTime(1);
    expect(store.get(debouncedSearchQueryAtom)).toBe("ali");
  });

  it("a second keystroke supersedes the first — only the final value lands", () => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "a");
    vi.advanceTimersByTime(100);
    store.set(setSearchQueryAtom, "ab");

    vi.advanceTimersByTime(debounceMs);
    expect(store.get(debouncedSearchQueryAtom)).toBe("ab");

    // The first keystroke's timer was cancelled, so it must not land late
    // with the superseded value.
    vi.advanceTimersByTime(debounceMs);
    expect(store.get(debouncedSearchQueryAtom)).toBe("ab");
  });

  it("trims the query before it reaches the request atoms", () => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "  alice  ");

    vi.advanceTimersByTime(debounceMs);

    expect(store.get(searchInputAtom)).toBe("  alice  ");
    expect(store.get(debouncedSearchQueryAtom)).toBe("alice");
  });

  it("turns whitespace-only input into an empty, disabled query", () => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "   \t");

    vi.advanceTimersByTime(debounceMs);

    expect(store.get(debouncedSearchQueryAtom)).toBe("");
  });

  it.each(["", "   "])("clearing search to %j immediately stops the previous query", (value) => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "alice");
    vi.advanceTimersByTime(debounceMs);
    store.set(setSearchQueryAtom, "alicia");
    store.set(setSearchQueryAtom, value);

    expect(store.get(debouncedSearchQueryAtom)).toBe("");
    vi.advanceTimersByTime(debounceMs);
    expect(store.get(debouncedSearchQueryAtom)).toBe("");
  });

  it("resetSearchAtomsAtom clears a pending timer and both values", () => {
    const store = freshStore();
    store.set(setSearchQueryAtom, "a");
    vi.advanceTimersByTime(100);

    store.set(resetSearchAtomsAtom);

    expect(store.get(searchInputAtom)).toBe("");
    expect(store.get(debouncedSearchQueryAtom)).toBe("");

    // The cancelled timer must never land the value it was carrying.
    vi.advanceTimersByTime(1000);
    expect(store.get(debouncedSearchQueryAtom)).toBe("");
  });
});

describe("typeaheadAtom", () => {
  beforeEach(() => {
    typeaheadRequests.length = 0;
    // Self-contained regardless of test order — the debounce describe above
    // leaves fake timers behind until its own afterEach runs.
    vi.useRealTimers();
  });

  it("stays idle for an empty query — no request ever leaves", () => {
    const store = freshStore();
    const unsub = store.sub(typeaheadAtom, () => {});

    expect(typeaheadRequests).toHaveLength(0);
    expect(store.get(typeaheadAtom).isPending).toBe(true);
    expect(store.get(typeaheadAtom).fetchStatus).toBe("idle");

    unsub();
  });

  it("fires once the debounced query lands — the gate is not a total disable", async () => {
    const store = freshStore();
    const unsub = store.sub(typeaheadAtom, () => {});

    store.set(setSearchQueryAtom, "alice");
    expect(typeaheadRequests).toHaveLength(0);

    await vi.waitFor(() => {
      expect(typeaheadRequests).toContain("/api/v1/search/typeahead?q=alice");
    });

    unsub();
  });
});

describe("clearSearchFamilies", () => {
  it("empties both families — the same query produces brand new atoms afterwards", () => {
    const usersBefore = searchUsersAtom("x");
    const postsBefore = searchPostsAtom("x");

    clearSearchFamilies();

    expect(searchUsersAtom("x")).not.toBe(usersBefore);
    expect(searchPostsAtom("x")).not.toBe(postsBefore);
  });

  it("canonicalizes equivalent queries to the same family atoms", () => {
    expect(searchUsersAtom(" alice ")).toBe(searchUsersAtom("alice"));
    expect(searchPostsAtom(" alice ")).toBe(searchPostsAtom("alice"));
  });
});
