import type { Page } from "@playwright/test";
import { expect, test } from "../../support/fixtures";
import { emailVerificationLinkFor } from "../../support/db";
import { E2E } from "../../playwright.config";
import { uniqueUser } from "../../support/users";

/**
 * Account deletion from Settings, through the real Worker and browser. The
 * rules (freshness, what is hidden, the purge, 2FA) are pinned at the API layer;
 * this proves the pieces that only meet in a browser: the dialog, the
 * session ending, and the cancelling sign-in telling the person so through the
 * cookie the server sets.
 */
test.use({ storageState: { cookies: [], origins: [] } });

async function signUpFresh(page: Page, prefix: string) {
  const account = uniqueUser(prefix);
  await page.goto("/register");
  await page.getByLabel("Username", { exact: true }).fill(account.username);
  await page.getByLabel("Display Name").fill(account.name);
  await page.getByLabel("Email Address").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByLabel("Confirm Password").fill(account.password);
  await page.getByLabel("Date of Birth").fill(account.dateOfBirth);
  await page.getByRole("checkbox", { name: /I have read and agree/ }).check();
  await page.getByRole("main").getByRole("button", { name: "Register" }).click();
  await expect(page).toHaveURL(/\/verify-email$/);
  await page.goto(emailVerificationLinkFor(account.email, `${E2E.webUrl}/verify-email`));
  await expect(page).toHaveURL(new RegExp(`/@${account.username}$`));
  return account;
}

test("deleting the account signs it out, and signing in again cancels the deletion and says so", async ({
  page,
}) => {
  const account = await signUpFresh(page, "leaving");

  await page.goto("/settings/account");
  await page.getByRole("button", { name: "Delete my account…" }).click();
  const confirm = page.getByRole("button", { name: "Delete my account", exact: true });
  await expect(confirm).toBeDisabled();
  await page.getByRole("textbox", { name: /^Type your handle/ }).fill(`@${account.username}`);
  await confirm.click();

  await expect(page.getByText("Your account is deactivated")).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  // The login ended: the app is signed out and the profile is out of reach.
  await expect(page).toHaveURL(/\/login/);
  expect((await page.request.get("/api/v1/me")).status()).toBe(401);

  await page.getByLabel("Username or Email").fill(account.email);
  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("main").getByRole("button", { name: "Log in" }).click();

  await expect(page).toHaveURL(new RegExp(`/@${account.username}$`));
  await expect(page.getByText("Your account deletion was cancelled")).toBeVisible();
  expect((await page.request.get("/api/v1/me")).status()).toBe(200);
});
