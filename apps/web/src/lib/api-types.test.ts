import { describe, expect, it } from "vitest";
import { partialMatchKey } from "@tanstack/react-query";
import { RestApiError } from "@/api/rest-client";
import { retryUnlessClientError } from "@/lib/api-types";
import {
  followersQueryKey,
  followersQueryKeyPrefix,
  linkCardQueryOptions,
  postListQueryKeyPrefix,
  postListQueryOptions,
  profileQueryKey,
  profileQueryKeyPrefix,
  unreadNotificationCountQueryOptions,
  notificationsListQueryOptions,
  replyContinuationQueryOptions,
  threadQueryKeyPrefix,
  threadQueryOptions,
} from "@/lib/query-definitions";

describe("retryUnlessClientError", () => {
  it.each([
    () => postListQueryOptions({ feed: "global" }),
    unreadNotificationCountQueryOptions,
    notificationsListQueryOptions,
    () => replyContinuationQueryOptions("post-1", "cursor-1"),
  ])("#353 product reads stop deterministic failures but bound transient retries", (options) => {
    const { retry } = options();
    expect(retry(0, new RestApiError(401, { code: "UNAUTHORIZED", message: "Sign in" }))).toBe(
      false,
    );
    expect(retry(0, new RestApiError(403, { code: "FORBIDDEN", message: "Not yours" }))).toBe(
      false,
    );
    expect(retry(0, new RestApiError(404, { code: "NOT_FOUND", message: "No such post" }))).toBe(
      false,
    );
    expect(
      retry(0, new RestApiError(500, { code: "INTERNAL_SERVER_ERROR", message: "Oops" })),
    ).toBe(true);
    expect(retry(1, new Error("network down"))).toBe(true);
    expect(retry(2, new Error("network down"))).toBe(false);
  });
  it("does not retry a 4xx RestApiError — a handle that doesn't exist won't start existing", () => {
    expect(
      retryUnlessClientError(0, new RestApiError(404, { code: "NOT_FOUND", message: "x" })),
    ).toBe(false);
    expect(
      retryUnlessClientError(0, new RestApiError(400, { code: "BAD_REQUEST", message: "x" })),
    ).toBe(false);
  });

  it("retries a 5xx RestApiError", () => {
    expect(
      retryUnlessClientError(
        0,
        new RestApiError(500, { code: "INTERNAL_SERVER_ERROR", message: "x" }),
      ),
    ).toBe(true);
  });

  it("retries a plain network Error", () => {
    expect(retryUnlessClientError(0, new Error("network down"))).toBe(true);
  });

  it("stops retrying once failureCount reaches 2, even for a retryable error", () => {
    expect(retryUnlessClientError(2, new Error("still down"))).toBe(false);
    expect(retryUnlessClientError(3, new Error("still down"))).toBe(false);
    expect(retryUnlessClientError(1, new Error("still down"))).toBe(true);
  });
});

/**
 * The post-list key embeds its whole input object, so an "always pass
 * `feed: 'global'`" cleanup would silently fork every cache entry the
 * optimistic-like sweeps in `lib/post-cache.ts` depend on (see CONTEXT.md).
 * These pin the exact shapes the conditional spreads in
 * `postListQueryOptions` are protecting.
 */
describe("query key shapes", () => {
  const keyOf = (params: Parameters<typeof postListQueryOptions>[0]) =>
    postListQueryOptions(params).queryKey;

  it("the global feed input carries no feed key at all", () => {
    const [, input] = keyOf({ feed: "global" });
    expect(input).not.toHaveProperty("feed");
  });

  it("global, following, and author-scoped feeds are different keys", () => {
    const global = keyOf({ feed: "global" });
    const following = keyOf({ feed: "following" });
    const byAuthor = keyOf({ feed: "global", authorId: "author-1" });

    expect(global).not.toEqual(following);
    expect(global).not.toEqual(byAuthor);
    expect(following).not.toEqual(byAuthor);
  });

  // The prefix relationship is what every optimistic sweep in `lib/post-cache.ts`
  // and `lib/follow-cache.ts` depends on: `getQueriesData({ queryKey: prefix })`
  // uses this exact partial-match algorithm, not a literal array `startsWith`.
  it("postListQueryKeyPrefix is a partial-match prefix of every list variant", () => {
    const prefix = postListQueryKeyPrefix;
    const global = keyOf({ feed: "global" });

    expect(partialMatchKey(global, prefix)).toBe(true);
    expect(partialMatchKey(keyOf({ feed: "following" }), prefix)).toBe(true);
    expect(partialMatchKey(keyOf({ feed: "global", authorId: "author-1" }), prefix)).toBe(true);
    expect(partialMatchKey(keyOf({ feed: "global", parentId: "post-1" }), prefix)).toBe(true);
    expect(partialMatchKey(replyContinuationQueryOptions("post-1", "c").queryKey, prefix)).toBe(
      true,
    );
    // The saved list narrows by its discriminator while threads and cards stay out.
    expect(partialMatchKey(global, keyOf({ feed: "bookmarks" }))).toBe(false);
    expect(partialMatchKey(keyOf({ feed: "bookmarks" }), keyOf({ feed: "bookmarks" }))).toBe(true);
    expect(partialMatchKey(threadQueryOptions("post-1").queryKey, prefix)).toBe(false);
    expect(partialMatchKey(threadQueryOptions("post-1").queryKey, threadQueryKeyPrefix)).toBe(true);
    expect(partialMatchKey(global, threadQueryKeyPrefix)).toBe(false);
    expect(partialMatchKey(linkCardQueryOptions("https://a.test", true).queryKey, prefix)).toBe(
      false,
    );

    // Not reflexive by accident — a more specific key is not a prefix of a
    // less specific one.
    expect(partialMatchKey(prefix, global)).toBe(false);
  });

  it("the follow-list and profile prefixes match only their own keys", () => {
    const profile = profileQueryKey("alice");
    const followers = followersQueryKey("alice");
    expect(partialMatchKey(profile, profileQueryKeyPrefix)).toBe(true);
    expect(partialMatchKey(followers, followersQueryKeyPrefix)).toBe(true);
    // The three route families stay separable by prefix: a profile sweep must
    // never touch a follower page, and vice versa.
    expect(partialMatchKey(followers, profileQueryKeyPrefix)).toBe(false);
    expect(partialMatchKey(profile, followersQueryKeyPrefix)).toBe(false);
  });

  // Issue #305: ranked keys discriminate from their chronological twins (a
  // ranked global feed never shares a cache entry with the bare global
  // feed), and Discover carries its own feed value. The snapshot id is a
  // fetch-time concern — `postFeedAtom` pins the query key to the
  // snapshot-free input (see atoms/post-feed.ts), so resuming never forks
  // the entry the optimistic sweeps match on.
  it("ranked feeds key apart from their chronological twins", () => {
    const chrono = postListQueryOptions({ feed: "global" }).queryKey;
    const ranked = postListQueryOptions({ feed: "global", ranked: true }).queryKey;
    expect(ranked).not.toEqual(chrono);
  });

  it("Discover keys apart from the global feed", () => {
    const global = postListQueryOptions({ feed: "global", ranked: true }).queryKey;
    const discover = postListQueryOptions({ feed: "discover", ranked: true }).queryKey;
    expect(discover).not.toEqual(global);
  });
});
