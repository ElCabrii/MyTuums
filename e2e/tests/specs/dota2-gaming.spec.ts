import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";
import { postCardWithText } from "../../support/post-card";
import { linkSteamAccount } from "../../support/steam";

/**
 * Dota 2 on a linked Steam account: from the switch in Settings to the profile, into a
 * post and back out, through the real Worker and its `GAMING_API` service binding, which
 * `fakeGaming` answers. Who may see what, the signed card and the consent held while it is
 * posted are pinned in rest-gaming.int.test.ts and rest-match-cards.int.test.ts.
 */

// A new account every time, so a retry starts with nothing linked.
test.use({ storageState: { cookies: [], origins: [] } });

test("Dota 2 matches show on the profile and in a post until they are turned off", async ({
  page,
  signedOutPage: readerPage,
}) => {
  const { username } = await signUpVerifiedSession(page.request, "dota");
  await linkSteamAccount(page.request);

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage Gordon" }).click();
  const dota2 = page.getByRole("switch", { name: "Dota 2 matches" });
  const showMatches = page.getByRole("switch", { name: "Show matches" });
  await expect(dota2).not.toBeChecked();
  await expect(showMatches).toBeDisabled();
  await page.getByRole("combobox", { name: "Who can see this account" }).click();
  await page.getByRole("option", { name: "Everyone" }).click();
  await dota2.click();
  await expect(
    page.getByText(/^By saving, you agree that MyTuums reads and stores your Dota 2 match history/),
  ).toBeVisible();
  await expect(showMatches).not.toBeChecked();
  await showMatches.click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  // Somebody else sees them because the settings were saved, and never the library.
  await signUpVerifiedSession(readerPage.request, "reader");
  await readerPage.goto(`/@${username}`);
  const rail = readerPage
    .getByRole("complementary")
    .getByRole("region", { name: "Gaming accounts" });
  await expect(rail).toContainText("27 of 50");
  await rail.getByRole("button", { name: "View matches" }).click();
  await expect(
    readerPage.getByRole("dialog", { name: "Gordon" }).getByRole("listitem"),
  ).toContainText([/Anti-Mage.*Win/]);

  await page.goto("/");
  await expect(page.getByRole("button", { name: "Add game" })).toBeVisible();
  await page.getByRole("button", { name: "Add Dota 2 match" }).click();
  await page
    .getByRole("dialog", { name: "Add Dota 2 match" })
    .getByRole("button", { name: /Anti-Mage/ })
    .click();
  await expect(page.getByRole("button", { name: "Remove match" })).toBeVisible();
  const text = `Farmed for it ${Date.now().toString()}`;
  const composer = page.getByPlaceholder(/^Share a gaming update/);
  await composer.fill(text);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  // The draft clears only once the post is published.
  await expect(composer).toHaveValue("");

  await readerPage.goto(`/@${username}`);
  const post = postCardWithText(readerPage, text);
  await expect(post.getByText("Anti-Mage", { exact: true })).toBeVisible();

  // `fakeGaming` goes on answering them, as Gaming does until it hears: Core hides them at once.
  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage Gordon" }).click();
  await dota2.click();
  await expect(page.getByText(/^Saving deletes your Dota 2 matches/)).toBeVisible();
  await expect(showMatches).not.toBeChecked();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  await readerPage.reload();
  await expect(post.getByText(text, { exact: true })).toBeVisible();
  await expect(post.getByText("Anti-Mage", { exact: true })).toHaveCount(0);
  await expect(rail.getByText("Gordon", { exact: true })).toBeVisible();
  await expect(rail.getByRole("button", { name: "View matches" })).toHaveCount(0);

  // Nothing is left to add to a post.
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Add game" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add Dota 2 match" })).toHaveCount(0);
});
