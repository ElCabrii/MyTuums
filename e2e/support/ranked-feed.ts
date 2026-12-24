import type { Page } from "@playwright/test";
import { expect } from "./fixtures";

/**
 * Waits for a post's unique text to land in a ranked home feed (issue #305),
 * paging forward as needed.
 *
 * Ranked order is score-based over a database shared by every spec in the run
 * (workers are pinned to 1 and the tables are truncated once — see
 * playwright.config.ts), so a new post has no first-page guarantee: its
 * freshness ties with every other recent post inside the same hourly bucket,
 * and ties break on the random post id. A `Refresh` — or a first visit, which
 * mints the snapshot — puts the post in the order; this pages that order
 * until the text lands.
 *
 * It scrolls rather than clicks "Load more": the feed loads its next page when
 * its end comes near, and that button goes away with the last page, so a click
 * waiting on it would outlast the test.
 */
export async function expectRankedPostText(page: Page, text: string): Promise<void> {
  const postText = page.getByText(text, { exact: true });
  await expect
    .poll(
      async () => {
        const found = await postText.count();
        if (found === 0) await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        return found;
      },
      { message: `the feed should list "${text}"`, intervals: [100], timeout: 20_000 },
    )
    .toBe(1);
}
