import { atomWithMutation, atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { orpc, retryUnlessClientError } from "@/lib/orpc";
import {
  notificationUnreadCountQueryKeyPrefix,
  notificationsQueryKeyPrefix,
  postListQueryKeyPrefix,
  threadQueryKeyPrefix,
} from "@/lib/query-definitions";
import type { QueryFunctionContext } from "@tanstack/react-query";

export const pendingVideosAtom = atomWithQuery((get) => {
  const queryClient = get(queryClientAtom);
  const options = orpc.video.pending.queryOptions({ input: {} });
  return {
    ...options,
    enabled: get(protectedProductReadyAtom),
    retry: retryUnlessClientError,
    // Poll only while something is processing; every submit and cancel path
    // invalidates this key, which restarts the poll (see atoms/composer.ts).
    refetchInterval: (query: { state: { data?: readonly unknown[] } }) =>
      query.state.data?.length ? 5000 : false,
    queryFn: async (context: QueryFunctionContext<typeof options.queryKey>) => {
      const previous = queryClient.getQueryData(options.queryKey);
      const pending = await options.queryFn(context);
      if (previous?.some((item) => !pending.some((next) => next.videoId === item.videoId))) {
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
      return pending;
    },
  };
});

export const cancelPendingVideoAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return orpc.video.cancel.mutationOptions({
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.video.pending.key() }),
  });
});
