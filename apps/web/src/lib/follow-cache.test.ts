import { describe, expect, it } from "vitest";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import {
  type PostListPage,
  type Profile,
  type SearchUser,
  type SearchUsersPage,
  type UserListPage,
  type UserSummary,
} from "@/lib/api-types";
import {
  followersQueryKey,
  followingQueryKey,
  postListQueryKeyPrefix,
  profileQueryKey,
  searchUsersQueryOptions,
} from "@/lib/query-definitions";
import {
  patchFollowState,
  queryHoldsSuggestions,
  readCachedIsFollowing,
  reconcileFollow,
  restoreFollowCaches,
  snapshotFollowCaches,
  withdrawSuggestionRequest,
} from "@/lib/follow-cache";
import {
  makePostListPage,
  makeProfile,
  makeRanking,
  makeRankSuggestion,
  makeUserSummary,
} from "@/test/factories";
import type { RankingSuggestion } from "@/lib/ranking";

function makeSummary(
  overrides: Partial<UserSummary> & { id: string; username: string },
): UserSummary {
  return makeUserSummary({
    name: overrides.username,
    displayUsername: overrides.username,
    ...overrides,
  });
}

function listPage(items: UserSummary[]): InfiniteData<UserListPage> {
  return { pages: [{ items, nextCursor: null }], pageParams: [undefined] };
}

function makeSearchUser(
  overrides: Partial<SearchUser> & { id: string; username: string },
): SearchUser {
  return {
    name: overrides.username,
    displayUsername: overrides.username,
    image: null,
    bio: null,
    bannerImage: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    isPrivate: false,
    viewerIsFollowing: false,
    hasRequested: false,
    ...overrides,
  };
}

function searchUsersPage(items: SearchUser[]): InfiniteData<SearchUsersPage> {
  return { pages: [{ items, nextCursor: null }], pageParams: [undefined] };
}

function suggestionPages(items: RankingSuggestion[]): InfiniteData<PostListPage> {
  return {
    pages: [makePostListPage({ ranking: makeRanking({ suggestions: items }) })],
    pageParams: [undefined],
  };
}

const profileKey = (username: string) => profileQueryKey(username);
const followersKey = (username: string) => followersQueryKey(username);
const followingKey = (username: string) => followingQueryKey(username);

