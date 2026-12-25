import { openSessionAs, test, expect } from "../../support/fixtures";
import type { Page } from "@playwright/test";
import { ALICE, BOB, uniqueUser } from "../../support/users";
import { E2E_SERVER_ORIGIN, E2E_WEB_ORIGIN } from "../../constants";

/**
 * The private-messages journey (issue #408): bob's first message to alice —
 * someone he does not follow being followed by — lands as a request rather
 * than ticking her badge; accepting moves it to the inbox; and alice's reply
 * reaches bob's already-open thread live, over the event stream. The rules
 * themselves — request gating, silent declines, unread cursors, tombstones —
 * are pinned by `packages/api/src/messages.int.test.ts`; this spec proves
 * only the crossings a browser owns: the badge, the requests entry, and the
 * live delivery.
 */

/** The header mail action's current unread count, 0 when it carries no badge. */
async function unreadOnMail(page: Page): Promise<number> {
  const mail = page.getByRole("link", { name: /^Messages/ });
  const label = (await mail.getAttribute("aria-label")) ?? "";
  const match = label.match(/(\d+)/);
  return match ? Number(match[1]) : 0;
}

/**
 * Checks that no message is left to read. The badge also shows no number before
 * its count has loaded, so the server's own count has to reach zero first.
 */
async function expectNoUnreadMail(page: Page): Promise<void> {
  await expect
    .poll(async () => (await page.request.get("/api/v1/messages/unread-count")).text(), {
      timeout: 10_000,
    })
    .toContain('"unreadCount":0');
  await expect.poll(() => unreadOnMail(page), { timeout: 10_000 }).toBe(0);
}

