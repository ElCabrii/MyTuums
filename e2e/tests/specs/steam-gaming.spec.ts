import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";

/**
 * A Steam account from Settings to the profile and back, through the real Worker
 * and its `GAMING_API` service binding, which `fakeGaming` answers. Only Steam's
 * own page is served here. The linking rules and who may see what are pinned in
 * rest-gaming.int.test.ts.
 */

// A new account every time, so a retry starts with nothing linked.
test.use({ storageState: { cookies: [], origins: [] } });

/** What Steam adds to the return address once the person has signed in. */
const STEAM_ASSERTION = {
  ns: "http://specs.openid.net/auth/2.0",
  mode: "id_res",
  op_endpoint: "https://steamcommunity.com/openid/login",
  claimed_id: "https://steamcommunity.com/openid/id/76561190000000000",
  identity: "https://steamcommunity.com/openid/id/76561190000000000",
  response_nonce: "2026-12-24T10:00:00Zabc",
  assoc_handle: "1234567890",
  signed: "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  sig: "c2lnbmF0dXJl",
};

test("a linked Steam library shows on the profile until the account is unlinked", async ({
  page,
  bobPage,
}) => {
  const { username } = await signUpVerifiedSession(page.request, "steam");
  await page.route("https://steam.test/**", (route) => {
    const return_to = new URL(route.request().url()).searchParams.get("openid.return_to") ?? "";
    const callback = new URL(return_to);
    for (const [name, value] of Object.entries({ ...STEAM_ASSERTION, return_to }))
      callback.searchParams.set(`openid.${name}`, value);
    const href = callback.href.replaceAll("&", "&amp;");
    return route.fulfill({ contentType: "text/html", body: `<a href="${href}">Sign in</a>` });
  });

  await page.goto("/settings/account");
  await page.getByRole("checkbox", { name: /^I agree that MyTuums reads my public Steam/ }).check();
  await page.getByRole("button", { name: "Link Steam account" }).click();
  await page.getByRole("link", { name: "Sign in" }).click();

  await expect(
    page.getByRole("heading", { name: `Link this Steam account to @${username}?` }),
  ).toBeVisible();
  // The whole address: Steam's proof is out of it.
  await expect(page).toHaveURL("/settings/gaming/callback/steam");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(page.getByText("Gordon is linked. Only you can see it for now.")).toBeVisible();
  await expect(page).toHaveURL("/settings/account");

  await page
    .getByRole("group", { name: "Who can see this account" })
    .getByRole("button", { name: "Everyone" })
    .click();
  await page.getByRole("switch", { name: "Show Steam library" }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  // The owner sees the library whatever the settings say; Bob only because they were saved.
  for (const viewer of [page, bobPage]) {
    await viewer.goto(`/@${username}`);
    await viewer.getByRole("button", { name: "Steam", exact: true }).click();
    await expect(viewer.getByText("Half-Life", { exact: true })).toBeVisible();
  }

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Unlink Gordon?" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(page.getByText("Account unlinked.")).toBeVisible();

  // The tab is also missing while the profile loads. Its own address says when no
  // account is left, and leaving that view then takes the tab away.
  await page.goto(`/@${username}?filter=steam`);
  await expect(page.getByText("No Steam account to show here.")).toBeVisible();
  const profileContent = page.getByRole("group", { name: "Profile content" });
  await profileContent.getByRole("button", { name: "Posts" }).click();
  await expect(profileContent).toHaveCount(0);
});
