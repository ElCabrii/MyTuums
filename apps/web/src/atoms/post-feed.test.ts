import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import { RANK_SNAPSHOT_INVALID_MESSAGE } from "@my-tuums/api/constants";
import { RestApiError } from "@/api/rest-client";
import type { PostListPage } from "@/lib/api-types";
import { installPostRest, postRest, resetPostRest } from "@/test/post-rest";

// The post routes are REST (plan 005 area 4): the transport seam answers the
// generated operations, so these suites read what the web sent on the wire.
installPostRest();

beforeEach(() => {
  resetPostRest();
});

afterEach(() => {
  setTestSignedOut();
});

import {
  clearPostFeedFamily,
  decode,
  encode,
  homeFeedAtom,
  homeFeedScopeAtom,
  postFeedAtom,
  postFeedKey,
  refreshRankedFeedAtomFamily,
} from "@/atoms/post-feed";
import { sessionAtom } from "@/atoms/session";
import { threadAtomFamily } from "@/atoms/thread";
import { replyContinuationAtom } from "@/atoms/reply-continuation";
import { linkCardAtom } from "@/atoms/link-card";
import { feedScopeAtom } from "@/lib/feed-scope";
import { postListQueryOptions } from "@/lib/query-definitions";
import type { PostFeedParams } from "@/atoms/post-feed";
import {
  createTestQueryClient,
  makePost,
  makePostListPage,
  makeRanking,
  makeThread,
} from "@/test/factories";
import {
  patchTestSessionUser,
  pendingSession,
  setTestSession,
  setTestSignedOut,
  signedInSession,
  signedOutSession,
  type TestSessionValue,
} from "@/test/auth-fixture";

function freshStore() {
  const store = createStore();
  store.set(queryClientAtom, new QueryClient());
  return store;
}

function freshStoreWithClient() {
  const store = createStore();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  store.set(queryClientAtom, queryClient);
  return { store, queryClient };
}

/**
 * Settles a fresh store's session on `session` (issue #353 harness note).
 * The store must be seeded with the exact object the auth fake holds:
 * `sessionAtom` is captured from the fake at module import (the pending
 * cold-start value), so a store that mounts a query first evaluates
 * readiness as pending and then flips mid-mount when the subscription syncs
 * — firing the query twice for one mount (two mint requests on a ranked
 * feed). Seeding makes that sync a no-op, which is also what production
 * sees: feeds mount after the session scope resolves, never mid-transition.
 */
function establishSession(store: ReturnType<typeof createStore>, session: TestSessionValue): void {
  setTestSession(session);
  // SAFETY: seeds the store with the exact session object the fake session
  // store holds (see above) — the readiness atoms read only the documented
  // session shape, and no other value is ever written here.
  store.set(sessionAtom, session as never);
}

describe("post-feed key encode/decode", () => {
  const cases: PostFeedParams[] = [
    { feed: "global" },
    { feed: "following" },
    { feed: "global", authorId: "author-1" },
    { feed: "global", parentId: "parent-1" },
    { feed: "global", includeReplies: true },
    { feed: "global", kind: "posts" },
    { feed: "global", kind: "replies" },
    { feed: "global", kind: "both" },
    { feed: "global", authorId: "author-1", kind: "shares" },
    { feed: "following", authorId: "author-1", parentId: "parent-1", includeReplies: true },
    { feed: "global", includeReposts: true },
    { feed: "global", authorId: "author-1", kind: "posts", includeReposts: true },
    {
      feed: "global",
      authorId: "author-1",
      includeReplies: true,
      includeReposts: true,
    },
    { feed: "global", q: "zelda" },
    { feed: "global", gameSlug: "hades" },
    { feed: "global", q: "co-op | speedrun", gameSlug: "elden-ring" },
  ];

  it.each(cases)("round-trips %o", (params) => {
    expect(decode(encode(params))).toEqual(params);
  });

  // `authorId` is a database id, not a validated slug, so it could contain the
  // "|" delimiter itself — and so can a Discover `q`. Both ride
  // `encodeURIComponent`, so `decode` can split on every delimiter and decode
  // each part back verbatim instead of truncating at the first one.
  it("round-trips an authorId and a query that themselves contain the delimiter", () => {
    const params: PostFeedParams = { feed: "global", authorId: "abc|def|ghi", q: "a|b|c" };
    expect(decode(encode(params))).toEqual(params);
  });

  it("decoding a minimal key produces no authorId/parentId/includeReplies keys at all", () => {
    const decoded = decode(encode({ feed: "global" }));
    expect(Object.keys(decoded)).toEqual(["feed"]);
  });

  it("pins the Both key — a tripwire against accidental key-layout drift", () => {
    expect(encode({ feed: "global", includeReplies: true })).toBe("global|r|||||");
  });

  it("keeps every unranked key on the seven-segment layout", () => {
    expect(encode({ feed: "global" })).toBe("global||||||");
    expect(encode({ feed: "following" })).toBe("following||||||");
    expect(encode({ feed: "bookmarks" })).toBe("bookmarks||||||");
  });
});

