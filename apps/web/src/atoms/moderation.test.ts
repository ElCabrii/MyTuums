import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

installModerationRest();

import { QueryObserver } from "@tanstack/react-query";
import type { BlockedUser } from "@/lib/api-types";
import { moderationApi } from "@/test/moderation-rest";
import {
  blockedUsersKeyPrefix,
  conversationsQueryOptions,
  followedGamePlayersKeyPrefix,
  followRequestsQueryKeyPrefix,
  messageRequestsQueryOptions,
  messagesUnreadQueryOptions,
  moderationAuditLogKeyPrefix,
  moderationCaseKeyPrefix,
  moderationQueueKeyPrefix,
  moderationTeamKeyPrefix,
  notificationsQueryKeyPrefix,
  notificationUnreadCountQueryKeyPrefix,
  followersQueryKeyPrefix,
  followingQueryKeyPrefix,
  postListQueryKeyPrefix,
  profileQueryKeyPrefix,
  searchPostsQueryKeyPrefix,
  searchTypeaheadQueryKeyPrefix,
  searchUsersQueryKeyPrefix,
  threadQueryKeyPrefix,
} from "@/lib/query-definitions";
import {
  appealReasonAtom,
  appealReviewFamily,
  banUserAtom,
  blockAtom,
  blockedUsersAtom,
  caseBanReasonAtom,
  caseDialogAtom,
  caseRemoveReasonAtom,
  clearModerationFamilies,
  reportAtom,
  reportReasonAtom,
  resolveAtom,
  roleSelectAtom,
  setRoleDialogAtom,
  setTeamSearchAtom,
  teamSearchInputAtom,
  unblockAtom,
} from "@/atoms/moderation";
// `onSuccess` reaches the app's ONE store's client (via `get(queryClientAtom)`
// inside the mutation atom), so the sweep is only observable on the singleton
// wiring — same reasoning as reply-composer.test.ts.
import { store as singletonStore } from "@/lib/store";
import { queryClient as singletonQueryClient } from "@/lib/query-client";
import { sessionAtom } from "@/atoms/session";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { installModerationRest } from "@/test/moderation-rest";

function makeBlockedUser(overrides: Partial<BlockedUser> & { id: string }): BlockedUser {
  return {
    name: "Blocked Person",
    username: "blocked",
    displayUsername: "blocked",
    image: null,
    bio: null,
    bannerImage: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    isPrivate: false,
    blockedAt: new Date("2026-02-01T00:00:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  // The blocked list query lives on the singleton client — leaving it cached
  // would leak test 1's row into test 2.
  singletonQueryClient.clear();
  vi.restoreAllMocks();
});

describe("blockedUsersAtom", () => {
  beforeEach(() => {
    // The blocked list stays idle until the session is ready (issue #353) —
    // drive a complete session and pre-seed the singleton store with it so
    // the atom mounts already-enabled instead of flipping mid-test (a flip
    // would refetch and break the exact call counts below).
    const session = signedInSession();
    setTestSession(session);
    // SAFETY: the complete session the fake store holds — the moderation
    // atoms read only whether the viewer may fire, never the store identity.
    singletonStore.set(sessionAtom, session as never);
  });

  it("loads the viewer's blocked users through the shared query client", async () => {
    moderationApi.listBlocked.mockResolvedValue({
      items: [makeBlockedUser({ id: "blocked-1" })],
    });

    const unsub = singletonStore.sub(blockedUsersAtom, () => {});
    // Wait for the data itself, not just the call: the fetch starts before
    // the resolved value lands in the atom.
    await vi.waitFor(() => {
      expect(singletonStore.get(blockedUsersAtom).data?.items).toHaveLength(1);
    });
    unsub();
  });

  it("unblocking sweeps the blocked list — the cached row is invalidated, not patched", async () => {
    moderationApi.listBlocked.mockResolvedValue({
      items: [makeBlockedUser({ id: "blocked-1" })],
    });
    moderationApi.unblockUser.mockResolvedValue({ userId: "blocked-1", blocked: false });

    const unsub = singletonStore.sub(blockedUsersAtom, () => {});
    await vi.waitFor(() => {
      expect(singletonStore.get(blockedUsersAtom).data?.items).toHaveLength(1);
    });

    // Fire the write-only mutation atom the same way the settings section
    // does — `useAtomValue(...).mutate(...)`.
    const invalidateSpy = vi.spyOn(singletonQueryClient, "invalidateQueries");
    const mutationUnsub = singletonStore.sub(unblockAtom, () => {});
    singletonStore.get(unblockAtom).mutate({ userId: "blocked-1" });

    // The success sweep must hit the list's own key — the spy pattern from
    // reply-composer.test.ts's post-list and thread assertions. Unblocking
    // clears the row server-side, so the mounted list has to refetch rather
    // than be patched (the same reason every viewer-scoped cache is swept).
    await vi.waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: blockedUsersKeyPrefix }),
    );
    // The profile cache is swept too: blocking from the profile kebab severs
    // the follow server-side, and the page being viewed must not keep lying
    // about follow state (issue #38 review).
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: profileQueryKeyPrefix });
    expect(moderationApi.unblockUser).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/v1/me/blocks/blocked-1" }),
    );

    // And the invalidation actually refetches the mounted list — the row the
    // settings page renders is gone without any manual refresh.
    await vi.waitFor(() => expect(moderationApi.listBlocked).toHaveBeenCalledTimes(2));

    unsub();
    mutationUnsub();
  });
});

