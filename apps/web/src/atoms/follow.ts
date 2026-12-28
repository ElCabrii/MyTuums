import { queryClientAtom } from "jotai-tanstack-query";
import { deleteApiV1UsersUserIdFollow, putApiV1UsersUserIdFollow } from "@/api/generated/api";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import { viewerIdAtom } from "@/atoms/session";
import {
  followedGamePlayersKeyPrefix,
  isUserGamingKey,
  postListQueryKeyPrefix,
  postListQueryOptions,
} from "@/lib/query-definitions";
import {
  beginFollowPatch,
  dropFollowedGamePlayer,
  readCachedIsFollowing,
  reconcileFollow,
  restoreFollowCaches,
} from "@/lib/follow-cache";

/**
 * Follows or unfollows one person. A person's follow state is cached in five
 * shapes at once: their profile (a flat object), any follower/following list
 * they appear in (paginated), any search row, and any ranked-feed suggestion
 * row. All are patched locally (see `lib/follow-cache.ts`). What the follow lets
 * the viewer *see* can't be patched — the Following feed, and that person's
 * private posts and gaming accounts — so success invalidates it.
 */
export const toggleFollowAtomFamily = optimisticToggleFamily("follow", (get, userId) => {
  const queryClient = get(queryClientAtom);
  const viewerId = get(viewerIdAtom);
  // Whether the last follow click raised the viewer's own following count: only
  // if their profile was loaded by then.
  let countedOnViewer = false;
  // Whether the clicks being answered include an unfollow.
  let unfollowed = false;

  return {
    isOn: () => readCachedIsFollowing(queryClient, userId),
    request: (following) => {
      if (following) return putApiV1UsersUserIdFollow(userId);
      unfollowed = true;
      return deleteApiV1UsersUserIdFollow(userId);
    },
    patch: (following) => {
      const snapshot = beginFollowPatch(queryClient, { userId, viewerId, following });
      if (following) countedOnViewer = snapshot.viewerFollowingDelta !== undefined;
      return () => restoreFollowCaches(queryClient, snapshot);
    },
    reconcile: (result) => {
      reconcileFollow(queryClient, result, countedOnViewer ? viewerId : undefined);
      if (!result.viewerIsFollowing) dropFollowedGamePlayer(queryClient, result.userId);
      // A request changes no membership: the Following feed has no new posts to
      // fetch until the request is accepted (issue #328). Asking again after an
      // unfollow is different: that person's posts have already left the feed.
      const feedUnchanged = result.requested && !unfollowed;
      unfollowed = false;
      if (feedUnchanged) return;
      void queryClient.invalidateQueries({ queryKey: followedGamePlayersKeyPrefix });
      // Only followers see a person's private posts (issue #328) and the gaming
      // accounts shared with followers, so their open profile changes too.
      void queryClient.invalidateQueries({
        queryKey: [...postListQueryKeyPrefix, { authorId: result.userId }],
      });
      void queryClient.invalidateQueries({
        predicate: ({ queryKey }) => isUserGamingKey(queryKey),
      });
      // Following someone changes *which posts belong in the Following feed*,
      // and there is no way to synthesise their posts client-side, so unlike
      // every other cache here this one has to be refetched. Invalidation keeps
      // its rendered rows in place while an active feed refreshes in the
      // background; resetting would flash the skeleton. The global timeline and
      // reply lists are left alone: at most a private post is late there. The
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