describe("patchFollowState", () => {
  it("moves followerCount and flips viewerIsFollowing on the TARGET's profile, and followingCount on the VIEWER's own — never bleeding into each other", () => {
    const queryClient = new QueryClient();
    const target = makeProfile({
      id: "target-1",
      username: "target",
      followerCount: 5,
      followingCount: 2,
      viewerIsFollowing: false,
    });
    const viewer = makeProfile({
      id: "viewer-1",
      username: "viewer",
      followerCount: 3,
      followingCount: 10,
      viewerIsFollowing: false,
    });
    queryClient.setQueryData(profileKey("target"), target);
    queryClient.setQueryData(profileKey("viewer"), viewer);

    patchFollowState(queryClient, { userId: "target-1", viewerId: "viewer-1", following: true });

    const patchedTarget = queryClient.getQueryData<Profile>(profileKey("target"));
    expect(patchedTarget?.followerCount).toBe(6);
    expect(patchedTarget?.viewerIsFollowing).toBe(true);
    // The target's OWN following count is untouched — only their follower count moved.
    expect(patchedTarget?.followingCount).toBe(2);

    const patchedViewer = queryClient.getQueryData<Profile>(profileKey("viewer"));
    expect(patchedViewer?.followingCount).toBe(11);
    // The viewer's follower count and viewerIsFollowing (they don't follow themselves) are untouched.
    expect(patchedViewer?.followerCount).toBe(3);
    expect(patchedViewer?.viewerIsFollowing).toBe(false);
  });

  it("flips viewerIsFollowing on matching search.users rows, touching no counts", () => {
    const queryClient = new QueryClient();
    const searchKey = searchUsersQueryOptions("target").queryKey;
    queryClient.setQueryData(
      searchKey,
      searchUsersPage([
        makeSearchUser({ id: "target-1", username: "target", viewerIsFollowing: false }),
        makeSearchUser({ id: "other-1", username: "other", viewerIsFollowing: true }),
      ]),
    );

    patchFollowState(queryClient, { userId: "target-1", viewerId: "viewer-1", following: true });

    const data = queryClient.getQueryData<InfiniteData<SearchUsersPage>>(searchKey);
    expect(data?.pages[0]?.items.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(true);
    // The other row is untouched, and search rows carry no counts to move.
    expect(data?.pages[0]?.items.find((i) => i.id === "other-1")?.viewerIsFollowing).toBe(true);
  });

  it("clamps followerCount and followingCount at 0 on unfollow", () => {
    const queryClient = new QueryClient();
    const target = makeProfile({ id: "target-1", username: "target", followerCount: 0 });
    const viewer = makeProfile({ id: "viewer-1", username: "viewer", followingCount: 0 });
    queryClient.setQueryData(profileKey("target"), target);
    queryClient.setQueryData(profileKey("viewer"), viewer);

    patchFollowState(queryClient, { userId: "target-1", viewerId: "viewer-1", following: false });

    expect(queryClient.getQueryData<Profile>(profileKey("target"))?.followerCount).toBe(0);
    expect(queryClient.getQueryData<Profile>(profileKey("viewer"))?.followingCount).toBe(0);
  });

  it("flips viewerIsFollowing on matching ranked suggestion rows, leaving the post items alone", () => {
    const queryClient = new QueryClient();
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      rankedKey,
      suggestionPages([
        makeRankSuggestion({ id: "target-1", username: "target", viewerIsFollowing: false }),
        makeRankSuggestion({ id: "other-1", username: "other", viewerIsFollowing: true }),
      ]),
    );

    patchFollowState(queryClient, { userId: "target-1", viewerId: "viewer-1", following: true });

    const data = queryClient.getQueryData<InfiniteData<PostListPage>>(rankedKey);
    const suggestions = data?.pages[0]?.ranking?.suggestions ?? [];
    expect(suggestions.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(true);
    expect(suggestions.find((i) => i.id === "other-1")?.viewerIsFollowing).toBe(true);
  });

  it("patches the matching item in both follower and following list caches, leaving other items alone", () => {
    const queryClient = new QueryClient();
    const target = makeSummary({ id: "target-1", username: "target", viewerIsFollowing: false });
    const other = makeSummary({ id: "other-1", username: "other", viewerIsFollowing: false });

    queryClient.setQueryData(followersKey("someone"), listPage([target, other]));
    queryClient.setQueryData(followingKey("someone-else"), listPage([other, target]));

    patchFollowState(queryClient, { userId: "target-1", viewerId: "viewer-1", following: true });

    const followers = queryClient.getQueryData<InfiniteData<UserListPage>>(followersKey("someone"));
    expect(followers?.pages[0]?.items.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(
      true,
    );
    expect(followers?.pages[0]?.items.find((i) => i.id === "other-1")?.viewerIsFollowing).toBe(
      false,
    );

    const following = queryClient.getQueryData<InfiniteData<UserListPage>>(
      followingKey("someone-else"),
    );
    expect(following?.pages[0]?.items.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(
      true,
    );
    expect(following?.pages[0]?.items.find((i) => i.id === "other-1")?.viewerIsFollowing).toBe(
      false,
    );
  });
});

describe("readCachedIsFollowing", () => {
  it("reads from the profile cache first", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      profileKey("target"),
      makeProfile({ id: "target-1", username: "target", viewerIsFollowing: true }),
    );
    // A stale/contradictory list entry — profile must win.
    queryClient.setQueryData(
      followersKey("someone"),
      listPage([makeSummary({ id: "target-1", username: "target", viewerIsFollowing: false })]),
    );

    expect(readCachedIsFollowing(queryClient, "target-1")).toBe(true);
  });

  it("falls back to the follower/following list caches when no profile is cached", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      followingKey("someone"),
      listPage([makeSummary({ id: "target-1", username: "target", viewerIsFollowing: true })]),
    );

    expect(readCachedIsFollowing(queryClient, "target-1")).toBe(true);
  });

  // The search page renders live follow buttons off `search.users` rows
  // (user-list.tsx), and a user who appears ONLY there has no profile or
  // follower-list cache entry yet. The direction must come from that row or
  // every click on a search-result button would be treated as "follow" —
  // making unfollow from search results impossible.
  it("falls back to the search.users cache when the person appears only there", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      searchUsersQueryOptions("target").queryKey,
      searchUsersPage([
        makeSearchUser({ id: "target-1", username: "target", viewerIsFollowing: true }),
      ]),
    );

    expect(readCachedIsFollowing(queryClient, "target-1")).toBe(true);
  });

  // The ranked Discover feed renders live follow buttons off its suggestion
  // rows (who-to-follow.tsx), and a candidate who appears ONLY there has no
  // profile, list or search cache entry yet. The direction must come from
  // that row or every click on a suggestion button would be treated as
  // "follow" — making unfollow from suggestions impossible.
  it("falls back to the ranked suggestion rows when the person appears only there", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }],
      suggestionPages([
        makeRankSuggestion({ id: "target-1", username: "target", viewerIsFollowing: true }),
      ]),
    );

    expect(readCachedIsFollowing(queryClient, "target-1")).toBe(true);
  });

  it("returns false when the person is in neither cache", () => {
    const queryClient = new QueryClient();
    expect(readCachedIsFollowing(queryClient, "nobody")).toBe(false);
  });
});

