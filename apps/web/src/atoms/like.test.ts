import { describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";

// The post routes are REST (plan 005 area 4): the transport seam answers the
// generated operations the atoms call, one mock per route.
installPostRest();

import type { Post, PostListPage, SearchPostsPage } from "@/lib/api-types";
import { readCachedPost } from "@/lib/post-cache";
import { postListQueryKeyPrefix, searchPostsQueryOptions } from "@/lib/query-definitions";
import { clearLikeFamilies, toggleLikeAtomFamily } from "@/atoms/like";
import { toggleBookmarkAtomFamily } from "@/atoms/bookmark";
import { installPostRest, postRest } from "@/test/post-rest";

function makePost(overrides: Partial<Post> & { id: string }): Post {
  return {
    content: "hello",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    parentId: null,
    parent: null,
    author: {
      id: "author-1",
      name: "Author",
      username: "author",
      displayUsername: "Author",
      image: null,
    },
    likeCount: 0,
    replyCount: 0,
    viewerHasLiked: false,
    quotedPostId: null,
    quoted: null,
    repostCount: 0,
    viewerHasReposted: false,
    repostedBy: null,
    viewerHasBookmarked: false,
    // The tombstone fields (issue #38, plus #148): never removed or deleted
    // by default. Same for the edit marker (#264): never edited by default.
    removed: false,
    deleted: false,
    removedReason: null,
    editedAt: null,
    unavailable: false,
    accountDeleted: false,
    private: false,
    parentPrivate: false,
    quotedPrivate: false,
    attachments: [],
    matchCard: null,
    cs2MatchCard: null,
    dota2MatchCard: null,
    steamGameCard: null,
    ...overrides,
  };
}

function feedPage(posts: Post[]): InfiniteData<PostListPage> {
  return {
    pages: [{ items: posts, nextCursor: null, gameMentions: {}, ranking: null }],
    pageParams: [undefined],
  };
}

function searchPage(posts: Post[]): InfiniteData<SearchPostsPage> {
  return {
    pages: [{ items: posts, nextCursor: null, gameMentions: {} }],
    pageParams: [undefined],
  };
}

function freshStoreWithPost(post: Post) {
  const store = createStore();
  const queryClient = new QueryClient();
  store.set(queryClientAtom, queryClient);
  queryClient.setQueryData([...postListQueryKeyPrefix, { limit: 20 }], feedPage([post]));
  return { store, queryClient };
}

describe("toggleLikeAtomFamily", () => {
  it("lands the optimistic patch synchronously, before the mutationFn resolves", () => {
    const { store, queryClient } = freshStoreWithPost(
      makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2 }),
    );
    postRest.like.mockImplementation(() => new Promise(() => {})); // never resolves in this test

    store.set(toggleLikeAtomFamily("post-1"));

    // `onMutate` is awaited at mutation.ts:222 and the scope queue gate is one
    // line later — calling a (synchronous) function and awaiting its return
    // value still runs the function body synchronously, so the patch below is
    // already in the cache by the time `store.set` returns, not a tick later.
    const patched = readCachedPost(queryClient, "post-1");
    expect(patched?.viewerHasLiked).toBe(true);
    expect(patched?.likeCount).toBe(3);
  });

  // This is the reason the whole rollback design lives on a MUTATION-LEVEL
  // callback, not a per-call `mutate(vars, { onError })`:
  // query-core only fires per-call callbacks when the mutation observer
  // `hasListeners()`, and `atomWithMutation` only subscribes in the RESULT
  // atom's `onMount`. `toggleLikeAtomFamily` is write-only and read with
  // `useSetAtom` in the app, and this test never mounts (`store.sub`) anything
  // either — so a passing rollback here is only possible because the callback
  // lives on `mutation.options`, which fires regardless of what's mounted.
  it("rolls back a rejected mutation", async () => {
    const { store, queryClient } = freshStoreWithPost(
      makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2 }),
    );
    postRest.like.mockRejectedValue(new Error("network down"));

    store.set(toggleLikeAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(true);

    await vi.waitFor(() => {
      expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(false);
    });
    expect(readCachedPost(queryClient, "post-1")?.likeCount).toBe(2);
  });

  it("drops a superseded response instead of flickering the UI back", async () => {
    const { store, queryClient } = freshStoreWithPost(
      makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2 }),
    );

    let resolveLike!: (value: {
      postId: string;
      likeCount: number;
      viewerHasLiked: boolean;
    }) => void;
    postRest.like.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLike = resolve;
        }),
    );
    postRest.unlike.mockImplementation(() => new Promise(() => {}));

    // Click like, then click unlike before the first round trip resolves.
    // Both mutations share `scope: { id: "post-like:post-1" }`, so they queue
    // rather than race — the unlike's mutationFn genuinely cannot run until
    // the like's finishes, which is what makes "let the like response
    // resolve last" the only possible order here, not something this test
    // has to force.
    store.set(toggleLikeAtomFamily("post-1"));
    store.set(toggleLikeAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(false);

    // The mutationFn call itself is deferred past a microtask boundary (see
    // the comment on the synchronous-patch test above), so `resolveLike` only
    // exists once the promise executor has actually run.
    await vi.waitFor(() => expect(postRest.like).toHaveBeenCalled());
    resolveLike({ postId: "post-1", likeCount: 3, viewerHasLiked: true });

    // Once the like settles, the queued unlike is released and its
    // mutationFn finally runs — waiting for that call is a reliable signal
    // that the like's onSuccess has already had its chance to (not) reconcile.
    await vi.waitFor(() => expect(postRest.unlike).toHaveBeenCalled());
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(false);
    expect(readCachedPost(queryClient, "post-1")?.likeCount).toBe(2);
  });

  // Each refusal used to put back what was on screen when its own click was
  // made, so two quick clicks that both failed ended on the first one's like,
  // which the server never accepted. `null` is a refusal, a number the like
  // count the server answers with.
  it.each([
    { answers: [null, null], viewerHasLiked: false, likeCount: 2 },
    { answers: [7, null], viewerHasLiked: true, likeCount: 7 },
    { answers: [null, 6, null], viewerHasLiked: false, likeCount: 6 },
  ])(
    "ends on the last confirmed state after quick clicks answered $answers",
    async ({ answers, ...confirmed }) => {
      const { store, queryClient } = freshStoreWithPost(
        makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2 }),
      );
      const unsent = [...answers];
      const answer = (viewerHasLiked: boolean) => {
        const likeCount = unsent.shift() ?? null;
        return likeCount === null
          ? Promise.reject(new Error("network down"))
          : Promise.resolve({ postId: "post-1", likeCount, viewerHasLiked });
      };
      postRest.like.mockImplementation(() => answer(true));
      postRest.unlike.mockImplementation(() => answer(false));

      answers.forEach(() => store.set(toggleLikeAtomFamily("post-1")));

      await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(readCachedPost(queryClient, "post-1")).toMatchObject(confirmed);
    },
  );

  // Signing out empties the QueryClient but cannot cancel a request already on
  // its way. By the time it is answered, the next person on this browser may
  // have loaded the same post (the same hazard as issue #408).
  it("keeps an answer that lands after sign-out out of the next viewer's cache", async () => {
    const theirs = makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2 });
    const { store, queryClient } = freshStoreWithPost(theirs);
    let resolveLike!: (value: {
      postId: string;
      likeCount: number;
      viewerHasLiked: boolean;
    }) => void;
    postRest.like.mockReset().mockReturnValue(
      new Promise((resolve) => {
        resolveLike = resolve;
      }),
    );

    store.set(toggleLikeAtomFamily("post-1"));
    await vi.waitFor(() => expect(postRest.like).toHaveBeenCalled());
    const [like] = queryClient.getMutationCache().getAll();
    queryClient.clear();
    queryClient.setQueryData([...postListQueryKeyPrefix, { limit: 20 }], feedPage([theirs]));
    resolveLike({ postId: "post-1", likeCount: 3, viewerHasLiked: true });

    await vi.waitFor(() => expect(like?.state.status).toBe("success"));
    expect(readCachedPost(queryClient, "post-1")).toEqual(theirs);
  });

  it("scopes the mutation to the post only, with no viewer identity in it", () => {
    const { store, queryClient } = freshStoreWithPost(makePost({ id: "post-1" }));
    postRest.like.mockImplementation(() => new Promise(() => {}));

    store.set(toggleLikeAtomFamily("post-1"));

    const scopeIds = queryClient
      .getMutationCache()
      .getAll()
      .map((m) => m.options.scope?.id);
    expect(scopeIds).toEqual(["post-like:post-1"]);
  });

  // The direction is read from whichever cache holds the post. A post whose
  // ONLY cached copy is a search result — never in a feed or a thread — is
  // still real cached state: with `viewerHasLiked: true` the button must send
  // `unlike`. Before search results joined the read path, this computed
  // "nothing cached" -> liked=true and re-sent `like`, so the button could
  // never turn a search-result heart back off.
  it("sends unlike for an already-liked post whose only cached copy is a search result", async () => {
    const store = createStore();
    const queryClient = new QueryClient();
    store.set(queryClientAtom, queryClient);
    queryClient.setQueryData(
      searchPostsQueryOptions("hello").queryKey,
      searchPage([makePost({ id: "search-only-1", viewerHasLiked: true, likeCount: 9 })]),
    );
    postRest.like.mockClear();
    postRest.unlike.mockClear();
    postRest.unlike.mockImplementation(() => new Promise(() => {}));

    store.set(toggleLikeAtomFamily("search-only-1"));

    await vi.waitFor(() => expect(postRest.unlike).toHaveBeenCalled());
    expect(postRest.like).not.toHaveBeenCalled();
  });

  // Like and bookmark mutate the SAME cached row under different mutation
  // scopes (`post-like:{id}` vs `post-bookmark:{id}`), so TanStack genuinely
  // interleaves them: the like's snapshot is taken, the bookmark's optimistic
  // flip lands, and only then does the like's request fail. A whole-row
  // rollback — what `restorePosts` used to do — reverts the bookmark flip
  // with the like until the next refetch. The snapshot's field scope is what
  // keeps the failure to the like's own flags.
  it("a failed like leaves a concurrent bookmark's optimistic flip on the same post standing", async () => {
    const { store, queryClient } = freshStoreWithPost(
      makePost({ id: "post-1", viewerHasLiked: false, likeCount: 2, viewerHasBookmarked: false }),
    );

    let rejectLike!: (error: Error) => void;
    postRest.like.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLike = reject;
        }),
    );
    postRest.bookmark.mockImplementation(() => new Promise(() => {}));

    // Like first (its snapshot sees viewerHasBookmarked: false), then the
    // bookmark click flips the same cached row while the like is in flight.
    store.set(toggleLikeAtomFamily("post-1"));
    store.set(toggleBookmarkAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasBookmarked).toBe(true);

    // The mutationFn call is deferred past a microtask boundary, so wait for
    // the promise executor to have run before rejecting it.
    await vi.waitFor(() => expect(postRest.like).toHaveBeenCalled());
    rejectLike(new Error("network down"));

    await vi.waitFor(() => {
      expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(false);
    });
    expect(readCachedPost(queryClient, "post-1")?.likeCount).toBe(2);
    expect(readCachedPost(queryClient, "post-1")?.viewerHasBookmarked).toBe(true);
  });

  it("reads the like direction from the cache, so a burst of clicks alternates", () => {
    const { store, queryClient } = freshStoreWithPost(
      makePost({ id: "post-1", viewerHasLiked: false }),
    );
    postRest.like.mockImplementation(() => new Promise(() => {}));
    postRest.unlike.mockImplementation(() => new Promise(() => {}));

    store.set(toggleLikeAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(true);

    store.set(toggleLikeAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(false);

    store.set(toggleLikeAtomFamily("post-1"));
    expect(readCachedPost(queryClient, "post-1")?.viewerHasLiked).toBe(true);
  });
});

describe("clearLikeFamilies", () => {
  it("empties the exported family — the same post id produces a brand new atom afterwards", () => {
    const before = toggleLikeAtomFamily("post-x");
    clearLikeFamilies();
    expect(toggleLikeAtomFamily("post-x")).not.toBe(before);
  });
});