describe("moderation action cache sweeps", () => {
  it.each([
    ["Blocking", blockAtom],
    ["Unblocking", unblockAtom],
  ])(
    "%s refreshes the badges, inbox, requests and notifications on screen",
    async (_name, atom) => {
      moderationApi.blockUser.mockResolvedValue({ userId: "user-2", blocked: true });
      moderationApi.unblockUser.mockResolvedValue({ userId: "user-2", blocked: false });
      const surfaces = [
        messagesUnreadQueryOptions().queryKey,
        notificationUnreadCountQueryKeyPrefix,
        conversationsQueryOptions().queryKey,
        messageRequestsQueryOptions().queryKey,
        notificationsQueryKeyPrefix,
        followRequestsQueryKeyPrefix,
      ].map((queryKey) => {
        const queryFn = vi.fn(() => Promise.resolve("fresh"));
        const observer = new QueryObserver(singletonQueryClient, {
          queryKey,
          queryFn,
          initialData: "stale",
          staleTime: Infinity,
        });
        return { queryFn, unsubscribe: observer.subscribe(() => {}) };
      });
      const mutationUnsub = singletonStore.sub(atom, () => {});
      singletonStore.get(atom).mutate({ userId: "user-2" });

      await vi.waitFor(() =>
        expect(surfaces.map(({ queryFn }) => queryFn.mock.calls.length)).toEqual([
          1, 1, 1, 1, 1, 1,
        ]),
      );

      for (const { unsubscribe } of surfaces) unsubscribe();
      mutationUnsub();
    },
  );

  it("banning sweeps the same visibility caches a block does — the moderator's own feeds must drop the target (issue #50)", async () => {
    moderationApi.banUser.mockResolvedValue({ userId: "bad-actor", banned: true });

    const invalidateSpy = vi.spyOn(singletonQueryClient, "invalidateQueries");
    const mutationUnsub = singletonStore.sub(banUserAtom, () => {});
    singletonStore.get(banUserAtom).mutate({ userId: "bad-actor", reason: "spam" });

    // The moderation sweep first — wait for any one of its keys, then the
    // rest of the calls are already synchronous.
    await vi.waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationQueueKeyPrefix }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationCaseKeyPrefix });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationAuditLogKeyPrefix });

    // The point of the shared helper: a ban hides the target from EVERY
    // viewer (`effectivelyBanned`), so the acting moderator's feeds, search
    // and follow caches must refetch — the exact key set `blockAtom` sweeps.
    // Every call carries exactly one argument (the options object), hence the
    // non-null assertion.
    const swept = new Set(invalidateSpy.mock.calls.map(([args]) => args!.queryKey));
    expect(swept).toEqual(
      new Set([
        moderationQueueKeyPrefix,
        moderationCaseKeyPrefix,
        moderationAuditLogKeyPrefix,
        postListQueryKeyPrefix,
        threadQueryKeyPrefix,
        searchPostsQueryKeyPrefix,
        searchUsersQueryKeyPrefix,
        searchTypeaheadQueryKeyPrefix,
        followersQueryKeyPrefix,
        followingQueryKeyPrefix,
        profileQueryKeyPrefix,
        blockedUsersKeyPrefix,
        followedGamePlayersKeyPrefix,
        followRequestsQueryKeyPrefix,
        notificationsQueryKeyPrefix,
        notificationUnreadCountQueryKeyPrefix,
        // Private messages, matched by a predicate instead of a key.
        undefined,
      ]),
    );

    mutationUnsub();
  });

  it("overturning an appeal sweeps the union of all three inverses — post, visibility, and team (issue #50)", async () => {
    moderationApi.reviewAppeal.mockResolvedValue({
      appealId: "appeal-1",
      status: "overturned",
    });

    const invalidateSpy = vi.spyOn(singletonQueryClient, "invalidateQueries");
    const mutationUnsub = singletonStore.sub(appealReviewFamily("appeal-1"), () => {});
    singletonStore
      .get(appealReviewFamily("appeal-1"))
      .mutate({ appealId: "appeal-1", outcome: "overturned" });

    await vi.waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationQueueKeyPrefix }),
    );

    // The result only says "overturned", not which action was reversed, so
    // the sweep must cover all three: a post removal (post surfaces), a
    // suspension/ban (the full visibility sweep), and a role change (team).
    const swept = new Set(invalidateSpy.mock.calls.map(([args]) => args!.queryKey));
    expect(swept).toEqual(
      new Set([
        moderationQueueKeyPrefix,
        moderationCaseKeyPrefix,
        moderationAuditLogKeyPrefix,
        moderationTeamKeyPrefix,
        postListQueryKeyPrefix,
        threadQueryKeyPrefix,
        searchPostsQueryKeyPrefix,
        searchUsersQueryKeyPrefix,
        searchTypeaheadQueryKeyPrefix,
        followersQueryKeyPrefix,
        followingQueryKeyPrefix,
        profileQueryKeyPrefix,
        blockedUsersKeyPrefix,
        followedGamePlayersKeyPrefix,
        followRequestsQueryKeyPrefix,
        notificationsQueryKeyPrefix,
        notificationUnreadCountQueryKeyPrefix,
        // Private messages, matched by a predicate instead of a key.
        undefined,
      ]),
    );

    mutationUnsub();
  });

  it("resolving a case invalidates the audit log — the action wrote a `case_resolved` row (issue #50)", async () => {
    moderationApi.resolve.mockResolvedValue({
      targetType: "post",
      targetId: "post-1",
      resolved: 1,
    });

    const invalidateSpy = vi.spyOn(singletonQueryClient, "invalidateQueries");
    const mutationUnsub = singletonStore.sub(resolveAtom, () => {});
    singletonStore
      .get(resolveAtom)
      .mutate({ targetType: "post", targetId: "post-1", outcome: "dismissed" });

    await vi.waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationAuditLogKeyPrefix }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationQueueKeyPrefix });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationCaseKeyPrefix });

    mutationUnsub();
  });

  it("reporting refreshes the reporter's own queue (issue #50)", async () => {
    moderationApi.report.mockResolvedValue({ reported: true });

    const invalidateSpy = vi.spyOn(singletonQueryClient, "invalidateQueries");
    const mutationUnsub = singletonStore.sub(reportAtom, () => {});
    singletonStore
      .get(reportAtom)
      .mutate({ targetType: "post", targetId: "post-1", reason: "spam" });

    await vi.waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: moderationQueueKeyPrefix }),
    );

    mutationUnsub();
  });
});

