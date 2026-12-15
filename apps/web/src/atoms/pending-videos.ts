import { atomWithMutation, atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import {
  cancelVideoUpload,
  getListPendingVideosQueryKey,
  getListPendingVideosQueryOptions,
  listPendingVideos,
} from "@/api/generated/api";
import type { ListPendingVideos200 } from "@/api/generated/model";
import { retryUnlessClientError } from "@/lib/api-types";
import {
  notificationUnreadCountQueryKeyPrefix,
  notificationsQueryKeyPrefix,
  postListQueryKeyPrefix,
  threadQueryKeyPrefix,
} from "@/lib/query-definitions";

export const pendingVideosAtom = atomWithQuery((get) => {
  const queryClient = get(queryClientAtom);
  const options = getListPendingVideosQueryOptions();
  return {
    ...options,
    enabled: get(protectedProductReadyAtom),
    retry: retryUnlessClientError,
    // Poll only while something is processing; every submit and cancel path
    // invalidates this key, which restarts the poll (see atoms/composer.ts).
    refetchInterval: (query: { state: { data?: { items: readonly unknown[] } } }) =>
      query.state.data?.items.length ? 5000 : false,
    // The cache keeps the wire page; callers read the rows.
    select: (page: ListPendingVideos200) => page.items,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const previous = queryClient.getQueryData(options.queryKey);
      const page = await listPendingVideos({ signal });
      if (
        previous?.items.some((item) => !page.items.some((next) => next.videoId === item.videoId))
      ) {
        await Promise.all([
          // Ranked feeds pin a snapshot. Invalidation would fetch that old
          // snapshot again and make the just-published pending card disappear.
          queryClient.resetQueries({ queryKey: postListQueryKeyPrefix }),
          queryClient.invalidateQueries({ queryKey: threadQueryKeyPrefix }),
          // A published video can arrive as a notification; both REST keys
          // (list and badge) sit under separate paths, so sweep each.
          queryClient.invalidateQueries({ queryKey: notificationsQueryKeyPrefix }),
          queryClient.invalidateQueries({ queryKey: notificationUnreadCountQueryKeyPrefix }),
        ]);
      }
      return page;
    },
  };
});

export const cancelPendingVideoAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ videoId }: { videoId: string }) => cancelVideoUpload(videoId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: getListPendingVideosQueryKey() }),
  };
});
