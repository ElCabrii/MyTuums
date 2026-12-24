import { expect, test } from "../../support/fixtures";
import { postCardWithText } from "../../support/post-card";
import { ALICE } from "../../support/users";

// The favorite journey (issue #314, stage 3), signed in as the project's
// default fixture account (alice). The catalog comes from the committed
// fixture seeded by global-setup, so the slugs are stable and nobody but
// alice favorites a game.

test.describe("game favorites", () => {
  test("favoriting from a game page shows the count and lands on the profile rail", async ({
    page,
  }) => {
    // A failed earlier attempt may have left the favorite in place.
    await expect(await page.request.delete("/api/v1/me/favorite-games/doom")).toBeOK();

    await page.goto("/games/doom");
    await expect(page.getByText("Favorites: 0")).toBeVisible();

    const nextAnswer = () =>
      page.waitForResponse((response) => response.url().endsWith("/me/favorite-games/doom"));
    const favorited = nextAnswer();
    const favorite = page.getByRole("button", { name: "Favorite", exact: true });
    await favorite.click();

    // The optimistic flip is the whole feedback: the button inverts and the
    // public count ticks, before any round trip.
    await expect(favorite).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText("Favorites: 1")).toBeVisible();
    // Leaving before the server answers could cancel the write.
    await favorited;

    // The showcase (Q26): alice's favorites are visible on her own profile —
    // and would be to any other signed-in viewer.
    await page.goto("/@alice");
    await expect(page.getByRole("region", { name: "Favorite games" })).toBeVisible();
    await expect(page.getByRole("link", { name: "DOOM", exact: true })).toBeVisible();

    // And the toggle is reversible.
    await page.goto("/games/doom");
    const unfavorited = nextAnswer();
    await expect(favorite).toHaveAttribute("aria-pressed", "true");
    await favorite.click();
    await expect(favorite).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByText("Favorites: 0")).toBeVisible();
    await unfavorited;
  });
});

test.describe("hashtag resolution", () => {
  test("a post's resolved tag links to Discover filtered on its game, an unresolved one to search", async ({
    page,
  }) => {
    // The fixture catalog answers `doom`; nothing answers `nothattag`.
    // Unique content prevents a previous attempt's post from satisfying the assertions.
    await page.goto("/");
    const composer = page.getByRole("textbox");
    const content = `Fresh from the #doom vault, not #nothattag ${Date.now().toString()}`;
    await composer.fill(content);
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await expect(composer).toHaveValue("");
    // Tag links belong to the post card. The author's chronological feed keeps
    // this assertion independent of accumulated global ranking snapshots.
    await page.goto(`/@${ALICE.username}`);
    await expect(page.getByText(content, { exact: true })).toBeVisible();

    const card = postCardWithText(page, content);
    const resolved = card.getByRole("link", { name: "#doom", exact: true });
    await expect(resolved).toHaveAttribute("href", "/discover?game=doom");
    await expect(card.getByRole("link", { name: "#nothattag", exact: true })).toHaveAttribute(
      "href",
      "/search?q=%23nothattag",
    );

    // Hovering the resolved tag previews the game card, with links to the
    // game's page inside it (cover + text share the destination). The card
    // opens after a hover delay and fetches the game, so allow both under CI
    // load rather than the default 5s.
    await resolved.hover();
    await expect(page.getByText(/^Favorites: \d+$/).first()).toBeVisible({ timeout: 15_000 });
    const viewGame = page.getByRole("link", { name: "View game page" }).first();
    await expect(viewGame).toHaveAttribute("href", "/games/doom");

    // The resolved link lands on Discover filtered to that game.
    await resolved.click();
    await expect(page).toHaveURL(/\/discover\?game=doom/);
    await expect(page.getByText("Posts about DOOM")).toBeVisible();
  });

  test("the composer's tag popover completes a partial tag with the catalog's key", async ({
    page,
  }) => {
    await page.goto("/");
    const composer = page.getByRole("textbox");
    // Typed character by character: completion keys off the caret's live
    // position, and typing leaves it right after the partial tag.
    await composer.click();
    await composer.pressSequentially("playing #do");

    // "do" matches both DOOM and worldofwarcraft (a substring of the key),
    // and popularity ranks WoW first — the issue's own `#wow` story. The
    // assertion follows the top suggestion, whichever the fixture ranks.
    const listbox = page.getByRole("listbox", { name: "Suggested games" });
    await expect(listbox).toBeVisible();
    const option = listbox.locator('[role="option"]').first();
    const offeredKey = await option.locator("text=/^#/").textContent();
    expect(offeredKey).toMatch(/^#[a-z0-9]+$/);

    await option.click();
    await expect(composer).toHaveValue(`playing ${offeredKey}`);
  });
});
