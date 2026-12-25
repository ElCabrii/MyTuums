import { queryClientAtom } from "jotai-tanstack-query";
import { bookmarkPost, unbookmarkPost } from "@/api/generated/api";
import { optimisticToggleFamily } from "@/atoms/optimistic-toggle";
import { postListQueryOptions } from "@/lib/query-definitions";
import {
  beginPostPatch,
  readCachedPost,
  removePostFromBookmarksFeed,
  restorePosts,
  updatePostEverywhere,
} from "@/lib/post-cache";

/**
 * Saves or unsaves one post. A bookmark is private state with no public count,
 * so success confirms the flag and updates the saved list.
 */
export const toggleBookmarkAtomFamily = optimisticToggleFamily("post-bookmark", (get, postId) => {
  const queryClient = get(queryClientAtom);

  return {
    isOn: () => readCachedPost(queryClient, postId)?.viewerHasBookmarked ?? false,
    request: (bookmarked) => (bookmarked ? bookmarkPost(postId) : unbookmarkPost(postId)),
    patch: (bookmarked) => {
      const snapshot = beginPostPatch(queryClient, postId, "bookmark", (post) =>
        post.viewerHasBookmarked === bookmarked
          ? post
          : { ...post, viewerHasBookmarked: bookmarked },
      );
      return () => {
        if (snapshot) restorePosts(queryClient, snapshot);
      };
    },
    reconcile: (result) => {
      updatePostEverywhere(queryClient, result.postId, (post) => ({
        ...post,
        viewerHasBookmarked: result.viewerHasBookmarked,
      }));
      if (result.viewerHasBookmarked) {
        // Navigation can load the saved list before this write completes.
        // Cancel even an unfinished first read, then fetch the server's ordering.
        const queryKey = postListQueryOptions({ feed: "bookmarks" }).queryKey;
        void queryClient.cancelQueries({ queryKey });
        void queryClient.invalidateQueries({ queryKey });
      } else {
        // The saved list updates on the click itself. Dropping rows cannot
        // break its paging: the cursors are the server's, stored per page.
        removePostFromBookmarksFeed(queryClient, result.postId);
      }
    },
  };
});

/** Drops every entry this family has created. See `clearPostFeedFamily`. */
export function clearBookmarkFamilies(): void {
  for (const key of toggleBookmarkAtomFamily.getParams()) toggleBookmarkAtomFamily.remove(key);
}