describe("post-feed ranked keys (issue #305)", () => {
  const rankedCases: PostFeedParams[] = [
    { feed: "global", ranked: true },
    { feed: "following", ranked: true },
    { feed: "discover", ranked: true },
    { feed: "discover", ranked: true, q: "zelda" },
    { feed: "discover", ranked: true, gameSlug: "hades" },
    { feed: "discover", ranked: true, q: "co-op | speedrun", gameSlug: "elden-ring" },
  ];

  it.each(rankedCases)("round-trips %o", (params) => {
    expect(decode(encode(params))).toEqual(params);
  });

  it("keys a ranked feed apart from its chronological twin", () => {
    expect(encode({ feed: "global", ranked: true })).not.toBe(encode({ feed: "global" }));
    expect(encode({ feed: "following", ranked: true })).not.toBe(encode({ feed: "following" }));
  });

  it("forces Discover ranked — a bare discover param keys as ranked", () => {
    expect(postFeedKey({ feed: "discover" })).toBe(encode({ feed: "discover", ranked: true }));
  });

  it("drops a ranked flag beside author scoping — the contract never ranks it", () => {
    expect(postFeedKey({ feed: "global", authorId: "author-1", ranked: true })).toBe(
      encode({ feed: "global", authorId: "author-1" }),
    );
  });
});

