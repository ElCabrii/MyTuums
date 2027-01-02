import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { signUpVerifiedSession } from "../../support/auth";
import { test, expect } from "../../support/fixtures";
import { linkSteamAccount } from "../../support/steam";
import { ALICE, BOB, uniqueUser } from "../../support/users";

/**
 * `minor`/`moderate` findings on this app skew toward noise (contrast on
 * decorative elements, landmark nitpicks) rather than something a real user
 * would trip over — filtering to `serious`/`critical` is what keeps this
 * spec a signal worth failing a build over.
 */
const SIGNIFICANT_IMPACTS = new Set(["serious", "critical"]);

// Derived from AxeBuilder's own return type rather than imported from
// `axe-core` directly — this package only declares `@axe-core/playwright`
// as a dependency (see package.json), and `axe-core` itself isn't hoisted
// anywhere this workspace's strict pnpm linking would let TypeScript see it.
type Violations = Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"];

/** One bullet per violation — id, impact, help text, node count — for the failure message. */
function summarize(violations: Violations): string {
  return violations
    .map(
      (violation) =>
        `- [${violation.impact ?? "unknown"}] ${violation.id}: ${violation.help} ` +
        `(${String(violation.nodes.length)} node(s)) — ${violation.helpUrl}`,
    )
    .join("\n");
}

/** Runs axe over the page and asserts no serious or critical violations remain. */
async function expectNoSeriousViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const significant = results.violations.filter((violation) =>
    SIGNIFICANT_IMPACTS.has(violation.impact ?? ""),
  );

  expect(
    significant,
    `Serious/critical accessibility violations:\n${summarize(significant)}`,
  ).toEqual([]);
}

/**
 * A post of Alice's to wait for. A scan that starts on a loading screen passes
 * with nothing to look at, so each one below first waits for its page's content.
 */
async function seedPost(db: typeof import("../../support/db")) {
  const [post] = await db.seedPosts(await db.getUserId(ALICE.username), 1, {
    content: () => `Accessibility scan target ${Date.now().toString()}`,
  });
  if (!post) throw new Error("seedPosts returned no row");
  return post;
}