describe("snapshot / restore round trip", () => {
  it("restoreFollowCaches undoes a patchFollowState edit", () => {
    const queryClient = new QueryClient();
    const target = makeProfile({ id: "target-1", username: "target", followerCount: 5 });
    queryClient.setQueryData(profileKey("target"), target);
    queryClient.setQueryData(
      followersKey("someone"),
      listPage([makeSummary({ id: "target-1", username: "target", viewerIsFollowing: false })]),
    );

    const before = {
      profile: queryClient.getQueryData(profileKey("target")),
      list: queryClient.getQueryData(followersKey("someone")),
    };

    const snapshot = snapshotFollowCaches(queryClient, {
      userId: "target-1",
      viewerId: undefined,
      following: true,
    });
    patchFollowState(queryClient, { userId: "target-1", viewerId: undefined, following: true });

    expect(queryClient.getQueryData<Profile>(profileKey("target"))?.followerCount).toBe(6);

    restoreFollowCaches(queryClient, snapshot);

    expect(queryClient.getQueryData(profileKey("target"))).toEqual(before.profile);
    expect(queryClient.getQueryData(followersKey("someone"))).toEqual(before.list);
  });

  // Issue #53: the rollback helpers used to snapshot and restore EVERY
  // cached entry, so a failed follow on person X silently reverted a
  // concurrent — possibly already-confirmed — follow on person Y. X and Y
  // share one followers-list entry here, the exact case a whole-cache replay
  // gets wrong even though their profiles are separate entries.
  it("rollback for one person leaves another person's confirmed state untouched, even in the same list entry", () => {
    const queryClient = new QueryClient();
    const x = makeProfile({ id: "x-1", username: "x", followerCount: 5, viewerIsFollowing: false });
    const y = makeProfile({
      id: "y-1",
      username: "y",
      followerCount: 10,
      viewerIsFollowing: false,
    });
    const viewer = makeProfile({
      id: "viewer-1",
      username: "viewer",
      followingCount: 2,
      viewerIsFollowing: false,
    });
    queryClient.setQueryData(profileKey("x"), x);
    queryClient.setQueryData(profileKey("y"), y);
    queryClient.setQueryData(profileKey("viewer"), viewer);
    queryClient.setQueryData(
      followersKey("someone"),
      listPage([
        makeSummary({ id: "x-1", username: "x", viewerIsFollowing: false }),
        makeSummary({ id: "y-1", username: "y", viewerIsFollowing: false }),
      ]),
    );

    // Follow X: snapshot, then optimistic patch.
    const snapshotX = snapshotFollowCaches(queryClient, {
      userId: "x-1",
      viewerId: "viewer-1",
      following: true,
    });
    patchFollowState(queryClient, { userId: "x-1", viewerId: "viewer-1", following: true });

    // Follow Y concurrently: optimistic patch, then the server confirms with
    // an authoritative count.
    patchFollowState(queryClient, { userId: "y-1", viewerId: "viewer-1", following: true });
    reconcileFollow(
      queryClient,
      { userId: "y-1", followerCount: 42, viewerIsFollowing: true },
      "viewer-1",
    );

    // X's request fails: the rollback must undo X's patch only.
    restoreFollowCaches(queryClient, snapshotX);

    const xProfile = queryClient.getQueryData<Profile>(profileKey("x"));
    expect(xProfile?.followerCount).toBe(5);
    expect(xProfile?.viewerIsFollowing).toBe(false);

    const yProfile = queryClient.getQueryData<Profile>(profileKey("y"));
    expect(yProfile?.followerCount).toBe(42);
    expect(yProfile?.viewerIsFollowing).toBe(true);

    const list = queryClient.getQueryData<InfiniteData<UserListPage>>(followersKey("someone"));
    expect(list?.pages[0]?.items.find((i) => i.id === "x-1")?.viewerIsFollowing).toBe(false);
    expect(list?.pages[0]?.items.find((i) => i.id === "y-1")?.viewerIsFollowing).toBe(true);

    // The viewer's own followingCount is shared by both follows: X's rollback
    // must subtract only its own +1, leaving Y's +1 in place (2 + 1 = 3).
    expect(queryClient.getQueryData<Profile>(profileKey("viewer"))?.followingCount).toBe(3);
  });
});