describe("ranked snapshot continuity (issue #305)", () => {
  const maintenance = () =>
    new RestApiError(503, {
      code: "SERVICE_UNAVAILABLE",
      message: "Writes are paused",
      details: { reason: "writes-blocked", retryAfterSeconds: 60 },
    });

  it("resumes the cached first page's snapshot on refetch instead of minting a new order", async () => {
    const { store, queryClient } = freshStoreWithClient();
    // A ready signed-in session: ranked feeds are protected product queries
    // (issue #353) and stay idle without one.
    establishSession(store, signedInSession());
    const params: PostFeedParams = { feed: "global", ranked: true };
    postRest.snapshot.mockResolvedValue(
      makePostListPage({
        items: [makePost({ content: "first order" })],
        nextCursor: null,
        ranking: makeRanking({ snapshotId: "snapshot-1", suggestions: [] }),
      }),
    );
    postRest.rankedRead.mockResolvedValue(
      makePostListPage({
        items: [makePost({ content: "same order" })],
        nextCursor: null,
        ranking: makeRanking({ snapshotId: "snapshot-1", suggestions: [] }),
      }),
    );

    const atom = postFeedAtom(params);
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => {
      expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("first order");
    });
    // The first request mints the order: a snapshot POST, no resume.
    expect(postRest.snapshot).toHaveBeenCalledTimes(1);
    expect(postRest.snapshot.mock.calls[0]?.[0]).toMatchObject({
      params: { feed: "global" },
      body: { limit: 20 },
    });
    expect(postRest.rankedRead).not.toHaveBeenCalled();

    await store.get(atom).refetch();
    await vi.waitFor(() => {
      expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("same order");
    });
    expect(postRest.snapshot).toHaveBeenCalledTimes(1);
    expect(postRest.rankedRead).toHaveBeenCalledTimes(1);
    expect(postRest.rankedRead.mock.calls[0]?.[0]).toMatchObject({
      params: { feed: "global" },
      query: { snapshotId: "snapshot-1" },
    });
    // The resume reused the same cache entry — no forked second query.
    expect(
      queryClient.getQueryCache().findAll({ queryKey: postListQueryOptions(params).queryKey }),
    ).toHaveLength(1);

    unsub();
  });

  it("sends the pinned snapshot with every cursor page and the filters with the mint", async () => {
    const { store } = freshStoreWithClient();
    establishSession(store, signedInSession());
    postRest.snapshot.mockResolvedValue(
      makePostListPage({
        items: [makePost({ content: "page one" })],
        nextCursor: "c1",
        ranking: makeRanking({ snapshotId: "snapshot-1", suggestions: [] }),
      }),
    );
    postRest.rankedRead.mockResolvedValue(
      makePostListPage({
        items: [makePost({ content: "page two" })],
        nextCursor: null,
        ranking: makeRanking({ snapshotId: "snapshot-1", suggestions: [] }),
      }),
    );

    const atom = postFeedAtom({ feed: "discover", q: " zelda ", gameSlug: "hades" });
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => expect(store.get(atom).data?.pages).toHaveLength(1));
    expect(postRest.snapshot.mock.calls[0]?.[0]).toMatchObject({
      params: { feed: "discover" },
      body: { limit: 20, q: "zelda", gameSlug: "hades" },
    });

    await store.get(atom).fetchNextPage();
    await vi.waitFor(() => expect(store.get(atom).data?.pages).toHaveLength(2));
    expect(postRest.rankedRead.mock.calls[0]?.[0]).toMatchObject({
      params: { feed: "discover" },
      query: { cursor: "c1", snapshotId: "snapshot-1" },
    });

    unsub();
  });

  // Refresh on a MOUNTED feed (issue #305 hardening): the observer stays
  // subscribed throughout, a second page is mid-flight when Refresh lands,
  // and the new ranking must arrive unmixed — verified against the
  // query-core source, where `reset` destroys (silently cancelling the
  // in-flight fetch, whose late resolution the retryer then discards) and
  // `refetchQueries(active)` restarts the still-mounted observer.
  it("Refresh on a mounted feed fetches a fresh snapshot with no S1/S2 mixing, even with an old request in flight", async () => {
    const { store, queryClient } = freshStoreWithClient();
    establishSession(store, signedInSession());
    const params: PostFeedParams = { feed: "global", ranked: true };
    const key = postFeedKey(params);
    let resolveStalePage2!: (page: PostListPage) => void;
    postRest.rankedRead.mockImplementation(
      () =>
        new Promise<PostListPage>((resolve) => {
          resolveStalePage2 = resolve;
        }),
    );
    let minted = 0;
    postRest.snapshot.mockImplementation(() => {
      minted += 1;
      return Promise.resolve(
        makePostListPage({
          items: [makePost({ content: minted === 1 ? "s1a" : "s2a" })],
          nextCursor: minted === 1 ? "c1" : null,
          ranking: makeRanking({ snapshotId: `snapshot-${minted}`, suggestions: [] }),
        }),
      );
    });

    const atom = postFeedAtom(params);
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => {
      expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("s1a");
    });

    // Page two of the old snapshot starts loading and stays in flight.
    void store.get(atom).fetchNextPage?.();
    await vi.waitFor(() => {
      expect(postRest.rankedRead.mock.calls[0]?.[0].query).toMatchObject({
        cursor: "c1",
        snapshotId: "snapshot-1",
      });
    });

    // A neighbouring feed is seeded so Refresh must prove its scope: only
    // this feed's pages go, everything else stays.
    const neighbourParams: PostFeedParams = { feed: "following", ranked: true };
    const neighbourKey = postListQueryOptions(neighbourParams).queryKey;
    queryClient.setQueryData(neighbourKey, {
      pages: [makePostListPage({ items: [makePost({ content: "neighbour" })] })],
      pageParams: [undefined],
    });

    store.set(refreshRankedFeedAtomFamily(key));

    // The mounted observer restarts on the same key with no snapshot — a
    // fresh mint, never a resume.
    await vi.waitFor(() => {
      expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("s2a");
    });
    expect(postRest.snapshot).toHaveBeenCalledTimes(2);
    expect(store.get(atom).data?.pages).toHaveLength(1);
    expect(
      queryClient.getQueryData<InfiniteData<PostListPage>>(neighbourKey)?.pages[0]?.items[0]
        ?.content,
    ).toBe("neighbour");

    // The stale page-two response lands after the new ranking: discarded,
    // never appended or mixed in.
    resolveStalePage2(
      makePostListPage({
        items: [makePost({ content: "s1b" })],
        nextCursor: null,
        ranking: makeRanking({ snapshotId: "snapshot-1", suggestions: [] }),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.get(atom).data?.pages).toHaveLength(1);
    expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("s2a");

    unsub();
  });

  // An expired snapshot is a BAD_REQUEST the server will refuse again —
  // retrying resends the same id, so Refresh (a new snapshot) owns recovery.
  // The client forces `retry: 3` because TanStack defaults to no retries on
  // the server (this `node`-project test has no `window`), which would make
  // a missing `retry` rule pass by accident instead of by contract.
  it("does not retry an expired snapshot BAD_REQUEST", async () => {
    postRest.snapshot.mockRejectedValue(
      new RestApiError(400, { code: "BAD_REQUEST", message: RANK_SNAPSHOT_INVALID_MESSAGE }),
    );

    const store = createStore();
    store.set(
      queryClientAtom,
      new QueryClient({ defaultOptions: { queries: { retry: 3, retryDelay: 0 } } }),
    );
    establishSession(store, signedInSession());
    const atom = postFeedAtom({ feed: "global", ranked: true });
    const unsub = store.sub(atom, () => {});

    await vi.waitFor(() => expect(store.get(atom).isError).toBe(true));
    expect(postRest.snapshot).toHaveBeenCalledTimes(1);

    unsub();
  });

  // Maintenance blocks every unsafe route, and minting a snapshot is a POST,
  // while chronological reads still work: the ranked feeds degrade to the
  // chronological feed instead of an error page. The cursor pages that follow
  // a snapshot-less first page stay chronological too.
  it.each([
    ["global", "global"],
    ["following", "following"],
    ["discover", "global"],
  ] as const)(
    "falls back to the chronological %s feed when the snapshot POST meets maintenance, discover to global",
    async (scope, chronologicalFeed) => {
      const { store } = freshStoreWithClient();
      establishSession(store, signedInSession());
      postRest.snapshot.mockRejectedValue(maintenance());
      postRest.feed.mockImplementation((call) =>
        Promise.resolve(
          makePostListPage({
            items: [makePost({ content: call.query.cursor ? "older" : "newest" })],
            nextCursor: call.query.cursor ? null : "c1",
          }),
        ),
      );

      const atom = postFeedAtom({ feed: scope, q: "zelda", ranked: true });
      const unsub = store.sub(atom, () => {});
      await vi.waitFor(() => {
        expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("newest");
      });
      expect(store.get(atom).isError).toBe(false);
      expect(postRest.feed.mock.calls[0]?.[0]).toMatchObject({
        params: { feed: chronologicalFeed },
        query: { limit: "20", q: "zelda" },
      });
      // No snapshot, so the next page must not claim one.
      expect(store.get(atom).data?.pages[0]?.ranking).toBeNull();

      await store.get(atom).fetchNextPage();
      await vi.waitFor(() => expect(store.get(atom).data?.pages).toHaveLength(2));
      expect(postRest.rankedRead).not.toHaveBeenCalled();
      expect(postRest.feed.mock.calls[1]?.[0]).toMatchObject({
        params: { feed: chronologicalFeed },
        query: { cursor: "c1" },
      });

      unsub();
    },
  );

  it("shows the error state, not the chronological feed, for any other 503", async () => {
    const store = createStore();
    store.set(queryClientAtom, new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } }));
    establishSession(store, signedInSession());
    postRest.snapshot.mockRejectedValue(
      new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "Try later" }),
    );

    const atom = postFeedAtom({ feed: "global", ranked: true });
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => expect(store.get(atom).isError).toBe(true));
    expect(postRest.feed).not.toHaveBeenCalled();

    unsub();
  });
});

