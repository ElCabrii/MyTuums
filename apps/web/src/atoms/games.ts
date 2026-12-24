import { atomFamily } from "jotai-family";
import { atomWithInfiniteQuery, atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import { protectedProductReadyAtom, publicReadReadyAtom } from "@/atoms/query-readiness";
import { deleteApiV1MeFavoriteGamesSlug, putApiV1MeFavoriteGamesSlug } from "@/api/generated/api";
import { type GamePageData } from "@/lib/api-types";
import {
  gameFavoritesQueryOptions,
  gameListQueryKeyPrefix,
  gameListQueryOptions,
  gameQueryOptions,
  isFavoritesRailKey,
  type GameListParams,
} from "@/lib/query-definitions";

/**
 * The game directory's atoms (issue #314, stages 2–3): one page atom per
 * slug, one list family per (sort, query) pair, the favorite toggle, and the
 * profile rail's read.
 *
 * The LIST is public data with no viewer-relative field, so its family
 * deliberately skips the sign-out sweep (the `linkCardAtom` precedent). The
 * PAGE atom carries `viewerHasFavoritedGame`, and the favorite family holds
 * the clicks still waiting for an answer — both viewer-owned, both swept
 * (`clearGameFamilies`, registered in `session-teardown.ts`). The RAIL is
 * another user's showcase with no viewer-relative field; it skips the sweep
 * like the list does.
 */

/**
 * Encodes list params into the family key string — `postFeedFamily`'s
 * layout rule: the constrained field first, the free-text query LAST and
 * `decode`'s split consuming only the leading delimiter, so a query
 * containing `|` survives the round trip instead of being truncated.
 */
function encodeGameListParams({ sort, q }: GameListParams): string {
  const trimmed = q?.trim();
  return trimmed ? `${sort}|${trimmed}` : sort;
}

function decodeGameListParams(key: string): GameListParams {
  const separator = key.indexOf("|");
  if (separator === -1) {
    // SAFETY: encode only ever writes one of the four literal sorts here.
    return { sort: key as GameListParams["sort"] };
  }
  return {
    // SAFETY: the leading segment is one of the four literal sorts by
    // construction — the only delimiter-free keys encode() writes.
    sort: key.slice(0, separator) as GameListParams["sort"],
    q: key.slice(separator + 1),
  };
}

const gameListFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    ...gameListQueryOptions(decodeGameListParams(key)),
    enabled: get(publicReadReadyAtom),
  })),
);

/** The infinite-query atom for one (sort, query) directory listing. */
export function gameListAtom(params: GameListParams) {
  return gameListFamily(encodeGameListParams(params));
}

/** One game's public page, shared by every component reading that slug. */
export const gamePageAtomFamily = atomFamily((slug: string) =>
  atomWithQuery((get) => ({ ...gameQueryOptions(slug), enabled: get(publicReadReadyAtom) })),
);

/** One profile's favorites rail (Q25) — covers plus names, paginated for the full list. */
export const gameFavoritesAtomFamily = atomFamily((username: string) =>
  atomWithInfiniteQuery((get) => ({
    ...gameFavoritesQueryOptions(username),
    enabled: get(protectedProductReadyAtom),
  })),
);

/**
 * Adds one game to the viewer's favorites, or takes it out. Both directions
 * return the authoritative count, so success reconciles the page from the
 * response; the rail and the favorites-sorted listings are other queries, simply
 * invalidated and cheap to refetch on next view.
 */
export const toggleFavoriteAtomFamily = optimisticToggleFamily("game-favorite", (get, slug) => {
  const queryClient = get(queryClientAtom);
  const { queryKey } = gameQueryOptions(slug);

  return {
    isOn: () => queryClient.getQueryData<GamePageData>(queryKey)?.viewerHasFavoritedGame ?? false,
    request: (favorited) =>
      favorited ? putApiV1MeFavoriteGamesSlug(slug) : deleteApiV1MeFavoriteGamesSlug(slug),
    patch: (favorited) => {
      // Cancellation is fire-and-forget: the read and the write below run
      // back-to-back with no await between them, so a refetch cannot land in
      // that gap and poison the rollback.
      void queryClient.cancelQueries({ queryKey });
      const before = queryClient.getQueryData<GamePageData>(queryKey);
      if (!before || before.viewerHasFavoritedGame === favorited) return () => {};
      queryClient.setQueryData<GamePageData>(queryKey, {
        ...before,
        viewerHasFavoritedGame: favorited,
        favoriteCount: before.favoriteCount + (favorited ? 1 : -1),
      });
      return () => {
        queryClient.setQueryData<GamePageData>(queryKey, before);
      };
    },
    reconcile: (result) => {
      queryClient.setQueryData<GamePageData>(queryKey, (current) =>
        current
          ? {
              ...current,
              favoriteCount: result.favoriteCount,
              viewerHasFavoritedGame: result.viewerHasFavoritedGame,
            }
          : current,
      );
      void queryClient.invalidateQueries({
        predicate: (query) => isFavoritesRailKey(query.queryKey),
      });
      void queryClient.invalidateQueries({ queryKey: gameListQueryKeyPrefix });
    },
  };
});

/** Sweeps the viewer-owned families at sign-out — see the module doc. */
export function clearGameFamilies(): void {
  for (const key of gamePageAtomFamily.getParams()) gamePageAtomFamily.remove(key);
  for (const key of toggleFavoriteAtomFamily.getParams()) toggleFavoriteAtomFamily.remove(key);
}
