import { expect, test } from "../../support/fixtures";
import { emailVerificationLinkFor } from "../../support/db";
import { E2E } from "../../playwright.config";
import { uniqueUser } from "../../support/users";

/**
 * Changing the email address, through the real Worker and browser. The rules
 * (who gets which mail, dead links, freshness) are pinned at the API layer;
 * this proves what only meets in a browser: the emailed link keeping its token
 * through a sign-in, the click on each page, and Settings reading the new
 * address from the refreshed session.
 */
test.use({ storageState: { cookies: [], origins: [] } });

test("a confirmed account approves from its current address, then confirms the new one", async ({
  page,
  db,
}) => {
  const account = uniqueUser("newmail");
  const newEmail = `new-${account.email}`;
  const { id } = await db.createUser(account, { verifyEmail: false });
  await page.goto(emailVerificationLinkFor(account.email, `${E2E.webUrl}/verify-email`));
  await expect(page).toHaveURL(new RegExp(`/@${account.username}$`));

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await page.getByLabel("New email address").fill(newEmail);
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(page.getByText("Check your current inbox first")).toBeVisible();

  // Opened where nobody is signed in: the link survives the sign-in.
  await page.context().clearCookies();
  await page.goto(await db.emailChangeLinkFor(id));
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Username or Email").fill(account.email);
  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("main").getByRole("button", { name: "Log in" }).click();

  await expect(
    page.getByRole("heading", {
      name: `Approve changing the email address of @${account.username} to ${newEmail}?`,
    }),
  ).toBeVisible();
  await expect(page).toHaveURL(`${E2E.webUrl}/settings/email`);
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("heading", { name: "Approved" })).toBeVisible();

  await page.goto(await db.emailChangeLinkFor(id));
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page).toHaveURL(`${E2E.webUrl}/settings/account`);
  await expect(page.getByText(`Your email address is now ${newEmail}.`)).toBeVisible();
  await expect(page.getByText(newEmail, { exact: true })).toBeVisible();
});
