import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";
import { postCardWithText } from "../../support/post-card";

/**
 * A FACEIT account from Settings to the profile, into a post and back out, through the
 * real Worker and its `GAMING_API` service binding, which `fakeGaming` answers. Only
 * FACEIT's own page is served here. The linking rules, who may see what and the signed
 * match card are pinned in rest-gaming.int.test.ts and rest-match-cards.int.test.ts.
 */

// A new account every time, so a retry starts with nothing linked.
test.use({ storageState: { cookies: [], origins: [] } });

/** Where FACEIT sends the browser back: the address MyTuums asked for, with a code and its issuer. */
function faceitReturn(authorizeUrl: string): string {
  const asked = new URL(authorizeUrl).searchParams;
  const callback = new URL(asked.get("redirect_uri") ?? "");
  callback.searchParams.set("code", "synthetic-code");
  callback.searchParams.set("state", asked.get("state") ?? "");
  callback.searchParams.set("iss", "https://api.faceit.com/auth");
  return callback.href;
}

test("a linked FACEIT account shows its level and matches and puts one in a post until it is unlinked", async ({
  page,
  signedOutPage: readerPage,
}) => {
  const { username } = await signUpVerifiedSession(page.request, "faceit");
  await page.route("https://faceit.test/**", (route) => {
    const href = faceitReturn(route.request().url()).replaceAll("&", "&amp;");
    return route.fulfill({ contentType: "text/html", body: `<a href="${href}">Sign in</a>` });
  });

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Link FACEIT", exact: true }).click();
  const consent = page.getByRole("dialog").getByRole("checkbox");
  const link = page.getByRole("button", { name: "Link FACEIT account" });
  await expect(consent).not.toBeChecked();
  await expect(link).toBeDisabled();
  await consent.check();
  await link.click();
  await page.getByRole("link", { name: "Sign in" }).click();

  await expect(
    page.getByRole("heading", { name: `Link this FACEIT account to @${username}?` }),
  ).toBeVisible();
  // The whole address: FACEIT's code is out of it.
  await expect(page).toHaveURL("/settings/gaming/callback/faceit");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(
    page.getByText(/gordon_cs\S* is linked\. Only you can see it for now\./),
  ).toBeVisible();

  await page.getByRole("button", { name: "Manage gordon_cs" }).click();
  const visibility = page.getByRole("combobox", { name: "Who can see this account" });
  const showMatches = page.getByRole("switch", { name: "Show matches" });
  await expect(visibility).toContainText("Only me");
  await expect(showMatches).not.toBeChecked();
  await visibility.click();
  await page.getByRole("option", { name: "Everyone" }).click();
  await showMatches.click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  // Somebody else sees the level and the matches because the settings were saved.
  await signUpVerifiedSession(readerPage.request, "reader");
  await readerPage.goto(`/@${username}`);
  const rail = readerPage
    .getByRole("complementary")
    .getByRole("region", { name: "Gaming accounts" });
  await expect(rail.getByText("Level 8", { exact: true })).toBeVisible();
  await rail.getByRole("button", { name: "View matches" }).click();
  await expect(
    readerPage.getByRole("dialog", { name: "gordon_cs" }).getByRole("listitem"),
  ).toContainText([/Mirage.*Win 13–9/]);

  await page.goto("/");
  await page.getByRole("button", { name: "Add CS2 match" }).click();
  await page
    .getByRole("dialog", { name: "Add CS2 match" })
    .getByRole("button", { name: /Mirage/ })
    .click();
  await expect(page.getByRole("button", { name: "Remove match" })).toBeVisible();
  const text = `Thirteen to nine ${Date.now().toString()}`;
  const composer = page.getByPlaceholder(/^Share a gaming update/);
  await composer.fill(text);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  // The draft clears only once the post is published.
  await expect(composer).toHaveValue("");

  await readerPage.goto(`/@${username}`);
  const post = postCardWithText(readerPage, text);
  await expect(post.getByText("Mirage", { exact: true })).toBeVisible();
  await expect(post.getByText("Win 13–9", { exact: true })).toBeVisible();

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage gordon_cs" }).click();
  await page.getByRole("button", { name: "Unlink gordon_cs" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(page.getByText("Account unlinked.")).toBeVisible();

  await readerPage.reload();
  await expect(post.getByText(text, { exact: true })).toBeVisible();
  await expect(post.getByText("Mirage", { exact: true })).toHaveCount(0);
});