describe("reconcileFollow", () => {
  it("updates only the profile object, leaving list caches untouched — the response carries no per-row data", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      profileKey("target"),
      makeProfile({
        id: "target-1",
        username: "target",
        followerCount: 6,
        viewerIsFollowing: true,
      }),
    );
    const listBefore = listPage([
      makeSummary({ id: "target-1", username: "target", viewerIsFollowing: true }),
    ]);
    queryClient.setQueryData(followersKey("someone"), listBefore);

    // The server's authoritative count differs from whatever the optimistic
    // patch guessed — e.g. a concurrent follow from another session.
    reconcileFollow(
      queryClient,
      { userId: "target-1", followerCount: 42, viewerIsFollowing: true },
      "viewer-1",
    );

    const profile = queryClient.getQueryData<Profile>(profileKey("target"));
    expect(profile?.followerCount).toBe(42);
    expect(profile?.viewerIsFollowing).toBe(true);

    expect(queryClient.getQueryData(followersKey("someone"))).toEqual(listBefore);
  });

  // Rollback for one person leaves another person's confirmed state
  // untouched, even in the same list entry (see above) — and the same holds
  // across shapes: a stale search row saying "following" must not leak into
  // a suggestion row that said "not following" with a pending request.
  it("rollback restores each suggestion row's own values, preserving hasRequested", () => {
    const queryClient = new QueryClient();
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      rankedKey,
      suggestionPages([
        makeRankSuggestion({
          id: "target-1",
          username: "target",
          viewerIsFollowing: false,
          hasRequested: true,
        }),
      ]),
    );
    // A stale, contradictory search entry — the suggestion row must win its
    // own rollback.
    queryClient.setQueryData(
      searchUsersQueryOptions("target").queryKey,
      searchUsersPage([
        makeSearchUser({ id: "target-1", username: "target", viewerIsFollowing: true }),
      ]),
    );

    const snapshot = snapshotFollowCaches(queryClient, {
      userId: "target-1",
      viewerId: undefined,
      following: true,
    });
    patchFollowState(queryClient, { userId: "target-1", viewerId: undefined, following: true });

    const patched =
      queryClient.getQueryData<InfiniteData<PostListPage>>(rankedKey)?.pages[0]?.ranking
        ?.suggestions ?? [];
    expect(patched.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(true);

    restoreFollowCaches(queryClient, snapshot);

    const restored =
      queryClient.getQueryData<InfiniteData<PostListPage>>(rankedKey)?.pages[0]?.ranking
        ?.suggestions ?? [];
    expect(restored.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(false);
    expect(restored.find((i) => i.id === "target-1")?.hasRequested).toBe(true);
  });

  it("flips a suggestion row to Requested on a private-target response", () => {
    const queryClient = new QueryClient();
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      rankedKey,
      suggestionPages([
        makeRankSuggestion({
          id: "target-1",
          username: "target",
          viewerIsFollowing: true,
          hasRequested: false,
        }),
      ]),
    );

    reconcileFollow(
      queryClient,
      { userId: "target-1", followerCount: 5, viewerIsFollowing: false, requested: true },
      "viewer-1",
    );

    const suggestions =
      queryClient.getQueryData<InfiniteData<PostListPage>>(rankedKey)?.pages[0]?.ranking
        ?.suggestions ?? [];
    expect(suggestions.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(false);
    expect(suggestions.find((i) => i.id === "target-1")?.hasRequested).toBe(true);
  });
});

