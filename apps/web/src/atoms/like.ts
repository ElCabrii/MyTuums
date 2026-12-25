import { queryClientAtom } from "jotai-tanstack-query";
import { likePost, unlikePost } from "@/api/generated/api";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import {
  beginPostPatch,
  readCachedPost,
  restorePosts,
  updatePostEverywhere,
} from "@/lib/post-cache";

/**
 * Likes or unlikes one post. Per post rather than per component: the same post
 * can render in the home feed and a profile feed at once, and the two cards
 * must share one queue of clicks.
 */
export const toggleLikeAtomFamily = optimisticToggleFamily("post-like", (get, postId) => {
  const queryClient = get(queryClientAtom);

  return {
    isOn: () => readCachedPost(queryClient, postId)?.viewerHasLiked ?? false,
    request: (liked) => (liked ? likePost(postId) : unlikePost(postId)),
    patch: (liked) => {
      const snapshot = beginPostPatch(queryClient, postId, "like", (post) =>
        post.viewerHasLiked === liked
          ? post
          : { ...post, viewerHasLiked: liked, likeCount: post.likeCount + (liked ? 1 : -1) },
      );
      return () => {
        if (snapshot) restorePosts(queryClient, snapshot);
      };
    },
    // Both directions return the authoritative count, so success reconciles
    // from the response instead of invalidating and refetching every feed.
    reconcile: (result) => {
      updatePostEverywhere(queryClient, result.postId, (post) => ({
        ...post,
        likeCount: result.likeCount,
        viewerHasLiked: result.viewerHasLiked,
      }));
    },
  };
});

/** Drops every entry this family has created. See `clearPostFeedFamily`. */
export function clearLikeFamilies(): void {
  for (const key of toggleLikeAtomFamily.getParams()) toggleLikeAtomFamily.remove(key);
}
