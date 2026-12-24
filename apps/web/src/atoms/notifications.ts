import {
  atomWithInfiniteQuery,
  atomWithMutation,
  atomWithQuery,
  queryClientAtom,
} from "jotai-tanstack-query";
import type { NotificationItem, NotificationListPage } from "@/lib/api-types";
import { removeRows, restoreRows } from "@/lib/optimistic-rows";
import type { RemovedRow } from "@/lib/optimistic-rows";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { viewerIdAtom } from "@/atoms/session";
import {
  notificationUnreadCountQueryKeyPrefix,
  notificationsListQueryOptions,
  notificationsQueryKeyPrefix,
  unreadNotificationCountQueryOptions,
} from "@/lib/query-definitions";
import {
  deleteApiV1Notifications,
  deleteApiV1NotificationsId,
  putApiV1NotificationsRead,
} from "@/api/generated/api";
import type { PutApiV1NotificationsRead200 } from "@/api/generated/model";

/**
 * The notification surface's client state (issue #259): one feed atom for the
 * `/notifications` page, one count atom for the header badge, one mutation
 * that stamps everything the page just showed as read.
 *
 * There is one list with no scope parameters. Sign-out clears its data with
 * the QueryClient, just like the unread-count query.
 */
export const notificationsFeedAtom = atomWithInfiniteQuery((get) => ({
  ...notificationsListQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * The unread badge. Mounts with the header (signed-in chrome only), so the
 * query never fires for a signed-out visitor the server would refuse anyway.
 */
export const unreadCountAtom = atomWithQuery((get) => ({
  ...unreadNotificationCountQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * Marks every unread notification read. Fired once by the notifications page
 * on mount; idempotent server-side, so a refresh re-firing it is a no-op that
 * returns zero.
 *
 * On success both caches are PATCHED rather than invalidated: the mutation's
 * own answer is authoritative for exactly the state those caches hold — every
 * loaded row is now read, and the unread count is now zero — so refetching
 * both (what invalidation did, 0.4.0's audit finding) duplicated the page's
 * traffic for data the client can derive. In-flight reads are cancelled before
 * patching so an older response cannot restore unread state. An initial list
 * with no cached data restarts after cancellation so it can still load.
 */
export const markAllReadAtom = atomWithMutation<
  PutApiV1NotificationsRead200,
  Record<string, never>,
  Error,
  void
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: () => putApiV1NotificationsRead(),
    onSuccess: async () => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: notificationsQueryKeyPrefix }),
        queryClient.cancelQueries({ queryKey: notificationUnreadCountQueryKeyPrefix }),
      ]);
      // `setQueriesData` (plural) so every infinite-query page count under
      // the bare prefix — however many pages are loaded — flips in one pass.
      queryClient.setQueriesData<{ pages: Array<{ items: NotificationItem[] }> }>(
        { queryKey: notificationsQueryKeyPrefix },
        (data) =>
          data
            ? {
                ...data,
                pages: data.pages.map((page) => ({
                  ...page,
                  items: page.items.map((item) => ({ ...item, read: true })),
                })),
              }
            : data,
      );
      queryClient.setQueryData(notificationUnreadCountQueryKeyPrefix, { unreadCount: 0 });
      await queryClient.refetchQueries({
        queryKey: notificationsQueryKeyPrefix,
        type: "active",
        predicate: (query) => query.state.data === undefined,
      });
    },
  };
});

type NotificationListCache = {
  pages: NotificationListPage[];
  pageParams: unknown[];
};

type NotificationListSnapshot = Array<[readonly unknown[], NotificationListCache | undefined]>;

function notificationKey(item: NotificationItem): string {
  return item.id;
}

interface DeleteNotificationVariables {
  id: string;
}

/**
 * Removes one notification row from every loaded list page (issue #330).
 *
 * Optimistic: the row leaves the page on click and returns only if the
 * server refuses. The badge is NOT patched optimistically — its damped tick
 * count cannot be derived from one row (two same-actor rows can share one
 * tick), so success invalidates it and the header refetches the truth.
 * Rollback rides on mutation-level `onError` (see
 * `src/atoms/optimistic-toggle.ts`): the action below is write-only, so
 * per-call callbacks would never fire. It runs only for the viewer who clicked:
 * signing out cannot cancel a request, and by the time this one fails the list
 * may be the next person's (like issue #408).
 */
export const deleteNotificationAtom = atomWithMutation<
  { success: true; id: string },
  DeleteNotificationVariables,
  Error,
  { viewerId: string | undefined; removed: Array<RemovedRow<NotificationItem>> }
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: (variables) => deleteApiV1NotificationsId(variables.id),
    onMutate: (variables) => {
      // Cancels in-flight reads first (inside `removeRows`), like
      // `beginPostPatch`: a refetch landing after the patch would overwrite
      // the removal with pre-click server state.
      const removed = removeRows<NotificationItem>(
        queryClient,
        notificationsQueryKeyPrefix,
        notificationKey,
        (item) => item.id === variables.id,
      );
      return { viewerId: get(viewerIdAtom), removed };
    },
    onError: (_error, _variables, context) => {
      if (!context || context.viewerId !== get(viewerIdAtom)) return;
      // Only this row returns; rows another delete removed, or that arrived
      // since, stay as the cache holds them now.
      restoreRows(queryClient, context.removed, notificationKey);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: notificationUnreadCountQueryKeyPrefix });
    },
  };
});

/**
 * Empties the inbox (issue #330). The list clears optimistically; the badge
 * is authoritative at zero on success — an empty inbox has no ticks under any
 * damping. Same mutation-level rollback contract as the single delete above.
 */
export const clearAllNotificationsAtom = atomWithMutation<
  { deletedCount: number },
  Record<string, never>,
  Error,
  { viewerId: string | undefined; snapshot: NotificationListSnapshot }
>((get) => {
  const queryClient = get(queryClientAtom);

  return {
    mutationFn: () => deleteApiV1Notifications(),
    onMutate: () => {
      // Same cancel-before-snapshot as the single delete above.
      void queryClient.cancelQueries({ queryKey: notificationsQueryKeyPrefix });
      const previous = queryClient.getQueriesData<NotificationListCache>({
        queryKey: notificationsQueryKeyPrefix,
      });
      const snapshot: NotificationListSnapshot = previous.map(([queryKey, data]) => [
        queryKey,
        data,
      ]);
      // Collapse to one empty page with no cursor: keeping each page's
      // `nextCursor` would offer "load more" on an empty inbox.
      queryClient.setQueriesData<NotificationListCache>(
        { queryKey: notificationsQueryKeyPrefix },
        (data) =>
          data ? { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] } : data,
      );
      return { viewerId: get(viewerIdAtom), snapshot };
    },
    onError: (_error, _variables, context) => {
      if (!context || context.viewerId !== get(viewerIdAtom)) return;
      for (const [queryKey, data] of context.snapshot) {
        queryClient.setQueryData(queryKey, data);
      }
    },
    onSuccess: () => {
      queryClient.setQueryData(notificationUnreadCountQueryKeyPrefix, { unreadCount: 0 });
      // Refetch the emptied list so post-clear arrivals appear without a
      // remount — the optimistic collapse above is the instant feedback.
      void queryClient.invalidateQueries({ queryKey: notificationsQueryKeyPrefix });
    },
  };
});