describe("queryHoldsSuggestions", () => {
  it("matches a feed entry carrying suggestion rows", () => {
    const queryClient = new QueryClient();
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      rankedKey,
      suggestionPages([makeRankSuggestion({ id: "target-1", username: "target" })]),
    );

    const query = queryClient.getQueryCache().find({ queryKey: rankedKey });
    if (!query) throw new Error("Missing seeded suggestion query");
    expect(queryHoldsSuggestions(query)).toBe(true);
  });

  it("ignores chronological feeds and empty suggestion blocks", () => {
    const queryClient = new QueryClient();
    const chronoKey = [...postListQueryKeyPrefix, { limit: 20 }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(chronoKey, {
      pages: [makePostListPage()],
      pageParams: [undefined],
    });
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(rankedKey, suggestionPages([]));

    const chrono = queryClient.getQueryCache().find({ queryKey: chronoKey });
    if (!chrono) throw new Error("Missing seeded chronological query");
    expect(queryHoldsSuggestions(chrono)).toBe(false);
    const ranked = queryClient.getQueryCache().find({ queryKey: rankedKey });
    if (!ranked) throw new Error("Missing seeded ranked query");
    expect(queryHoldsSuggestions(ranked)).toBe(false);
  });
});

describe("withdrawSuggestionRequest", () => {
  it("flips a requested suggestion row back to Follow without touching the feed order", () => {
    const queryClient = new QueryClient();
    const rankedKey = [...postListQueryKeyPrefix, { limit: 20, feed: "discover", ranked: true }];
    queryClient.setQueryData<InfiniteData<PostListPage>>(
      rankedKey,
      suggestionPages([
        makeRankSuggestion({
          id: "target-1",
          username: "target",
          viewerIsFollowing: false,
          hasRequested: true,
        }),
      ]),
    );

    withdrawSuggestionRequest(queryClient, "target-1");

    const suggestions =
      queryClient.getQueryData<InfiniteData<PostListPage>>(rankedKey)?.pages[0]?.ranking
        ?.suggestions ?? [];
    expect(suggestions.find((i) => i.id === "target-1")?.viewerIsFollowing).toBe(false);
    expect(suggestions.find((i) => i.id === "target-1")?.hasRequested).toBe(false);
  });
});
