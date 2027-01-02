import type { APIRequestContext } from "@playwright/test";
import { z } from "zod";
import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";
import { postCardWithText } from "../../support/post-card";

/**
 * A Riot account from Settings to the profile, into a post and back out, through the
 * real Worker and its `GAMING_API` service binding, which `fakeGaming` answers. Only
 * Riot's own page is served here. The linking rules, who may see what and the signed
 * match card are pinned in rest-gaming.int.test.ts and rest-match-cards.int.test.ts.
 */

// A new account every time, so a retry starts with nothing linked.
test.use({ storageState: { cookies: [], origins: [] } });

/** Where Riot sends the browser back: the address MyTuums asked for, with a one-use code. */
function riotReturn(authorizeUrl: string): URL {
  const asked = new URL(authorizeUrl).searchParams;
  const callback = new URL(asked.get("redirect_uri") ?? "");
  callback.searchParams.set("code", "synthetic-code");
  callback.searchParams.set("state", asked.get("state") ?? "");
  return callback;
}

/** Links a Riot account without the browser, for whoever only has to own one. */
async function linkRiotAccount(request: APIRequestContext) {
  const accounts = "/api/v1/me/gaming-accounts";
  const begun = await request.post(`${accounts}/link-attempts`, {
    data: { provider: "riot", consent: true },
  });
  await expect(begun).toBeOK();
  const { authorizeUrl } = z.object({ authorizeUrl: z.url() }).parse(await begun.json());
  const { searchParams } = riotReturn(authorizeUrl);
  const linked = await request.post(`${accounts}/link-completions`, {
    data: { state: searchParams.get("state"), entries: [...searchParams] },
  });
  await expect(linked).toBeOK();
}

test("a linked Riot account shows its matches and puts one in a post until it is unlinked", async ({
  page,
  signedOutPage: rivalPage,
}) => {
  const { username } = await signUpVerifiedSession(page.request, "riot");
  await page.route("https://riot.test/**", (route) => {
    const href = riotReturn(route.request().url()).href.replaceAll("&", "&amp;");
    return route.fulfill({ contentType: "text/html", body: `<a href="${href}">Sign in</a>` });
  });

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Link Riot Games", exact: true }).click();
  const consent = page.getByRole("checkbox", {
    name: /^I agree that MyTuums reads and stores my Riot ID/,
  });
  const link = page.getByRole("button", { name: "Link Riot Games account" });
  await expect(consent).not.toBeChecked();
  await expect(link).toBeDisabled();
  await consent.check();
  await link.click();
  await page.getByRole("link", { name: "Sign in" }).click();

  await expect(
    page.getByRole("heading", { name: `Link this Riot Games account to @${username}?` }),
  ).toBeVisible();
  // The whole address: Riot's code is out of it.
  await expect(page).toHaveURL("/settings/gaming/callback/riot");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(
    page.getByText(/Faker#KR1\S* is linked\. Only you can see it for now\./),
  ).toBeVisible();
  await expect(page).toHaveURL("/settings/account");

  await page.getByRole("button", { name: "Manage Faker#KR1" }).click();
  const visibility = page.getByRole("combobox", { name: "Who can see this account" });
  const showMatches = page.getByRole("switch", { name: "Show matches" });
  await expect(visibility).toContainText("Only me");
  await expect(showMatches).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Public stats page" })).not.toBeChecked();

  await visibility.click();
  await page.getByRole("option", { name: "Everyone" }).click();
  await showMatches.click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  // Somebody else with a Riot account sees the matches because the settings were saved,
  // and can compare them with their own.
  await signUpVerifiedSession(rivalPage.request, "rival");
  await linkRiotAccount(rivalPage.request);
  await rivalPage.goto(`/@${username}`);
  const rail = rivalPage
    .getByRole("complementary")
    .getByRole("region", { name: "Gaming accounts" });
  await expect(rail.getByRole("listitem").filter({ hasText: /^(LoL|TFT) EUW$/ })).toHaveCount(2);
  await rail.getByRole("button", { name: "View matches" }).click();
  const matches = rivalPage.getByRole("dialog", { name: "Faker#KR1" });
  const recent = matches.getByRole("tabpanel", { name: "Recent" });
  await expect(recent.getByRole("listitem")).toContainText([/Ahri.*#2/]);
  await matches.getByRole("tab", { name: "Played together" }).click();
  const shared = matches.getByRole("tabpanel", { name: "Played together" });
  await expect(shared.getByText("1 match together")).toBeVisible();
  await expect(shared.getByRole("listitem")).toContainText([/You.*#2.*#5.*Opponents/]);

  await page.goto("/");
  await page.getByRole("button", { name: "Add match" }).click();
  await page
    .getByRole("dialog", { name: "Add match" })
    .getByRole("button", { name: /Ahri/ })
    .click();
  await expect(page.getByRole("button", { name: "Remove match" })).toBeVisible();
  const text = `Second place ${Date.now().toString()}`;
  const composer = page.getByPlaceholder(/^Share a gaming update/);
  await composer.fill(text);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  // The draft clears only once the post is published.
  await expect(composer).toHaveValue("");

  await rivalPage.goto(`/@${username}`);
  const post = postCardWithText(rivalPage, text);
  await expect(post.getByText("Ahri", { exact: true })).toBeVisible();
  await expect(post.getByText("#2", { exact: true })).toBeVisible();

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage Faker#KR1" }).click();
  await page.getByRole("button", { name: "Unlink Faker#KR1" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(page.getByText("Account unlinked.")).toBeVisible();

  await rivalPage.reload();
  await expect(post.getByText(text, { exact: true })).toBeVisible();
  await expect(post.getByText("Ahri", { exact: true })).toHaveCount(0);
});