describe("clearModerationFamilies", () => {
  it("closes the open dialogs and empties the drafts and team search, so the next person starts clean", () => {
    singletonStore.set(caseDialogAtom, { targetType: "post", targetId: "post-1" });
    singletonStore.set(setRoleDialogAtom, { userId: "u1", handle: "kim", currentRole: "user" });
    singletonStore.set(caseRemoveReasonAtom, "half-typed reason");
    singletonStore.set(caseBanReasonAtom, "another draft");
    singletonStore.set(reportReasonAtom, "harassment");
    singletonStore.set(appealReasonAtom, "why I think the removal was wrong");
    singletonStore.set(roleSelectAtom, "moderator");
    singletonStore.set(setTeamSearchAtom, "kim");

    clearModerationFamilies();

    expect(singletonStore.get(caseDialogAtom)).toBeNull();
    expect(singletonStore.get(setRoleDialogAtom)).toBeNull();
    expect(singletonStore.get(caseRemoveReasonAtom)).toBe("");
    expect(singletonStore.get(caseBanReasonAtom)).toBe("");
    expect(singletonStore.get(reportReasonAtom)).toBe("");
    expect(singletonStore.get(appealReasonAtom)).toBe("");
    expect(singletonStore.get(roleSelectAtom)).toBe("");
    expect(singletonStore.get(teamSearchInputAtom)).toBe("");
  });
});
