import { describe, expect, it, vi } from "vitest";
import { act, screen } from "@testing-library/react";
import { createTestQueryClient, makePost } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { PostFeed } from "@/components/post-feed";
import { postFeedAtom } from "@/atoms/post-feed";
import { updatePostEverywhere } from "@/lib/post-cache";

// The pending / error / empty / Load-more branches are PaginatedState's, owned
// by paginated-state.test.tsx — this file only proves PostFeed's own wiring:
// that its atom's pages reach PostCard, one card per loaded post. (The
// parameterised atom family itself is owned by atoms/post-feed.test.ts.)
const globalFeed = () => postFeedAtom({ feed: "global" });

describe("PostFeed", () => {
  it("renders one card per post across every page already loaded", async () => {
    const queryClient = createTestQueryClient();
    const first = makePost({ content: "First post" });
    const second = makePost({ content: "Second post" });
    queryFixtures(queryClient).postList.data([
      { items: [first], nextCursor: "cursor-1", gameMentions: {}, ranking: null },
      { items: [second], nextCursor: null, gameMentions: {}, ranking: null },
    ]);

    await renderWithProviders(
      <PostFeed feedAtom={globalFeed()} emptyMessage="Nothing here yet." />,
      {
        queryClient,
      },
    );

    expect(screen.getByText("First post")).toBeInTheDocument();
    expect(screen.getByText("Second post")).toBeInTheDocument();
  });

  it("re-renders only the post that changed, not every loaded card", async () => {
    const queryClient = createTestQueryClient();
    // A card reads its post's text when, and only when, it renders.
    const rendered = vi.fn<(id: string) => void>();
    const posts = ["a", "b", "c", "d"].map((id) =>
      Object.defineProperty(makePost({ id }), "content", {
        enumerable: true,
        get: () => {
          rendered(id);
          return `Post ${id}`;
        },
      }),
    );
    queryFixtures(queryClient).postList.data([
      { items: posts.slice(0, 2), nextCursor: "next", gameMentions: { wow: "wow" }, ranking: null },
      { items: posts.slice(2), nextCursor: null, gameMentions: { lol: "lol" }, ranking: null },
    ]);
    await renderWithProviders(
      <PostFeed feedAtom={globalFeed()} emptyMessage="Nothing here yet." />,
      { queryClient },
    );
    expect(rendered).toHaveBeenCalledWith("a");
    rendered.mockClear();

    act(() => updatePostEverywhere(queryClient, "c", (post) => ({ ...post, likeCount: 41 })));

    expect(await screen.findByText("41")).toBeInTheDocument();
    // "c" itself was replaced by a plain copy, read once while copying.
    expect(new Set(rendered.mock.calls.flat())).toEqual(new Set(["c"]));
  });
});