describe("post-list routes", () => {
  const readyStore = () => {
    const { store } = freshStoreWithClient();
    establishSession(store, signedInSession());
    return store;
  };

  it("reads the chronological feed with its filters and hydrates the dates", async () => {
    const store = readyStore();
    postRest.feed.mockResolvedValue(
      makePostListPage({
        items: [
          makePost({
            content: "wire",
            // SAFETY: the wire carries ISO text; hydration is what turns it into a Date.
            createdAt: "2026-02-03T04:05:06.000Z" as never,
            repostedBy: {
              id: "reposter",
              name: "R",
              username: "r",
              displayUsername: "r",
              image: null,
              // SAFETY: the wire text, as above.
              repostedAt: "2026-02-04T00:00:00.000Z" as never,
            },
          }),
        ],
      }),
    );

    const atom = postFeedAtom({ feed: "following", includeReplies: true });
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => expect(store.get(atom).data?.pages).toHaveLength(1));

    expect(postRest.feed.mock.calls[0]?.[0]).toMatchObject({
      params: { feed: "following" },
      query: { limit: "20", includeReplies: "true" },
    });
    const post = store.get(atom).data?.pages[0]?.items[0];
    expect(post?.createdAt).toEqual(new Date("2026-02-03T04:05:06.000Z"));
    expect(post?.repostedBy?.repostedAt).toEqual(new Date("2026-02-04T00:00:00.000Z"));

    unsub();
  });

  it.each([
    [{ kind: "shares" as const }, { kind: "shares" }],
    [{ kind: "replies" as const }, { kind: "replies" }],
    [
      { kind: "both" as const, includeReposts: true },
      { includeReplies: "true", includeReposts: "true" },
    ],
  ])("reads a profile through the user's posts route: %o", async (feedParams, query) => {
    const store = readyStore();
    postRest.userPosts.mockResolvedValue(makePostListPage());

    const atom = postFeedAtom({ feed: "global", authorId: "user-9", ...feedParams });
    const unsub = store.sub(atom, () => {});
    await vi.waitFor(() => expect(postRest.userPosts).toHaveBeenCalledTimes(1));

    expect(postRest.userPosts.mock.calls[0]?.[0]).toMatchObject({
      params: { userId: "user-9" },
      query: { limit: "20", ...query },
    });
    expect(postRest.feed).not.toHaveBeenCalled();

    unsub();
  });

  it("reads the saved list and a reply list with its inline continuations", async () => {
    const store = readyStore();
    postRest.bookmarks.mockResolvedValue(makePostListPage({ items: [makePost()] }));
    postRest.replies.mockResolvedValue(
      makePostListPage({
        items: [makePost()],
        continuations: [
          {
            rootPostId: "reply-1",
            items: [makePost({ content: "branch" })],
            nextCursor: "branch-cursor",
          },
        ],
      }),
    );

    const saved = postFeedAtom({ feed: "bookmarks" });
    const replies = postFeedAtom({ feed: "global", parentId: "post-1" });
    const unsubscribe = [store.sub(saved, () => {}), store.sub(replies, () => {})];
    await vi.waitFor(() => {
      expect(store.get(saved).data?.pages).toHaveLength(1);
      expect(store.get(replies).data?.pages).toHaveLength(1);
    });

    expect(postRest.bookmarks.mock.calls[0]?.[0].query).toEqual({ limit: "20" });
    expect(postRest.replies.mock.calls[0]?.[0]).toMatchObject({
      params: { postId: "post-1" },
      query: { limit: "20" },
    });
    const page = store.get(replies).data?.pages[0];
    expect(page?.continuations?.[0]?.items[0]?.content).toBe("branch");
    for (const stop of unsubscribe) stop();
  });
});

