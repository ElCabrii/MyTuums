import { queryClientAtom } from "jotai-tanstack-query";
import { deleteApiV1UsersUserIdFollow, putApiV1UsersUserIdFollow } from "@/api/generated/api";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import { viewerIdAtom } from "@/atoms/session";
import { postListQueryOptions } from "@/lib/query-definitions";
import {
  beginFollowPatch,
  readCachedIsFollowing,
  reconcileFollow,
  restoreFollowCaches,
} from "@/lib/follow-cache";

/**
 * Follows or unfollows one person. A person's follow state is cached in five
 * shapes at once: their profile (a flat object), any follower/following list
 * they appear in (paginated), any search row, and any ranked-feed suggestion
 * row. All are patched locally (see `lib/follow-cache.ts`). The Following
 * *feed* is the cache that can't be patched, so success invalidates it.
 */
export const toggleFollowAtomFamily = optimisticToggleFamily("follow", (get, userId) => {
  const queryClient = get(queryClientAtom);
  const viewerId = get(viewerIdAtom);

  return {
    isOn: () => readCachedIsFollowing(queryClient, userId),
    request: (following) =>
      following ? putApiV1UsersUserIdFollow(userId) : deleteApiV1UsersUserIdFollow(userId),
    patch: (following) => {
      const snapshot = beginFollowPatch(queryClient, { userId, viewerId, following });
      return () => restoreFollowCaches(queryClient, snapshot);
    },
    reconcile: (result) => {
      reconcileFollow(queryClient, result, viewerId);
      // A request changes no membership: the Following feed has no new posts to
      // fetch until the request is accepted (issue #328).
      if (result.requested) return;
      // Following someone changes *which posts belong in the Following feed*,
      // and there is no way to synthesise their posts client-side, so unlike
      // every other cache here this one has to be refetched. Invalidation keeps
      // its rendered rows in place while an active feed refreshes in the
      // background; resetting would flash the skeleton. The global timeline,
      // profile feeds and reply lists do not depend on this relationship. The
      // ranked feed (issue #305) refetches against its pinned snapshot, so the
      // order holds while membership updates. `exact` needs one call per key: the
      // chronological one is the fallback when a feed cannot be ranked.
      for (const input of [{ feed: "following", ranked: true }, { feed: "following" }] as const) {
        void queryClient.invalidateQueries({
          queryKey: postListQueryOptions(input).queryKey,
          exact: true,
        });
      }
    },
  };
});

/** Drops every entry this family has created. See `clearPostFeedFamily`. */
export function clearFollowFamilies(): void {
  for (const key of toggleFollowAtomFamily.getParams()) toggleFollowAtomFamily.remove(key);
}
