import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { QueryClient } from "@tanstack/react-query";
import { installTestRestFetch } from "@/api/rest-client";
import type { GamePageData } from "@/lib/api-types";
import {
  gameFavoritesQueryOptions,
  gameListQueryOptions,
  gameQueryOptions,
} from "@/lib/query-definitions";
import { clearGameFamilies, toggleFavoriteAtomFamily } from "@/atoms/games";

/**
 * The REST transport is the seam (plan 004 step 7): the atoms call the
 * generated favorites pair, which calls `restFetch`. Each test sets the
 * answer for the next call and reads the recorded requests, so the
 * optimistic-patch contract is asserted without a mocked module.
 */
type FavoriteAnswer = { slug: string; favoriteCount: number; viewerHasFavoritedGame: boolean };

const requests: { url: string; method: string }[] = [];
let putAnswer: () => Promise<FavoriteAnswer> = () => new Promise(() => {});
const deleteAnswer: () => Promise<FavoriteAnswer> = () => new Promise(() => {});

installTestRestFetch((url: string, options: RequestInit) => {
  const method = options.method ?? "GET";
  requests.push({ url, method });
  return method === "DELETE" ? deleteAnswer() : putAnswer();
});

function makeGame(overrides: Partial<GamePageData> & { slug: string }): GamePageData {
  return {
    name: "Hades",
    summary: null,
    coverMediaPath: null,
    firstReleaseYear: 2020,
    firstReleaseDate: 1577836800,
    hypeCount: 0,
    genres: [],
    platforms: [],
    favoriteCount: 0,
    viewerHasFavoritedGame: false,
    ...overrides,
  };
}

function freshStoreWithGame(game: GamePageData) {
  const store = createStore();
  const queryClient = new QueryClient();
  store.set(queryClientAtom, queryClient);
  queryClient.setQueryData(gameQueryOptions(game.slug).queryKey, game);
  return { store, queryClient };
}

function readCachedGame(queryClient: QueryClient, slug: string): GamePageData | undefined {
  return queryClient.getQueryData<GamePageData>(gameQueryOptions(slug).queryKey);
}

describe("toggleFavoriteAtomFamily", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("lands the optimistic patch synchronously, before the mutationFn resolves", () => {
    const { store, queryClient } = freshStoreWithGame(
      makeGame({ slug: "hades", favoriteCount: 4, viewerHasFavoritedGame: false }),
    );
    putAnswer = () => new Promise(() => {});

    store.set(toggleFavoriteAtomFamily("hades"));

    const patched = readCachedGame(queryClient, "hades");
    expect(patched?.viewerHasFavoritedGame).toBe(true);
    expect(patched?.favoriteCount).toBe(5);
  });

  it("rolls back a rejected mutation", async () => {
    const { store, queryClient } = freshStoreWithGame(
      makeGame({ slug: "hades", favoriteCount: 4, viewerHasFavoritedGame: false }),
    );
    putAnswer = () => Promise.reject(new Error("network down"));

    store.set(toggleFavoriteAtomFamily("hades"));
    expect(readCachedGame(queryClient, "hades")?.viewerHasFavoritedGame).toBe(true);

    await vi.waitFor(() => {
      expect(readCachedGame(queryClient, "hades")?.viewerHasFavoritedGame).toBe(false);
    });
    expect(readCachedGame(queryClient, "hades")?.favoriteCount).toBe(4);
  });

  it("drops a superseded response instead of flickering back", async () => {
    const { store, queryClient } = freshStoreWithGame(
      makeGame({ slug: "hades", favoriteCount: 4, viewerHasFavoritedGame: false }),
    );

    let resolveFavorite!: (value: FavoriteAnswer) => void;
    putAnswer = () =>
      new Promise((resolve) => {
        resolveFavorite = resolve;
      });

    // Favorite, then unfavorite before the first round trip resolves.
    store.set(toggleFavoriteAtomFamily("hades"));
    store.set(toggleFavoriteAtomFamily("hades"));
    expect(readCachedGame(queryClient, "hades")?.viewerHasFavoritedGame).toBe(false);

    // The mutationFn call is deferred past a microtask boundary (the
    // synchronous-patch test above), so `resolveFavorite` only exists once
    // the promise executor has actually run.
    await vi.waitFor(() =>
      expect(requests).toContainEqual(expect.objectContaining({ method: "PUT" })),
    );
    resolveFavorite({ slug: "hades", favoriteCount: 5, viewerHasFavoritedGame: true });
    await vi.waitFor(() => {
      // The unfavorite mutation never resolves in this test, so the only
      // writer after the late confirmation would be its onSuccess — dropped.
      expect(requests).toContainEqual(expect.objectContaining({ method: "DELETE" }));
    });
    expect(readCachedGame(queryClient, "hades")?.viewerHasFavoritedGame).toBe(false);
  });

  it("marks every cached favorites rail and games listing stale once a favorite lands", async () => {
    const { store, queryClient } = freshStoreWithGame(makeGame({ slug: "hades" }));
    const railKey = gameFavoritesQueryOptions("alice").queryKey;
    const listKey = gameListQueryOptions({ sort: "favorites" }).queryKey;
    const unrelatedKey = gameQueryOptions("celeste").queryKey;
    queryClient.setQueryData(railKey, { pages: [], pageParams: [] });
    queryClient.setQueryData(listKey, { pages: [], pageParams: [] });
    queryClient.setQueryData(unrelatedKey, makeGame({ slug: "celeste" }));
    putAnswer = () =>
      Promise.resolve({ slug: "hades", favoriteCount: 5, viewerHasFavoritedGame: true });

    store.set(toggleFavoriteAtomFamily("hades"));

    await vi.waitFor(() => expect(queryClient.getQueryState(railKey)?.isInvalidated).toBe(true));
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
  });

  it("clearGameFamilies drops every family it owns", () => {
    const { store } = freshStoreWithGame(makeGame({ slug: "hades" }));
    store.set(toggleFavoriteAtomFamily("hades"));
    expect(toggleFavoriteAtomFamily.getParams()).toContain("hades");

    clearGameFamilies();
    expect([...toggleFavoriteAtomFamily.getParams()]).toEqual([]);
  });
});