describe("homeFeedScopeAtom", () => {
  it("is null while the session is pending, regardless of what's stored", () => {
    const store = freshStore();
    store.set(feedScopeAtom, "following");
    // SAFETY: partial session fixture — only the pending flag matters here.
    store.set(sessionAtom, { data: null, isPending: true } as never);

    expect(store.get(homeFeedScopeAtom)).toBeNull();
  });

  it("is global when signed out even if 'following' is stored — the server rejects an anonymous Following request", () => {
    const store = freshStore();
    store.set(feedScopeAtom, "following");
    // SAFETY: partial session fixture — only the signed-out shape matters here.
    store.set(sessionAtom, { data: null, isPending: false } as never);

    expect(store.get(homeFeedScopeAtom)).toBe("global");
  });

  it("is the stored scope when signed in", () => {
    const store = freshStore();
    // SAFETY: partial session fixture — the scope atom reads only the viewer id.
    store.set(sessionAtom, {
      data: { user: { id: "viewer-1" } },
      isPending: false,
    } as never);

    store.set(feedScopeAtom, "following");
    expect(store.get(homeFeedScopeAtom)).toBe("following");

    store.set(feedScopeAtom, "global");
    expect(store.get(homeFeedScopeAtom)).toBe("global");
  });
});

// The home route holds this atom while the page's code is still downloading.
describe("homeFeedAtom", () => {
  it("asks for the feed once the session is known, and the page shares that request", async () => {
    const { store } = freshStoreWithClient();
    establishSession(store, pendingSession());
    postRest.snapshot.mockResolvedValue(
      makePostListPage({ items: [makePost({ content: "early" })], nextCursor: null }),
    );
    const stop = store.sub(homeFeedAtom, () => {});
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(postRest.snapshot).not.toHaveBeenCalled();

    setTestSession(signedInSession());
    await vi.waitFor(() => expect(postRest.snapshot).toHaveBeenCalledTimes(1));
    const page = postFeedAtom({ feed: "global", ranked: true });
    const leave = store.sub(page, () => {});
    await vi.waitFor(() => {
      expect(store.get(page).data?.pages[0]?.items[0]?.content).toBe("early");
    });
    expect(postRest.snapshot).toHaveBeenCalledTimes(1);

    stop();
    leave();
  });
});

