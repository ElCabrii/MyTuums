import { expect, test } from "../../support/fixtures";

test.use({ storageState: { cookies: [], origins: [] } });

/**
 * The one property jsdom cannot prove: a real browser emits no analytics event
 * before opt-in, remembers refusal, and blocks the consent-gated Zaraz action
 * again after withdrawal. This runs in the dedicated analytics project.
 */
test("refusal blocks every analytics request before consent and after withdrawal", async ({
  page,
}) => {
  const pageViews: string[] = [];
  await page.addInitScript(() => {
    Reflect.set(window, "zaraz", {
      consent: { APIReady: true, set() {} },
      track(eventName: string) {
        if (eventName === "MyTuumsPageview")
          void fetch("/__e2e-zaraz-pageview", { method: "POST" });
      },
    });
  });
  await page.route("**/__e2e-zaraz-pageview", async (route) => {
    pageViews.push(route.request().url());
    await route.fulfill({ status: 204 });
  });

  await page.goto("/login");

  const banner = page.getByRole("region", { name: "Analytics preferences" });
  // The footer button renders together with the banner's decision, and answers a
  // click only after the page has sent whatever it was going to send.
  const manage = page.getByRole("button", { name: "Manage analytics" });
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "Refuse analytics" }).click();
  await expect(banner).toBeHidden();
  expect(pageViews).toEqual([]);

  await page.reload();
  await expect(manage).toBeVisible();
  await expect(banner).toBeHidden();
  await manage.click();
  await expect(banner).toBeVisible();
  expect(pageViews).toEqual([]);

  await banner.getByRole("button", { name: "Accept analytics" }).click();
  await expect.poll(() => pageViews.length).toBe(1);

  await manage.click();
  await banner.getByRole("button", { name: "Refuse analytics" }).click();
  const pageViewsBeforeReload = pageViews.length;

  await page.reload();
  await expect(manage).toBeVisible();
  await expect(banner).toBeHidden();
  await manage.click();
  await expect(banner).toBeVisible();
  expect(pageViews).toHaveLength(pageViewsBeforeReload);
});

test("the open banner does not cover a focused control, even at the end of the page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/login");
  const banner = page.getByRole("region", { name: "Analytics preferences" });
  await expect(banner).toBeVisible();
  const footerControl = page.getByRole("button", { name: "Manage analytics" });
  await footerControl.focus();
  await expect
    .poll(async () => {
      const [control, cover] = await Promise.all([
        footerControl.boundingBox(),
        banner.boundingBox(),
      ]);
      return !!control && !!cover && control.y >= 0 && control.y + control.height <= cover.y;
    })
    .toBe(true);
});
