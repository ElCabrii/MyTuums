import { atomWithMutation, atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import {
  cancelVideoUpload,
  getListPendingVideosQueryKey,
  getListPendingVideosQueryOptions,
  listPendingVideos,
} from "@/api/generated/api";
import { orpc, retryUnlessClientError } from "@/lib/orpc";
import {
  notificationUnreadCountQueryKeyPrefix,
  notificationsQueryKeyPrefix,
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
    refetchInterval: (query: { state: { data?: readonly unknown[] } }) =>
      query.state.data?.length ? 5000 : false,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const previous = queryClient.getQueryData(options.queryKey);
      const pending = await listPendingVideos({ signal });
      if (previous?.some((item) => !pending.some((next) => next.videoId === item.videoId))) {
        await Promise.all([
          // Ranked feeds pin a snapshot. Invalidation would fetch that old
          // snapshot again and make the just-published pending card disappear.
          queryClient.resetQueries({ queryKey: orpc.post.list.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.post.thread.key() }),
          // A published video can arrive as a notification; both REST keys
          // (list and badge) sit under separate paths, so sweep each.
          queryClient.invalidateQueries({ queryKey: notificationsQueryKeyPrefix }),
          queryClient.invalidateQueries({ queryKey: notificationUnreadCountQueryKeyPrefix }),
        ]);
      }
      return pending;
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
