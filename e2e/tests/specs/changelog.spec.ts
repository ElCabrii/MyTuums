import type { Page } from "@playwright/test";
import webPackage from "../../../apps/web/package.json" with { type: "json" };
import { test, expect } from "../../support/fixtures";

test.use({ showReleaseNotes: true });

const STORAGE_KEY = "my-tuums.seen-changelog-version";
const seenVersion = (page: Page) => page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);

test("a signed-out visitor gets no popup, and the footer version opens the notes", async ({
  signedOutPage: page,
}) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Welcome Back" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const name = `What's new in v${webPackage.version}`;
  await page.getByRole("contentinfo").getByRole("button", { name }).click();
  const dialog = page.getByRole("dialog", { name });
  await expect(dialog.getByRole("region", { name: "Release notes" })).toContainText(
    `MyTuums ${webPackage.version}`,
  );
  await dialog.getByRole("button", { name: "Got it" }).click();

  await expect(dialog).toHaveCount(0);
  expect(await seenVersion(page)).toBeNull();
});

test("a returning person sees the announced release once", async ({ page }) => {
  // Only while nothing is stored, or the reload below would undo the dismissal.
  await page.addInitScript((key) => {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, '"0.0.1"');
  }, STORAGE_KEY);
  await page.goto("/");

  const dialog = page.getByRole("dialog", { name: /^What's new in v/ });
  await expect(dialog.getByRole("region", { name: "Release notes" })).not.toBeEmpty();
  await dialog.getByRole("button", { name: "Got it" }).click();
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("banner").getByRole("link", { name: /^Messages/ })).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("a signed-in person's new device stays quiet and records the version", async ({ page }) => {
  await page.goto("/");

  await expect.poll(() => seenVersion(page)).toBe(JSON.stringify(webPackage.version));
  await expect(page.getByRole("banner").getByRole("link", { name: /^Messages/ })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