test.describe("accessibility", () => {
  test("/ (the home feed) has no serious or critical violations", async ({ page, db }) => {
    const { content } = await seedPost(db);
    await page.goto("/");
    await expect(page.getByText(content)).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  test("/login has no serious or critical violations", async ({ signedOutPage }) => {
    await signedOutPage.goto("/login");
    await expect(signedOutPage.getByRole("heading", { name: "Welcome Back" })).toBeVisible();
    await expectNoSeriousViolations(signedOutPage);
  });

  test("the 404 page has no serious or critical violations", async ({ page }) => {
    await page.goto("/this-page-does-not-exist");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  test("a profile page has no serious or critical violations", async ({ page, db }) => {
    const { content } = await seedPost(db);
    await page.goto(`/@${ALICE.username}`);
    await expect(page.getByText(content)).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  // The desk is the app's densest screen — tabs, a table, badges and a
  // modal full of form controls — and alice is the moderator fixture, so it
  // is reachable here without seeding a second role.
  test("the moderation desk has no serious or critical violations", async ({ page, db }) => {
    const bobId = await db.getUserId(BOB.username);
    const [reported] = await db.seedPosts(bobId, 1, {
      content: () => `Accessibility scan target ${Date.now().toString()}`,
    });
    if (!reported) throw new Error("seedPosts returned no row");
    const report = {
      reporterId: await db.getUserId(ALICE.username),
      targetType: "post" as const,
      targetId: reported.id,
    };
    await db.seedReport({ ...report, reason: "spam" });

    try {
      await page.goto("/moderation");
      const openCase = page.getByRole("button", { name: /1 report/ }).first();
      await expect(openCase).toBeVisible();
      await expectNoSeriousViolations(page);

      // Again with the case dialog open: its form controls are the half of the
      // desk a scan of the list alone never reaches.
      await openCase.click();
      await expect(page.getByRole("dialog").getByText(reported.content)).toBeVisible();
      await expectNoSeriousViolations(page);
    } finally {
      // Even on a failed scan: an open report left behind is a case in every
      // later spec's queue (see `deleteReport`).
      await db.deleteReport(report);
    }
  });

  test("a thread page has no serious or critical violations", async ({ page, db }) => {
    const { id, content } = await seedPost(db);
    await page.goto(`/post/${id}`);
    await expect(page.getByText(content)).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  test("the first Tab stop skips the header and leaves the address alone", async ({ page }) => {
    await page.goto("/discover");
    await expect(page.getByRole("banner").getByRole("link", { name: /^Messages/ })).toBeVisible();
    await page.keyboard.press("Tab");
    const skipLink = page.getByRole("link", { name: "Skip to content" });
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("main")).toBeFocused();
    await expect(page).toHaveURL("/discover");
  });
});

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`accessibility on a phone in the ${colorScheme} theme`, () => {
    test.use({ viewport: { width: 390, height: 844 }, colorScheme });

    test("home and notifications", async ({ page, bobPage, db }) => {
      const { id, content } = await seedPost(db);
      await bobPage.goto(`/post/${id}`);
      const liked = bobPage.waitForResponse((response) => response.url().endsWith("/likes"));
      await bobPage.getByRole("button", { name: "Like this post" }).click();
      await liked;

      await page.goto("/");
      await expect(page.locator("html")).toHaveClass(new RegExp(colorScheme));
      await expect(page.getByText(content)).toBeVisible();
      await expectNoSeriousViolations(page);

      await page.goto("/notifications");
      await expect(page.getByRole("link").filter({ hasText: content })).toBeVisible();
      await expectNoSeriousViolations(page);
    });

    test("the inbox and a conversation", async ({ page, db }) => {
      const friend = await db.createUser(uniqueUser("scan"));
      const id = await db.seedConversation(friend.id, await db.getUserId(ALICE.username), 3);
      await page.goto("/messages");
      const row = page.locator(`a[href="/messages/${id}"]`);
      await expect(row).toBeVisible();
      await expectNoSeriousViolations(page);

      await row.click();
      await expect(page.locator("section").getByText("Message 3 of 3")).toBeVisible();
      await expectNoSeriousViolations(page);
    });

    test("the Dota 2 settings, profile card and matches", async ({ page }) => {
      // A new account in place of Alice, whom other specs share.
      await page.context().clearCookies();
      const { username } = await signUpVerifiedSession(page.request, "dota");
      const link = await linkSteamAccount(page.request);
      await page.goto("/settings/account");
      await page.getByRole("button", { name: "Manage Gordon" }).click();
      await page.getByRole("switch", { name: "Dota 2 matches" }).click();
      await expect(
        page.getByText(/^By saving, you agree that MyTuums reads and stores your Dota 2/),
      ).toBeVisible();
      await expectNoSeriousViolations(page);

      const saved = await page.request.patch(link, {
        data: { syncDota2: true, showMatches: true },
      });
      await expect(saved).toBeOK();
      await page.goto(`/@${username}`);
      await page.getByRole("button", { name: "View matches" }).click();
      const dialog = page.getByRole("dialog", { name: "Gordon" });
      await expect(dialog.getByText("Anti-Mage", { exact: true })).toBeVisible();
      await dialog.evaluate((element) =>
        Promise.all(element.getAnimations().map(({ finished }) => finished)),
      );
      await expectNoSeriousViolations(page);
    });

    test("every settings tab", async ({ page }) => {
      await page.goto("/settings/account");
      for (const provider of ["Riot Games", "FACEIT"]) {
        await page.getByRole("button", { name: `Link ${provider}`, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: `Link a ${provider} account` });
        await expect(dialog).toBeVisible();
        // Half faded in, its text has too little contrast.
        await dialog.evaluate((element) =>
          Promise.all(element.getAnimations().map(({ finished }) => finished)),
        );
        await expectNoSeriousViolations(page);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
      for (const [tab, loaded] of [
        ["Account", "Linked accounts"],
        ["Security", "This device"],
        ["Privacy", "You haven't blocked anyone."],
        ["Preferences", "Make MyTuums feel right for you"],
      ] as const) {
        await page.getByRole("tab", { name: tab, exact: true }).click();
        await expect(page.getByText(loaded, { exact: true })).toBeVisible();
        await expectNoSeriousViolations(page);
      }
    });
  });
}