test.describe("messages", () => {
  test("mobile scrolling keeps the composer against navigation and its single line centered", async ({
    page,
    bobPage,
    db,
  }) => {
    await page.setViewportSize({ width: 393, height: 760 });
    const sender = uniqueUser("layout");
    const recipient = uniqueUser("recipient");
    for (const [target, user] of [
      [page, sender],
      [bobPage, recipient],
    ] as const) {
      await db.createUser(user);
      await target.context().clearCookies();
      const login = await target.request.post(`${E2E_SERVER_ORIGIN}/api/auth/sign-in/email`, {
        headers: { Origin: E2E_WEB_ORIGIN },
        data: { email: user.email, password: user.password },
      });
      expect(login.ok()).toBe(true);
    }
    await page.goto(`/messages/new/${await db.getUserId(recipient.username)}`);
    const composer = page.getByRole("textbox", { name: "Write a message" });
    await expect(composer).toBeVisible();

    // Desktop Chromium has no collapsing address bar: model mobile's large
    // viewport being 80px taller than its visible (dynamic) viewport. Keep
    // this override limited to Tailwind's actual 100vh utility.
    await page.addStyleTag({ content: ".min-h-screen { min-height: calc(100dvh + 80px); }" });
    const message = Array.from({ length: 35 }, (_, i) => `Mobile scroll regression line ${i}`).join(
      "\n",
    );
    await composer.fill(message);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      page.locator("section").getByText(/Mobile scroll regression line 34/),
    ).toBeVisible();
    await expect(composer).toHaveValue("");

    const navigation = page
      .getByRole("navigation", { name: "Primary navigation", includeHidden: true })
      .last();
    const footer = page.locator("main footer");
    for (const height of [760, 480, 840]) {
      await page.setViewportSize({ width: 393, height });
      await page.mouse.move(190, 220);
      await page.mouse.wheel(0, 2000);
      await expect
        .poll(async () => {
          const bottom = await footer.boundingBox();
          const nav = await navigation.boundingBox();
          return bottom && nav ? Math.abs(nav.y - bottom.y - bottom.height) : Infinity;
        })
        .toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    }

    const lineOffset = await composer.evaluate((element) => {
      const style = getComputedStyle(element);
      const lineCenter = parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
      return Math.abs(element.clientHeight / 2 - lineCenter);
    });
    expect(lineOffset, "The empty message line should be vertically centered").toBeLessThanOrEqual(
      1,
    );

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(navigation).toBeHidden();
    await expect
      .poll(async () => {
        const bounds = await footer.boundingBox();
        return bounds ? Math.abs(800 - bounds.y - bounds.height) : Infinity;
      })
      .toBeLessThanOrEqual(1);
  });

  // Regression: older messages scrolled the whole page out of its frame, loading
  // them moved what was being read, and each send dropped the phone's keyboard.
  test("a long thread scrolls in its own pane, keeps its place and keeps the composer focused", async ({
    page,
    db,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const friend = await db.createUser(uniqueUser("scroll"));
    // Ten more than the newest page of twenty.
    const id = await db.seedConversation(friend.id, await db.getUserId(ALICE.username), 30);
    await page.goto(`/messages/${id}`);

    const thread = page.locator("section");
    const pageScroll = () =>
      page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
    await expect(thread.getByText("Message 30 of 30")).toBeInViewport();
    expect(await pageScroll()).toBeLessThanOrEqual(0);

    const loadOlder = thread.getByRole("button", { name: "Load older messages" });
    const wasOldest = thread.getByText("Message 11 of 30");
    await loadOlder.scrollIntoViewIfNeeded();
    const before = await wasOldest.boundingBox();
    if (!before) throw new Error("The oldest loaded message has no layout box");
    await loadOlder.click();
    await expect(thread.getByText("Message 1 of 30")).toBeAttached();
    const after = await wasOldest.boundingBox();
    expect(after?.y).toBeCloseTo(before.y, 0);

    const composer = page.getByRole("textbox", { name: "Write a message" });
    const sendButton = page.getByRole("button", { name: "Send", exact: true });
    for (const [body, send] of [
      ["Sent with Enter", () => composer.press("Enter")],
      ["Sent with the button", () => sendButton.click()],
    ] as const) {
      await composer.fill(body);
      await send();
      await expect(thread.getByText(body)).toBeInViewport();
      await expect(composer).toHaveValue("");
      await expect(composer).toBeFocused();
    }
    expect(await pageScroll()).toBeLessThanOrEqual(0);
  });

  // Only a browser drops focus from a button that is switched off, or knows which of
  // the desktop and touch controls it shows. Both once sent focus to the top of the page.
  test("deleting a message asks first and keeps the keyboard's place, refused or not", async ({
    page,
    db,
  }) => {
    const friend = await db.createUser(uniqueUser("regret"));
    const id = await db.seedConversation(friend.id, await db.getUserId(ALICE.username), 3);
    await page.goto(`/messages/${id}`);
    // Alice wrote the last one.
    const row = page.locator("[data-slot='message-row']").last();
    const opener = row.getByRole("button", { name: "Delete message" });
    const dialog = page.getByRole("dialog", { name: "Delete this message?" });
    const confirm = dialog.getByRole("button", { name: "Delete", exact: true });

    await page.route("**/api/v1/messages/*", (route) =>
      route.request().method() === "DELETE" ? route.abort() : route.fallback(),
    );
    await opener.press("Enter");
    await confirm.press("Enter");
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(confirm).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await expect(row).toContainText("Message 3 of 3");

    await page.unroute("**/api/v1/messages/*");
    await opener.press("Enter");
    await confirm.press("Enter");
    await expect(row).toHaveText("Message deleted");
    await expect(row).toBeFocused();
    await page.reload();
    await expect(row).toHaveText("Message deleted");
  });

  test("a first message lands as a request, accepting moves it to the inbox, and the reply arrives live", async ({
    page,
    bobPage,
    db,
  }) => {
    const aliceId = await db.getUserId(ALICE.username);
    const bobId = await db.getUserId(BOB.username);
    // Earlier attempts (and earlier runs) leave the pair's conversation
    // accepted and active: a repeat "first" message would land straight in
    // the inbox. Resetting the pair makes the request gate assertable.
    await db.deleteConversationBetween(aliceId, bobId);

    // Bob opens the message composer from alice's profile and sends the
    // first message — the conversation is created by the send itself.
    await bobPage.goto(`/@${ALICE.username}`);
    // `.first()` — the profile's own kebab renders before the activity feed,
    // whose post cards carry a "More" kebab of their own once earlier specs
    // have seeded posts on this profile.
    await bobPage.getByRole("button", { name: "More", exact: true }).first().click();
    await bobPage.getByRole("menuitem", { name: "Message" }).click();
    await expect(bobPage).toHaveURL(/\/messages\/new\//);
    const firstMessage = `journey hello ${Date.now()}`;
    await bobPage.getByRole("textbox", { name: "Write a message" }).fill(firstMessage);
    await bobPage.keyboard.press("Enter");
    // The pane replaces the draft route with the real thread.
    await expect(bobPage).toHaveURL(/\/messages\/[0-9a-f-]{36}$/);
    // Scoped to the thread pane: the conversation list's preview row carries
    // the same words, and an unscoped getByText would match both.
    await expect(bobPage.locator("section").getByText(firstMessage)).toBeVisible();
    // Regression: the move dropped the focus, and with it whatever was typed next.
    await expect(bobPage.getByRole("textbox", { name: "Write a message" })).toBeFocused();

    // Alice's side: a request, not an inbox row — her mail badge stays flat
    // while the requests entry carries its own count.
    await page.goto("/messages");
    // Both counts come in one answer: once the request shows, no number on the
    // badge means zero.
    await expect(page.getByRole("link", { name: /Message requests.*1/ })).toBeVisible();
    expect(await unreadOnMail(page)).toBe(0);

    await page.getByRole("link", { name: /Message requests/ }).click();
    await expect(page).toHaveURL(/\/messages\/requests$/);
    await expect(page.getByText(firstMessage)).toBeVisible();
    await page.getByRole("button", { name: "Accept" }).click();

    // The accepted conversation is in her inbox; opening it shows the
    // message, and her reply is the live-delivery half.
    await page.goto("/messages");
    const thread = page.getByRole("link", { name: new RegExp(BOB.name) }).first();
    await expect(thread).toBeVisible();
    await thread.click();
    await expect(page.locator("section").getByText(firstMessage)).toBeVisible();
    const reply = `journey reply ${Date.now()}`;
    await page.getByRole("textbox", { name: "Write a message" }).fill(reply);
    await page.keyboard.press("Enter");

    // Bob's thread has been open the whole time: the reply arrives over the
    // event stream without a reload. Reading it also retires his badge —
    // his side was active from the first send.
    await expect(bobPage.locator("section").getByText(reply)).toBeVisible({
      timeout: 10_000,
    });
    await expectNoUnreadMail(bobPage);

    // Recovery without the push: a reload of alice's thread keeps the
    // exchange, and her badge stays flat — she read it by opening it.
    await page.reload();
    await expect(page.locator("section").getByText(reply)).toBeVisible();
    await expectNoUnreadMail(page);
  });
});

test.describe("messages: multi-session", () => {
  test("a message sent on one session of the account appears live on another open session", async ({
    page,
    bobPage,
    browser,
    db,
  }, testInfo) => {
    const aliceId = await db.getUserId(ALICE.username);
    const bobId = await db.getUserId(BOB.username);
    await db.deleteConversationBetween(aliceId, bobId);
    // The sender's other device shares the same hub: one account, two live
    // sessions, the same conversation open in the second one.
    const secondSession = await openSessionAs(browser, "alice", testInfo);

    try {
      // An inbox thread for alice: she follows bob, he writes. The follow is
      // seeded directly — a UI click races bob's send for the edge commit,
      // and losing it lands the thread in requests instead of the inbox.
      await db.seedFollow(aliceId, bobId);

      const opener = `from bob ${Date.now()}`;
      await bobPage.goto(`/@${ALICE.username}`);
      await bobPage.getByRole("button", { name: "More", exact: true }).first().click();
      await bobPage.getByRole("menuitem", { name: "Message" }).click();
      await bobPage.getByRole("textbox", { name: "Write a message" }).fill(opener);
      await bobPage.keyboard.press("Enter");

      // Both alice sessions open the thread from the inbox.
      const openThread = async (target: Page) => {
        await target.goto("/messages");
        const row = target.getByRole("link", { name: new RegExp(BOB.name) }).first();
        await expect(row).toBeVisible();
        await row.click();
        await expect(target.locator("section").getByText(opener)).toBeVisible();
      };
      await openThread(secondSession);
      await openThread(page);

      // Alice sends from the FIRST session; the second one receives it over
      // the event stream — no reload.
      const fromOtherSession = `from the other session ${Date.now()}`;
      await page.getByRole("textbox", { name: "Write a message" }).fill(fromOtherSession);
      await page.keyboard.press("Enter");

      await expect(secondSession.locator("section").getByText(fromOtherSession)).toBeVisible({
        timeout: 10_000,
      });
    } finally {
      await secondSession.close();
    }
  });
});
