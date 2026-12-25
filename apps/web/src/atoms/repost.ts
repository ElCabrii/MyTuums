import { queryClientAtom } from "jotai-tanstack-query";
import { repostPost, unrepostPost } from "@/api/generated/api";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import { postListQueryKeyPrefix } from "@/lib/query-definitions";
import {
  beginPostPatch,
  readCachedPost,
  restorePosts,
  updatePostEverywhere,
} from "@/lib/post-cache";

/**
 * Reposts or unreposts one post. A repost is also a feed *event*, and success
 * in either direction changes the event list: a new repost belongs at the top
 * of the home feeds at the event's own timestamp, and an unrepost removes one
 * (the primary flow: unreposting from the "You reposted" card at the top of the
 * viewer's own home feed). The optimistic patch only flips the count and the
 * viewer flag. The event list is server-ordered, so success invalidates the
 * feed queries rather than trying to splice an event in or guess which cached
 * page holds one. A refetch landing mid-scroll is the same trade
 * `createPostAtom` makes for a fresh post.
 */
export const toggleRepostAtomFamily = optimisticToggleFamily("post-repost", (get, postId) => {
  const queryClient = get(queryClientAtom);

  return {
    isOn: () => readCachedPost(queryClient, postId)?.viewerHasReposted ?? false,
    request: (reposted) => (reposted ? repostPost(postId) : unrepostPost(postId)),
    patch: (reposted) => {
      const snapshot = beginPostPatch(queryClient, postId, "repost", (post) =>
        post.viewerHasReposted === reposted
          ? post
          : {
              ...post,
              viewerHasReposted: reposted,
              repostCount: post.repostCount + (reposted ? 1 : -1),
            },
      );
      return () => {
        if (snapshot) restorePosts(queryClient, snapshot);
      };
    },
    reconcile: (result) => {
      updatePostEverywhere(queryClient, result.postId, (post) => ({
        ...post,
        repostCount: result.repostCount,
        viewerHasReposted: result.viewerHasReposted,
      }));
      void queryClient.invalidateQueries({ queryKey: postListQueryKeyPrefix });
    },
  };
});

/** Drops every entry this family has created. See `clearPostFeedFamily`. */
export function clearRepostFamilies(): void {
  for (const key of toggleRepostAtomFamily.getParams()) toggleRepostAtomFamily.remove(key);
}
