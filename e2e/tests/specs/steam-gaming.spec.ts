import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";
import { postCardWithText } from "../../support/post-card";

/**
 * A Steam account from Settings to the profile and back, through the real Worker
 * and its `GAMING_API` service binding, which `fakeGaming` answers. Only Steam's
 * own page is served here. The linking rules and who may see what are pinned in
 * rest-gaming.int.test.ts, and what a post may show in rest-steam-game-cards.int.test.ts.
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

test("a linked Steam library shows on the profile and in a post until the account is unlinked", async ({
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
  await page.getByRole("button", { name: "Link Steam", exact: true }).click();
  await page.getByRole("checkbox", { name: /^I agree that MyTuums reads my public Steam/ }).check();
  await page.getByRole("button", { name: "Link Steam account" }).click();
  await page.getByRole("link", { name: "Sign in" }).click();

  await expect(
    page.getByRole("heading", { name: `Link this Steam account to @${username}?` }),
  ).toBeVisible();
  // The whole address: Steam's proof is out of it.
  await expect(page).toHaveURL("/settings/gaming/callback/steam");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(page.getByText(/Gordon\S* is linked\. Only you can see it for now\./)).toBeVisible();
  await expect(page).toHaveURL("/settings/account");

  await page.getByRole("button", { name: "Manage Gordon" }).click();
  await page.getByRole("combobox", { name: "Who can see this account" }).click();
  await page.getByRole("option", { name: "Everyone" }).click();
  const gamePages = page.getByRole("switch", { name: "Show on game pages" });
  await expect(gamePages).toBeDisabled();
  await page.getByRole("switch", { name: "Show Steam library" }).click();
  await gamePages.click();
  await expect(page.getByText(/^By saving, you agree that people who follow you/)).toBeVisible();
  await page.getByRole("switch", { name: "Achievements" }).click();
  await expect(page.getByText(/^By saving, you agree that MyTuums reads from Steam/)).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();

  await expect(page.getByText(/achievement counts will start to arrive from Steam/)).toBeVisible();

  // On a game's page the numbers are the owner's alone.
  await page.goto("/games/doom");
  const own = page.getByRole("region", { name: "Your accounts" });
  await expect(own.getByRole("listitem")).toHaveText("Steam142.5 hr played12 of 50 achievements");
  const answered = bobPage.waitForResponse((response) =>
    response.url().endsWith("/gaming-accounts/games/doom"),
  );
  await bobPage.goto("/games/doom");
  expect(await (await answered).json()).toEqual({ status: "ok", items: [] });
  await expect(bobPage.getByRole("region", { name: "Your accounts" })).toHaveCount(0);

  // The owner agreed to be named to followers, so Bob sees them once he is one.
  const followed = bobPage.getByRole("region", { name: "People you follow who own this game" });
  await expect(followed).toHaveCount(0);
  await bobPage.goto(`/@${username}`);
  const follow = bobPage.getByRole("button", { name: "Follow", exact: true });
  const following = bobPage.waitForResponse((response) => response.url().endsWith("/follow"));
  await follow.click();
  expect((await following).status()).toBe(200);
  await bobPage.goto("/games/doom");
  const person = followed.getByRole("listitem");
  await expect(person).toContainText("142.5 hr played12 of 50 achievements");
  await expect(person.getByRole("link")).toHaveAttribute("href", `/@${username}`);
  await expect(followed).not.toContainText("Gordon");

  // The owner sees the library whatever the settings say; Bob only because they were saved.
  for (const viewer of [page, bobPage]) {
    await viewer.goto(`/@${username}`);
    const rail = viewer.getByRole("complementary").getByRole("region", { name: "Gaming accounts" });
    const card = rail.getByRole("button", { name: /^Gordon Steam 2 games, .*, 12 achievements/ });
    await card.click();
    const library = viewer.getByRole("dialog", { name: "Gordon" });
    await expect(library.getByText("Half-Life", { exact: true })).toBeVisible();
    await expect(library.getByText("12 of 50 achievements")).toBeVisible();
    const sorted = viewer.waitForResponse((response) =>
      response.url().includes("sort=achievements"),
    );
    await library.getByRole("button", { name: "Achievements", exact: true }).click();
    expect((await sorted).status()).toBe(200);

    // `fakeGaming` answers the same games whatever is asked, so the request is the evidence.
    const asked = viewer.waitForResponse((response) => {
      const { pathname, searchParams } = new URL(response.url());
      return (
        pathname.endsWith("/steam-library") &&
        searchParams.get("sort") === "name" &&
        searchParams.get("q") === "half"
      );
    });
    await library.getByRole("button", { name: "Name", exact: true }).click();
    await library.getByRole("searchbox", { name: "Search by name" }).fill("half");
    expect((await asked).status()).toBe(200);
    await expect(library.getByText("Half-Life", { exact: true })).toBeVisible();

    await viewer.keyboard.press("Escape");
    await expect(library).toHaveCount(0);
    await expect(card).toBeFocused();
    await expect(viewer).toHaveURL(`/@${username}`);
  }

  // Back from a game returns to the open library. The games `fakeGaming` knows are not in
  // the seeded catalog, so the first one gets a page here.
  await bobPage.route("**/steam-library*", async (route) => {
    const response = await route.fetch();
    // SAFETY: the API's own answer, whose shape the contract tests pin; only `game` changes.
    const body = (await response.json()) as { items: { game: object | null }[] };
    if (body.items[0]) body.items[0].game = { slug: "elden-ring", coverMediaPath: null };
    await route.fulfill({ response, json: body });
  });
  await bobPage.reload();
  await bobPage.getByRole("button", { name: /^Gordon Steam 2 games/ }).click();
  const library = bobPage.getByRole("dialog", { name: "Gordon" });
  await expect(library).toBeFocused();
  await library.getByRole("link", { name: /Half-Life/ }).click();
  await expect(bobPage.getByRole("heading", { name: "ELDEN RING", level: 1 })).toBeVisible();
  await expect(library).toHaveCount(0);
  await bobPage.goBack();
  await expect(library.getByText("Half-Life", { exact: true })).toBeVisible();

  // A game in a post: what Bob sees was stored with it.
  await page.goto("/");
  await page.getByRole("button", { name: "Add game" }).click();
  const picker = page.getByRole("dialog", { name: "Add game" });
  await expect(picker.getByText(/^By adding a game to your post, you agree/)).toBeVisible();
  await picker.getByRole("button", { name: /^Half-Life/ }).click();
  await expect(page.getByRole("button", { name: "Remove game" })).toBeVisible();
  const text = `Back in City 17 ${Date.now().toString()}`;
  const composer = page.getByPlaceholder(/^Share a gaming update/);
  await composer.fill(text);
  await page.getByRole("button", { name: "Post", exact: true }).click();
  // The draft clears only once the post is published.
  await expect(composer).toHaveValue("");
  await bobPage.goto(`/@${username}`);
  const post = postCardWithText(bobPage, text);
  await expect(post).toContainText("Half-Life1 hr played · 12 of 50 achievements");

  // `fakeGaming` goes on answering the counts, as Gaming does until it hears: Core hides them at once.
  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage Gordon" }).click();
  await page.getByRole("switch", { name: "Achievements" }).click();
  await expect(page.getByText(/^Saving deletes your achievement counts/)).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
  for (const viewer of [page, bobPage]) {
    await viewer.goto(`/@${username}`);
    await viewer.getByRole("button", { name: /^Gordon Steam 2 games/ }).click();
    const shown = viewer.getByRole("dialog", { name: "Gordon" });
    await expect(shown.getByText("Half-Life", { exact: true })).toBeVisible();
    await expect(shown.getByRole("button", { name: "Name", exact: true })).toBeVisible();
    await expect(viewer.getByText(/achievements/i)).toHaveCount(0);
  }

  // Erased from the post too, which keeps the game and its play time.
  await expect(post).toContainText("1 hr played");
  await expect(post).not.toContainText("achievements");

  await page.goto("/games/doom");
  await expect(own.getByRole("listitem")).toHaveText("Steam142.5 hr played");
  await bobPage.goto("/games/doom");
  await expect(person).toContainText("142.5 hr played");
  await expect(person).not.toContainText("achievements");

  // Turned off, it hides the owner at the next look, and leaves the library on the profile.
  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Manage Gordon" }).click();
  await gamePages.click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Settings saved.")).toBeVisible();
  const hidden = bobPage.waitForResponse((response) =>
    response.url().endsWith("/following/games/doom"),
  );
  await bobPage.reload();
  expect(await (await hidden).json()).toMatchObject({ status: "ok", items: [], total: 0 });
  await expect(followed).toHaveCount(0);

  // Bob is shared with other specs, so he leaves as he came.
  await bobPage.goto(`/@${username}`);
  await follow.click();
  await expect(follow).toHaveAttribute("aria-pressed", "false");

  await page.getByRole("button", { name: "Unlink Gordon" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(page.getByText("Account unlinked.")).toBeVisible();

  // The rail is also missing while it loads, so wait for its answer. The address is
  // the former Steam tab's, which now opens the posts.
  const gaming = page.waitForResponse((response) => response.url().endsWith("/gaming"));
  await page.goto(`/@${username}?filter=steam`);
  expect(await (await gaming).json()).toEqual({ status: "ok", accounts: [] });
  const filters = page.getByRole("group", { name: "Profile activity" });
  await expect(filters.getByRole("button", { name: "All" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("region", { name: "Gaming accounts" })).toHaveCount(0);

  // The post outlives the account, without its game.
  await bobPage.goto(`/@${username}`);
  await expect(post).toBeVisible();
  await expect(bobPage.getByText("Half-Life", { exact: true })).toHaveCount(0);
});
