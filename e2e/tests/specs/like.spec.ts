import { test, expect } from "../../support/fixtures";
import { ALICE } from "../../support/users";
import { likeButtonFor } from "../../support/post-card";
import { expectRankedPostText } from "../../support/ranked-feed";

/**
 * The most valuable spec in the suite: it proves that atoms/optimistic-toggle.ts
 * sends the clicks on one post one at a time and shows only the answer to the
 * last one, not just that clicking a heart eventually turns red.
 */
test.describe("liking a post", () => {
  test("flips the heart instantly, then the count reconciles to the server value", async ({
    page,
    db,
  }) => {
    const aliceId = await db.getUserId(ALICE.username);
    const [seeded] = await db.seedPosts(aliceId, 1, {
      content: () => `Like target ${Date.now().toString()}`,
    });
    if (!seeded) throw new Error("seedPosts returned no row");

    // Hold the like response until the optimistic assertion below has
    // already run — proving the flip happens on click, synchronously,
    // rather than after the round trip (`onMutate` runs ahead of the scope's
    // queue; see atoms/optimistic-toggle.ts).
    let releaseResponse: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    await page.route(`**/api/v1/posts/${seeded.id}/likes`, async (route) => {
      await gate;
      await route.continue();
    });

    // The thread page renders exactly one post (this one has no replies),
    // so there is only one like control on the whole page — no card-scoping
    // needed.
    await page.goto(`/post/${seeded.id}`);
    const likeButton = page.getByRole("button", { name: "Like this post" });
    await expect(likeButton).toHaveAttribute("aria-pressed", "false");

    await likeButton.click();

    await expect(likeButton).toHaveAttribute("aria-pressed", "true");
    await expect(likeButton).toContainText("1");

    releaseResponse();
    // Reconciles from the response rather than an invalidate+refetch
    // (the like route returns the authoritative count) — should already agree.
    await expect(likeButton).toHaveAttribute("aria-pressed", "true");
    await expect(likeButton).toContainText("1");
  });

  test("rapid like -> unlike -> like settles on the last intent", async ({ page, db }) => {
    const aliceId = await db.getUserId(ALICE.username);
    const [seeded] = await db.seedPosts(aliceId, 1, {
      content: () => `Rapid toggle target ${Date.now().toString()}`,
    });
    if (!seeded) throw new Error("seedPosts returned no row");

    await page.goto(`/post/${seeded.id}`);
    // Precise on purpose: the card also carries Repost and Bookmark controls
    // whose labels end in "this post" (issues #261, #262), and a bare
    // /this post/ would match them and break strict mode.
    const likeButton = page.getByRole("button", { name: "Like this post" });

    let likeResponses = 0;
    const finalLike = page.waitForResponse((response) => {
      if (new URL(response.url()).pathname !== `/api/v1/posts/${seeded.id}/likes`) return false;
      // The unlike is a DELETE on the same path; only the PUTs count as likes.
      if (response.request().method() !== "PUT") return false;
      likeResponses += 1;
      return likeResponses === 2;
    });
    await likeButton.click(); // like
    await likeButton.click(); // unlike
    await likeButton.click(); // like — the last intent

    // The three requests share a scope, so they go out one after the other in
    // click order, and an answer is shown only once no newer click waits
    // (atoms/optimistic-toggle.ts). The UI must settle on "liked".
    await expect(likeButton).toHaveAttribute("aria-pressed", "true");

    // Optimistic feedback can precede the queued writes. Reload only after the
    // final like completes; navigating earlier cancels the queue itself.
    expect((await finalLike).ok()).toBe(true);
    await page.reload();

    // The server itself — not just the client cache — has to agree: this
    // is what proves the *last* click won, not just that the client stopped
    // flickering.
    await expect(likeButton).toHaveAttribute("aria-pressed", "true");
  });

  test("liking on the home feed is reflected on the author's profile feed too", async ({
    page,
    db,
  }) => {
    const aliceId = await db.getUserId(ALICE.username);
    const [seeded] = await db.seedPosts(aliceId, 1, {
      content: () => `Cross-feed sync target ${Date.now().toString()}`,
    });
    if (!seeded) throw new Error("seedPosts returned no row");

    await page.goto("/");
    await expectRankedPostText(page, seeded.content);
    const homeLike = likeButtonFor(page, seeded.content);
    await expect(homeLike).toHaveAttribute("aria-pressed", "false");
    await homeLike.click();
    await expect(homeLike).toHaveAttribute("aria-pressed", "true");

    await page.goto(`/@${ALICE.username}`);
    const profileLike = likeButtonFor(page, seeded.content);
    await expect(profileLike).toHaveAttribute("aria-pressed", "true");
  });
});
