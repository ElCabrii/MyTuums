import { signUpVerifiedSession } from "../../support/auth";
import { expect, test } from "../../support/fixtures";

/**
 * A Chess.com account from Settings to the profile and back out, through the real Worker
 * and its `GAMING_API` service binding, which `fakeGaming` answers. Only Chess.com's own
 * page is served here. The linking rules and who may see the ratings are pinned in
 * rest-gaming.int.test.ts, and each state of the card in profile-gaming-rail.test.tsx.
 */

// A new account every time, so a retry starts with nothing linked.
test.use({ storageState: { cookies: [], origins: [] } });

test("a linked Chess.com account shows its ratings on the profile until they are hidden or it is unlinked", async ({
  page,
  bobPage,
}) => {
  const { username } = await signUpVerifiedSession(page.request, "chess");
  await page.route("https://chesscom.test/**", (route) => {
    const asked = new URL(route.request().url()).searchParams;
    const callback = new URL(asked.get("redirect_uri") ?? "");
    callback.searchParams.set("code", "synthetic-code");
    callback.searchParams.set("state", asked.get("state") ?? "");
    const href = callback.href.replaceAll("&", "&amp;");
    return route.fulfill({ contentType: "text/html", body: `<a href="${href}">Sign in</a>` });
  });

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Link Chess.com", exact: true }).click();
  const consent = page.getByRole("checkbox", {
    name: /^I agree that MyTuums reads my Chess\.com username/,
  });
  const link = page.getByRole("button", { name: "Link Chess.com account" });
  await expect(consent).not.toBeChecked();
  await expect(link).toBeDisabled();
  await consent.check();
  await link.click();
  await page.getByRole("link", { name: "Sign in" }).click();

  await expect(
    page.getByRole("heading", { name: `Link this Chess.com account to @${username}?` }),
  ).toBeVisible();
  // The whole address: Chess.com's code is out of it.
  await expect(page).toHaveURL("/settings/gaming/callback/chesscom");
  await page.getByRole("button", { name: "Link account" }).click();
  await expect(
    page.getByText(/gordon_plays\S* is linked\. Only you can see it for now\./),
  ).toBeVisible();
  await expect(page).toHaveURL("/settings/account");

  const manage = page.getByRole("button", { name: "Manage gordon_plays" });
  const showRatings = page.getByRole("switch", { name: "Show ratings" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  const saved = page.getByText("Settings saved.");
  await manage.click();
  await expect(showRatings).toBeChecked();
  const visibility = page.getByRole("combobox", { name: "Who can see this account" });
  await expect(visibility).toContainText("Only me");
  await visibility.click();
  await page.getByRole("option", { name: "Everyone" }).click();
  await save.click();
  await expect(saved).toBeVisible();

  await bobPage.goto(`/@${username}`);
  const rail = bobPage.getByRole("complementary").getByRole("region", { name: "Gaming accounts" });
  const card = rail.getByRole("button", { name: /^gordon_plays Chess\.com Rapid 1512 Blitz 1430/ });
  await card.click();
  const ratings = bobPage.getByRole("dialog", { name: "gordon_plays" });
  await expect(ratings.getByRole("row", { name: "Rapid 1512 1600 30 / 20 / 10" })).toBeVisible();
  await expect(ratings.getByText("Not affiliated with Chess.com.")).toBeVisible();
  await expect(ratings.getByRole("link", { name: "View on Chess.com" })).toHaveAttribute(
    "href",
    "https://www.chess.com/member/gordon_plays",
  );
  await bobPage.reload();
  await expect(ratings.getByRole("table")).toBeVisible();
  await bobPage.keyboard.press("Escape");
  await expect(ratings).toHaveCount(0);
  await expect(card).toBeFocused();
  await expect(bobPage).toHaveURL(`/@${username}`);

  // Hidden from Bob, who keeps the name, and not from their owner.
  await page.reload();
  await manage.click();
  await showRatings.click();
  await save.click();
  await expect(saved).toBeVisible();
  await bobPage.reload();
  await expect(rail.getByRole("listitem")).toHaveText("gordon_playsChess.com");
  await page.goto(`/@${username}`);
  await expect(page.getByRole("button", { name: /^gordon_plays Chess\.com Rapid/ })).toBeVisible();

  await page.goto("/settings/account");
  await manage.click();
  await page.getByRole("button", { name: "Unlink gordon_plays" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Unlink", exact: true }).click();
  await expect(page.getByText("Account unlinked.")).toBeVisible();

  // The rail is also missing while it loads, so wait for its answer.
  const gaming = bobPage.waitForResponse((response) => response.url().endsWith("/gaming"));
  await bobPage.reload();
  expect(await (await gaming).json()).toEqual({ status: "ok", accounts: [] });
  await expect(rail).toHaveCount(0);
});
