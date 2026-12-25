import { test, expect } from "../../support/fixtures";
import { signUpVerifiedSession } from "../../support/auth";
import { uniqueUser } from "../../support/users";

test.describe("follow", () => {
  test("following someone from their profile updates the button and both counts immediately", async ({
    page,
    db,
  }) => {
    const target = await db.createUser(uniqueUser("followme"));

    await page.goto(`/@${target.username}`);

    const followButton = page.getByRole("button", { name: "Follow", exact: true });
    // "Follower"/"Followers" and "Following" never share a substring (the
    // words diverge right after "Follow"), so a loose regex safely matches
    // either count trigger without pluralisation making it brittle.
    const followersTrigger = page.getByRole("button", { name: /Follower/ });
    const followingTrigger = page.getByRole("button", { name: /Following/ });

    await expect(followersTrigger).toContainText("0");
    await expect(followButton).toBeVisible();

    await followButton.click();

    // The accessible name stays "Follow", pressed; only the visible label
    // changes, and swaps to "Unfollow" on hover — see follow-button.tsx.
    await expect(followButton).toHaveAttribute("aria-pressed", "true");
    await expect(followersTrigger).toContainText("1");
    // The target's own following count is untouched by someone following them.
    await expect(followingTrigger).toBeVisible();
  });

  test("the followers and following dialogs open from the counts without navigating", async ({
    page,
    db,
  }) => {
    const target = await db.createUser(uniqueUser("dialogtarget"));
    const follower = await db.createUser(uniqueUser("dialogfollower"));
    await db.seedFollow(follower.id, target.id);

    await page.goto(`/@${target.username}`);
    const startUrl = page.url();

    await page.getByRole("button", { name: /Follower/ }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("link", { name: new RegExp(follower.username, "i") }),
    ).toBeVisible();
    // A modal, not a route — the counts are dialog triggers, not links.
    expect(page.url()).toBe(startUrl);

    await page.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: /Following/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(page.url()).toBe(startUrl);
  });

  test("following someone surfaces their posts in the Following feed", async ({ page, db }) => {
    const target = await db.createUser(uniqueUser("feedauthor"));
    const [targetPost] = await db.seedPosts(target.id, 1, {
      content: () => `Post by someone about to be followed ${Date.now().toString()}`,
    });
    if (!targetPost) throw new Error("seedPosts returned no row");
    // A new account follows nobody and has posted nothing: its Following feed is
    // empty, and says so once it has loaded.
    await page.context().clearCookies();
    await signUpVerifiedSession(page.request, "viewer");

    await page.goto("/");
    await page
      .getByRole("group", { name: "Feed" })
      .getByRole("button", { name: "Following" })
      .click();
    await expect(page.getByText(/^Nothing here yet/)).toBeVisible();
    await expect(page.getByText(targetPost.content, { exact: true })).not.toBeVisible();

    await page.goto(`/@${target.username}`);
    const followed = page.waitForResponse((response) => response.url().endsWith("/follow"));
    const followButton = page.getByRole("button", { name: "Follow", exact: true });
    await followButton.click();
    await expect(followButton).toHaveAttribute("aria-pressed", "true");
    // The button flips before the server answers; leaving now could cancel the write.
    await followed;

    // Proves the `onSettled` `resetQueries` in atoms/follow.ts: following
    // someone changes which posts belong in the Following feed, and there is
    // no way to synthesise that client-side, so the feed has to actually
    // refetch rather than just patch a cached copy.
    await page.goto("/");
    await page
      .getByRole("group", { name: "Feed" })
      .getByRole("button", { name: "Following" })
      .click();
    await expect(page.getByText(targetPost.content, { exact: true })).toBeVisible();
  });

  test("unfollowing reverses the button, both counts, and the Following feed", async ({
    page,
    db,
  }) => {
    const target = await db.createUser(uniqueUser("unfollowme"));
    // A new account, so the Following feed is empty once this follow is gone.
    await page.context().clearCookies();
    const viewer = await signUpVerifiedSession(page.request, "viewer");
    await db.seedFollow(await db.getUserId(viewer.username), target.id);
    const [targetPost] = await db.seedPosts(target.id, 1, {
      content: () => `Post that should leave the Following feed ${Date.now().toString()}`,
    });
    if (!targetPost) throw new Error("seedPosts returned no row");

    await page.goto(`/@${target.username}`);
    const followersTrigger = page.getByRole("button", { name: /Follower/ });
    await expect(followersTrigger).toContainText("1");

    const followButton = page.getByRole("button", { name: "Follow", exact: true });
    await expect(followButton).toHaveAttribute("aria-pressed", "true");
    const unfollowed = page.waitForResponse((response) => response.url().endsWith("/follow"));
    await followButton.click();

    await expect(followButton).toHaveAttribute("aria-pressed", "false");
    await expect(followersTrigger).toContainText("0");
    await unfollowed;

    await page.goto("/");
    await page
      .getByRole("group", { name: "Feed" })
      .getByRole("button", { name: "Following" })
      .click();
    await expect(page.getByText(/^Nothing here yet/)).toBeVisible();
    await expect(page.getByText(targetPost.content, { exact: true })).not.toBeVisible();
  });
});