describe("clearPostFeedFamily", () => {
  it("empties the family — the same params produce a brand new atom afterwards", () => {
    const before = postFeedAtom({ feed: "global" });
    clearPostFeedFamily();
    const after = postFeedAtom({ feed: "global" });

    expect(after).not.toBe(before);
  });
});

describe("query readiness (issue #353)", () => {
  it.each([
    { legalAcceptedAt: null, legalVersion: null },
    { legalVersion: "stale" },
    { dateOfBirth: null },
  ])(
    "holds the global feed while %o, then resumes automatically once the session confirms readiness",
    async (missing) => {
      const blocked = signedInSession(missing);
      const store = createStore();
      const queryClient = createTestQueryClient();
      store.set(queryClientAtom, queryClient);
      establishSession(store, blocked);
      const signals: AbortSignal[] = [];
      postRest.feed.mockImplementation(({ signal }) => {
        if (signal) signals.push(signal);
        return Promise.resolve(
          makePostListPage({ items: [makePost({ content: "ready" })], nextCursor: null }),
        );
      });
      const atom = postFeedAtom({ feed: "global" });
      const unsub = store.sub(atom, () => {});
      try {
        // Mount and invalidation while blocked must not start the query —
        // the server would only answer FORBIDDEN.
        await queryClient.invalidateQueries();
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(postRest.feed).not.toHaveBeenCalled();

        const ready = signedInSession().data;
        if (!ready) throw new Error("Expected a signed-in fixture");
        patchTestSessionUser(ready.user);
        await vi.waitFor(() => {
          expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("ready");
        });
        // Enabling may cancel/restart the adapter's initial attempt, but
        // there must be only one surviving request, not an extra reset.
        expect(signals.filter((signal) => !signal.aborted)).toHaveLength(1);
      } finally {
        unsub();
        queryClient.clear();
      }
    },
  );

  // The signed-out control: the permalink surface (the thread, the reply
  // list, its continuations and the cached link card) stays available to an
  // anonymous reader while the protected global feed stays idle.
  it("keeps signed-out public thread/reply/continuation/link-card reads available while the protected global feed stays idle", async () => {
    const store = createStore();
    const queryClient = createTestQueryClient();
    store.set(queryClientAtom, queryClient);
    establishSession(store, signedOutSession());
    postRest.continuation.mockResolvedValue(
      makePostListPage({ items: [makePost({ content: "continuation" })], nextCursor: null }),
    );
    postRest.replies.mockResolvedValue(
      makePostListPage({ items: [makePost({ content: "reply" })], nextCursor: null }),
    );
    postRest.feed.mockResolvedValue(
      makePostListPage({ items: [makePost({ content: "global" })], nextCursor: null }),
    );
    postRest.thread.mockResolvedValue(makeThread({ post: makePost({ id: "post-1" }) }));
    postRest.linkCard.mockResolvedValue({ card: null });

    const threadAtom = threadAtomFamily("post-1");
    // The thread page's reply list rides the direct-reply mode of the same
    // procedure (`thread-page.tsx`), which is what makes it public.
    const repliesAtom = postFeedAtom({ feed: "global", parentId: "post-1" });
    const continuationAtom = replyContinuationAtom("post-1", "cursor-1");
    const cardAtom = linkCardAtom("https://example.com/article");
    const globalAtom = postFeedAtom({ feed: "global" });
    const subscriptions = [
      store.sub(threadAtom, () => {}),
      store.sub(repliesAtom, () => {}),
      store.sub(continuationAtom, () => {}),
      store.sub(cardAtom, () => {}),
      store.sub(globalAtom, () => {}),
    ];
    try {
      await vi.waitFor(() => {
        expect(store.get(threadAtom).data?.post.id).toBe("post-1");
        expect(store.get(repliesAtom).data?.pages[0]?.items[0]?.content).toBe("reply");
        expect(store.get(continuationAtom).data?.pages[0]?.items[0]?.content).toBe("continuation");
        expect(store.get(cardAtom).data).toEqual({ card: null });
      });
      expect(postRest.thread).toHaveBeenCalledTimes(1);
      expect(postRest.linkCard).toHaveBeenCalledTimes(1);
      // A signed-out miss only reads the cache: fetching a page needs a session.
      expect(postRest.resolveLinkCard).not.toHaveBeenCalled();
      expect(postRest.replies).toHaveBeenCalledTimes(1);
      expect(postRest.continuation).toHaveBeenCalledTimes(1);
      expect(postRest.continuation.mock.calls[0]?.[0]).toMatchObject({
        params: { postId: "post-1" },
        query: { limit: "20", cursor: "cursor-1" },
      });
      // No feed request: the protected feed never fires anonymously.
      expect(postRest.feed).not.toHaveBeenCalled();
      expect(store.get(globalAtom).data).toBeUndefined();
      expect(store.get(globalAtom).fetchStatus).toBe("idle");
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
      queryClient.clear();
    }
  });

  // A session refresh that retains the viewer (a refetch in flight over a
  // signed-in store) must not flip readiness: the mounted feed neither
  // refetches nor tears down the rows it already holds.
  it("does not refetch the feed across a transient session refresh that retains the user", async () => {
    const viewer = signedInSession();
    const store = createStore();
    const queryClient = createTestQueryClient();
    store.set(queryClientAtom, queryClient);
    establishSession(store, viewer);
    postRest.feed.mockResolvedValue(
      makePostListPage({ items: [makePost({ content: "held" })], nextCursor: null }),
    );
    const atom = postFeedAtom({ feed: "global" });
    const unsub = store.sub(atom, () => {});
    try {
      await vi.waitFor(() => {
        expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("held");
      });
      const calls = postRest.feed.mock.calls.length;

      setTestSession({ ...viewer, isRefetching: true });
      setTestSession(viewer);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(postRest.feed.mock.calls.length).toBe(calls);
      expect(store.get(atom).data?.pages[0]?.items[0]?.content).toBe("held");
    } finally {
      unsub();
      queryClient.clear();
    }
  });
});
