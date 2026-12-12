import { atomWithInfiniteQuery, atomWithMutation, queryClientAtom } from "jotai-tanstack-query";
import type { QueryClient } from "@tanstack/react-query";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import {
  deleteApiV1MeFollowRequestsRequesterId,
  deleteApiV1UsersTargetIdFollowRequest,
  putApiV1MeFollowRequestsRequesterIdAccept,
} from "@/api/generated/api";
import {
  followRequestListQueryOptions,
  followRequestsQueryKeyPrefix,
  followersQueryKeyPrefix,
  followingQueryKeyPrefix,
  notificationUnreadCountQueryKeyPrefix,
  notificationsQueryKeyPrefix,
  profileQueryKeyPrefix,
  searchUsersQueryKeyPrefix,
} from "@/lib/query-definitions";
import { withdrawSuggestionRequest } from "@/lib/follow-cache";

/**
 * Inbound follow requests against the viewer's private account (issue #328),
 * newest first. One feed, no parameters — the viewer is the inbox.
 */
export const followRequestListAtom = atomWithInfiniteQuery((get) => ({
  ...followRequestListQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

function invalidateRequestCaches(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: followRequestsQueryKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: notificationsQueryKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: notificationUnreadCountQueryKeyPrefix });
  // Accepting grows the viewer's followerCount; rejecting/cancelling moves
  // `hasRequested` on the other party's cached rows. Both are profile-shaped,
  // so refetch profiles rather than patching them — requests are rare.
  void queryClient.invalidateQueries({ queryKey: profileQueryKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: followersQueryKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: followingQueryKeyPrefix });
}

/** Accepts a pending request — the requester becomes a follower. */
export const acceptFollowRequestAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ requesterId }: { requesterId: string }) =>
      putApiV1MeFollowRequestsRequesterIdAccept(requesterId),
    onSuccess: () => invalidateRequestCaches(queryClient),
  };
});

/** Rejects a pending request — the row goes away, no edge. */
export const rejectFollowRequestAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ requesterId }: { requesterId: string }) =>
      deleteApiV1MeFollowRequestsRequesterId(requesterId),
    onSuccess: () => invalidateRequestCaches(queryClient),
  };
});

/** Withdraws the viewer's own outgoing request. */
export const cancelFollowRequestAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: ({ targetId }: { targetId: string }) =>
      deleteApiV1UsersTargetIdFollowRequest(targetId),
    onSuccess: (_data, variables) => {
      invalidateRequestCaches(queryClient);
      // The cancelled row was outgoing — the target's profile button flips
      // back to Follow, which lives under the same profile/list keys above.
      // The requester's own Following feed is unaffected (a request was never
      // a membership), so no feed invalidation is needed.
      void queryClient.invalidateQueries({ queryKey: searchUsersQueryKeyPrefix });
      // A requested suggestion row flips back to Follow in place — patched,
      // not refetched, so the pinned Discover snapshot never moves.
      withdrawSuggestionRequest(queryClient, variables.targetId);
    },
  };
});
