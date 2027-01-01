import { test as base, type BrowserContext, type Page } from "@playwright/test";
import webPackage from "../../apps/web/package.json" with { type: "json" };
import { E2E } from "../playwright.config";
import * as db from "./db";
import { closeTestPlatform } from "./platform.js";

type Fixtures = {
  /** A page authenticated as bob — for two-viewer scenarios (like/follow sync, DM-style checks). */
  bobPage: Page;
  /** A page with no cookies at all — the signed-out reading of every spec. */
  signedOutPage: Page;
  /** The seeding helpers from ./db, so specs don't import that module directly. */
  db: typeof db;
  /** Seeds refusal in unrelated browser specs so the consent banner stays scoped to its own project. */
  analyticsRefusal: void;
  /** Most specs share Alice, so without this a fast machine spends her minute's read budget. */
  freshBudgets: void;
  /** Release-note journeys opt in to a device that has seen no version yet. */
  showReleaseNotes: boolean;
  releaseNotesSeen: void;
};

const ANALYTICS_CONSENT_KEY = "my-tuums.analytics-consent";

async function seedSeenReleaseNotes(context: BrowserContext): Promise<void> {
  await context.addInitScript((version) => {
    localStorage.setItem("my-tuums.seen-changelog-version", JSON.stringify(version));
  }, webPackage.version);
}

async function seedAnalyticsRefusal(context: BrowserContext | Page): Promise<void> {
  await context.addInitScript((storageKey) => {
    localStorage.setItem(storageKey, JSON.stringify({ decision: "denied", decidedAt: Date.now() }));
  }, ANALYTICS_CONSENT_KEY);
}

/**
 * The suite's extended test handle: adds the `bobPage` and `signedOutPage`
 * pages plus the `db` seeding helpers to Playwright's default fixtures.
 */
export const test = base.extend<Fixtures, { platformLifetime: void }>({
  // Playwright parses this empty pattern to determine fixture dependencies.
  platformLifetime: [
    // eslint-disable-next-line no-empty-pattern -- required by Playwright's fixture parser
    async ({}, use) => {
      try {
        await use();
      } finally {
        await closeTestPlatform();
      }
    },
    { scope: "worker", auto: true },
  ],
  showReleaseNotes: [false, { option: true }],

  bobPage: async ({ browser, showReleaseNotes }, use, testInfo) => {
    const context = await browser.newContext({ storageState: E2E.storageStateFor("bob") });
    if (!showReleaseNotes) await seedSeenReleaseNotes(context);
    if (testInfo.project.name !== "analytics") await seedAnalyticsRefusal(context);
    const page = await context.newPage();
    await use(page);
    await context.close();
  },

  signedOutPage: async ({ browser, showReleaseNotes }, use, testInfo) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    if (!showReleaseNotes) await seedSeenReleaseNotes(context);
    if (testInfo.project.name !== "analytics") await seedAnalyticsRefusal(context);
    const page = await context.newPage();
    await use(page);
    await context.close();
  },

  // No fixture dependencies of its own. Playwright requires the literal `{}`
  // destructuring pattern here — it statically parses a fixture function's
  // source to work out what it depends on, so a renamed/non-destructured
  // parameter breaks that detection ("First argument must use the object
  // destructuring pattern").
  // eslint-disable-next-line no-empty-pattern -- required by Playwright, see above
  db: async ({}, use) => {
    await use(db);
  },

  analyticsRefusal: [
    async ({ page }, use, testInfo) => {
      if (testInfo.project.name !== "analytics") await seedAnalyticsRefusal(page);
      await use();
    },
    { auto: true },
  ],

  freshBudgets: [
    // eslint-disable-next-line no-empty-pattern -- required by Playwright's fixture parser
    async ({}, use) => {
      const response = await fetch(`${E2E.workerUrl}/__e2e/fresh-budgets`, { method: "POST" });
      if (response.status !== 204) throw new Error("Could not start fresh rate-limit budgets.");
      await use();
    },
    { auto: true },
  ],

  releaseNotesSeen: [
    async ({ context, showReleaseNotes }, use) => {
      if (!showReleaseNotes) await seedSeenReleaseNotes(context);
      await use();
    },
    { auto: true },
  ],
});

/**
 * A fresh page signed in as `name`, seeded exactly like the fixture-built
 * pages (release notes seen, analytics refused outside the analytics
 * project) — for multi-session scenarios where the SAME account needs a
 * second live session beyond the per-user fixture pages.
 */
export async function openSessionAs(
  browser: import("@playwright/test").Browser,
  name: "alice" | "bob",
  testInfo: { project: { name: string } },
  showReleaseNotes = false,
): Promise<Page> {
  const context = await browser.newContext({ storageState: E2E.storageStateFor(name) });
  if (!showReleaseNotes) await seedSeenReleaseNotes(context);
  if (testInfo.project.name !== "analytics") await seedAnalyticsRefusal(context);
  const page = await context.newPage();
  page.on("close", () => void context.close());
  return page;
}

export { expect } from "@playwright/test";
