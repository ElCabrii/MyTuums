import { test, expect } from "../../support/fixtures";
import { signUpVerifiedSession } from "../../support/auth";
import { uniqueUser } from "../../support/users";
import { likeButtonFor, postCardWithText } from "../../support/post-card";
import { expectRankedPostText } from "../../support/ranked-feed";

test.describe("home feed scope", () => {
  test("Global <-> Following changes the feed, persists across reload, and the URL stays /", async ({
    page,
    db,
  }) => {
    const carol = await db.createUser(uniqueUser("carol"));
    const [carolPost] = await db.seedPosts(carol.id, 1, {
      content: () => `Carol's global-only post ${Date.now().toString()}`,
    });
    if (!carolPost) throw new Error("seedPosts returned no row");
    // A new account follows nobody and has posted nothing: its Following feed is
    // empty, and says so once it has loaded.
    await page.context().clearCookies();
    await signUpVerifiedSession(page.request, "reader");

    await page.goto("/");
    await expectRankedPostText(page, carolPost.content);

    const feedGroup = page.getByRole("group", { name: "Feed" });
    await feedGroup.getByRole("button", { name: "Following" }).click();

    // Carol, who the viewer doesn't follow, drops out.
    await expect(page.getByText(/^Nothing here yet/)).toBeVisible();
    await expect(page.getByText(carolPost.content, { exact: true })).not.toBeVisible();
    await expect(feedGroup.getByRole("button", { name: "Following" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page).toHaveURL("/");

    await page.reload();

    // feedScopeAtom persists to localStorage (lib/feed-scope.ts) — the choice
    // survives, but `/` never grows a search param for it.
    await expect(
      page.getByRole("group", { name: "Feed" }).getByRole("button", { name: "Following" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(page).toHaveURL("/");
  });

  // A "signed out, only the Global feed is available" test used to live here.
  // The app has no anonymous surface any more (issue #36): `post.list` is
  // `protectedProcedure`, and `use-require-signed-in.ts` bounces a signed-out
  // visitor to `/login` before the feed ever mounts. `like.spec.ts`'s "signed
  // out, the site gate holds a visitor at /login" test already covers that
  // redirect — this one would just be racing it.
});

test.describe("ranked home snapshot (issue #305)", () => {
  test("a post created after the snapshot stays out until Refresh, then joins without losing the old order", async ({
    page,
    db,
  }) => {
    // Seeded BEFORE the first page builds its snapshot, so it is in it.
    const author = await db.createUser(uniqueUser("snapshot"));
    const marker = Date.now().toString();
    const [before] = await db.seedPosts(author.id, 1, {
      content: () => `Snapshot before ${marker}`,
    });
    if (!before) throw new Error("seedPosts returned no row");

    await page.goto("/");
    await expectRankedPostText(page, before.content);

    // Created AFTER the snapshot froze: the composer's and any background
    // auto-refetch hydrate the SAME snapshot, so this candidate is absent
    // until an explicit Refresh mints a new sequence.
    const [after] = await db.seedPosts(author.id, 1, {
      content: () => `Snapshot after ${marker}`,
    });
    if (!after) throw new Error("seedPosts returned no row");
    // Coming back to the tab reads the snapshot again, unless the feed is just
    // then loading its next page. The like it brings shows that the answer is on
    // the page, so the missing post is really missing.
    await db.seedLike(before.id, author.id);
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
      await expect(likeButtonFor(page, before.content)).toContainText("1", { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(page.getByText(after.content, { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Refresh" }).first().click();

    // Live visibility after Refresh: the new candidate joins and the old one
    // survives — the fixed sequence grows rather than restarting empty.
    await expectRankedPostText(page, after.content);
    await expectRankedPostText(page, before.content);
  });
});

test.describe("home feed pagination", () => {
  for (const route of ["/", "/discover"]) {
    test(`scrolling ${route} automatically loads the next page`, async ({ page, db }) => {
      const author = await db.createUser(uniqueUser("scroll"));
      const marker = `Auto scroll ${Date.now().toString()}`;
      await db.seedPosts(author.id, 41, { content: (index) => `${marker} ${String(index)}` });
      await page.goto(route === "/discover" ? `/discover?q=${encodeURIComponent(marker)}` : route);
      const posts = page.getByRole("button", { name: /^Like this post/ });
      await expect(posts).toHaveCount(20);
      await page.getByRole("button", { name: "Load more", exact: true }).scrollIntoViewIfNeeded();
      await expect(posts).toHaveCount(40);
    });
  }

  test("load more fetches page 2 without duplicating any post", async ({ page, db }) => {
    // A throwaway author, and their own profile feed rather than the global
    // home feed: the global feed accumulates posts from every other spec in
    // this run (workers are pinned to 1, and the database is only truncated
    // once — see playwright.config.ts and global-setup.ts), so "seed 25,
    // click Load more once, exhausted" would be a fragile assumption there —
    // by the time this spec runs there could easily be a third page from
    // unrelated posts. A fresh author's profile feed is scoped to `authorId`
    // server-side (packages/api/src/posts.ts), so nothing another spec seeds
    // can land in it.
    const author = await db.createUser(uniqueUser("paginator"));
    const marker = `Pagination probe ${Date.now().toString()}`;
    // POST_PAGE_SIZE is 20 (packages/api/src/constants.ts); 25 posts
    // guarantees a second, partial page.
    const seeded = await db.seedPosts(author.id, 25, {
      content: (index) => `${marker} #${String(index + 1)}`,
    });

    await page.goto(`/@${author.username}`);

    const loadMore = page.getByRole("button", { name: "Load more" });
    await expect(loadMore).toBeVisible();
    await loadMore.click();
    // All 25 fit across the two pages this seeds, so the button disappears
    // once page 2 lands — a stand-in for "there was in fact a second fetch".
    await expect(loadMore).toBeHidden();

    // Exact-match, one at a time, rather than one regex sweep: a substring
    // sweep over ancestor `div`s would also match the outer containers whose
    // text happens to include every post's content (they all bubble up to
    // the same feed list), inflating the count without a real duplicate in
    // sight. An exact match only lands on the post's own <p>, so
    // toHaveCount(1) for every seeded post is a direct "no duplicates, none
    // missing" assertion.
    for (const post of seeded) {
      await expect(page.getByText(post.content, { exact: true })).toHaveCount(1);
    }
  });
});

test.describe("post card header on a narrow viewport", () => {
  // Issue #278: on a phone-width screen the display name, handle, timestamp
  // and kebab must share ONE row — the name ellipsizes, nothing folds onto a
  // second line. jsdom computes no layout, so the component suite cannot see
  // wrapping; a real viewport is the cheapest layer that can.
  test("a long display name truncates instead of wrapping the header onto two lines", async ({
    page,
    db,
  }) => {
    // The throwaway author's handle is irrelevant to the assertion; it is the
    // display name that has to be long enough that name + handle + timestamp
    // + kebab cannot fit side by side at 390px without the name yielding.
    const author = await db.createUser({
      ...uniqueUser("longname"),
      name: "Longdisplayname Fixture With More Characters Than One Row",
    });
    const marker = `Header row probe ${Date.now().toString()}`;
    const [seeded] = await db.seedPosts(author.id, 1, { content: () => marker });
    if (!seeded) throw new Error("seedPosts returned no row");

    await page.setViewportSize({ width: 390, height: 844 });
    // This author's profile feed, not the global one: `authorId` scopes it
    // server-side, so nothing any other spec has seeded can interfere.
    await page.goto(`/@${author.username}`);

    // The deepest div holding the content text is the card's content column,
    // which also holds the header row — the avatar link stays outside it, so
    // the only link named after the author inside is the name+handle anchor.
    const card = postCardWithText(page, marker);
    const nameLink = card.getByRole("link", { name: /Longdisplayname Fixture/ });
    const timestamp = card.locator("time").first();
    const kebab = card.getByRole("button", { name: "More", exact: true });

    const [nameBox, timeBox, kebabBox] = await Promise.all([
      nameLink.boundingBox(),
      timestamp.boundingBox(),
      kebab.boundingBox(),
    ]);
    if (!nameBox || !timeBox || !kebabBox) {
      throw new Error("expected the name, timestamp and kebab to have layout boxes");
    }

    // `items-center` puts every element of one row at the same vertical
    // center; a header that wrapped onto two lines separates them by a full
    // line height, which dwarfs this tolerance at these font sizes.
    for (const box of [nameBox, timeBox, kebabBox]) {
      const center = box.y + box.height / 2;
      const nameCenter = nameBox.y + nameBox.height / 2;
      expect(Math.abs(center - nameCenter)).toBeLessThan(4);
    }

    // The row compresses its contents; the page must not grow a horizontal
    // scrollbar because the timestamp refuses to fold.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  // An edited post has two dates to show. In the author's row they left the name
  // no width at all and pushed the menu off a phone's screen, both in a feed and
  // above a reply.
  test("an edited post keeps its author's name and its menu on a small phone", async ({
    page,
    db,
  }) => {
    const author = await db.createUser(uniqueUser("editedauthor"));
    const marker = `Edited header probe ${Date.now().toString()}`;
    const [edited] = await db.seedPosts(author.id, 1, {
      content: () => marker,
      editedAt: new Date(),
    });
    if (!edited) throw new Error("seedPosts returned no row");
    const replier = await db.createUser(uniqueUser("editedreplier"));
    const reply = await db.seedReply(replier.id, edited.id, "A reply to an edited post");

    await page.setViewportSize({ width: 320, height: 568 });
    // French has the longer labels.
    await page
      .context()
      .addCookies([{ name: "PARAGLIDE_LOCALE", value: "fr", domain: "localhost", path: "/" }]);
    for (const path of [`/@${author.username}`, `/post/${reply.id}`]) {
      await page.goto(path);
      const card = postCardWithText(page, marker);
      await expect(card.getByText(/Modifiée/)).toBeVisible();
      const nameBox = await card.getByText(author.name, { exact: true }).boundingBox();
      const menuBox = await card.getByRole("button", { name: "Plus", exact: true }).boundingBox();
      if (!nameBox || !menuBox) throw new Error("expected the name and the menu to have boxes");
      expect(nameBox.width).toBeGreaterThan(20);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(320);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    }
  });
});
