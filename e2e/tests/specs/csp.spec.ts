import { test, expect } from "../../support/fixtures";
import type { Locator, Page } from "@playwright/test";
import { E2E } from "../../playwright.config";
import { ALICE } from "../../support/users";
import { NONBLOCKING_STYLESHEET_ONLOAD_HANDLER } from "@my-tuums/api/constants";

/**
 * Closes a real gap in this suite (issue #61's finding, not the issue itself):
 * every other CSP check — `apps/server/src/worker-response-headers.test.ts`,
 * `e2e/tests/api/headers.spec.ts` — asserts the header's *string*. Only a
 * browser enforces it, and only on a document; the other browser specs load
 * their documents from Vite preview, which does not send it.
 *
 * The built pages are opened on the real server, under the header it sends. The
 * synthetic document covers what this build does not load by itself: Google's
 * script and stylesheet (`script-src`/`style-src` `accounts.google.com` —
 * `style-src` used to omit the host GSI's injected stylesheet needs).
 *
 * Not covered: the scripts Cloudflare injects at the edge, which rely on the
 * nonce from `worker-request-handler.ts`, and Google's live code.
 */

/**
 * Opens a page of the built app on the real server and expects nothing in it to
 * break the policy it is served with.
 */
async function expectNoViolation(page: Page, path: string, loaded: Locator): Promise<void> {
  const violations: string[] = [];
  page.on("console", (message) => {
    const [, violation] = message.text().split("csp-violation: ");
    if (violation) violations.push(violation);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      console.debug(`csp-violation: ${event.effectiveDirective} ${event.blockedURI}`);
    });
  });

  await page.goto(`${E2E.serverUrl}${path}`);
  await expect(loaded).toBeVisible();

  // One forbidden picture, last: its event proves that the policy is enforced on
  // this page and that every earlier event has arrived.
  const forbidden = "https://forbidden.example/pixel.png";
  await page.evaluate((url) => {
    new Image().src = url;
  }, forbidden);
  await expect.poll(() => violations).toEqual([`img-src ${forbidden}`]);
}

test.describe("Content-Security-Policy enforcement", () => {
  test("a document served under the real header loads Google's script and stylesheet, and the hash-gated inline handler, with zero CSP violations", async ({
    page,
    request,
  }) => {
    const health = await request.get(`${E2E.serverUrl}/health`);
    const csp = health.headers()["content-security-policy"];
    expect(csp, "GET /health must carry the enforced CSP, like every response").toBeTruthy();

    const cspViolations: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
        cspViolations.push(msg.text());
      }
    });
    page.on("pageerror", (error) => {
      if (/content security policy/i.test(error.message)) cspViolations.push(error.message);
    });

    const docUrl = `${E2E.webUrl}/__csp-enforcement-check`;
    const localStylesheetUrl = `${E2E.webUrl}/__csp-enforcement-check.css`;
    const googleScriptUrl = "https://accounts.google.com/gsi/client";
    const googleStyleUrl = "https://accounts.google.com/gsi/style";

    await page.route("**/*", async (route) => {
      const url = route.request().url();
      if (url === docUrl) {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          headers: { "content-security-policy": csp },
          body: `<!doctype html>
<html>
  <head>
    <script src="${googleScriptUrl}"></script>
    <link rel="stylesheet" href="${googleStyleUrl}">
    <link
      rel="stylesheet"
      media="print"
      onload="${NONBLOCKING_STYLESHEET_ONLOAD_HANDLER}"
      href="${localStylesheetUrl}"
      id="swap-target"
    >
  </head>
  <body>ok</body>
</html>`,
        });
        return;
      }
      if (url === googleScriptUrl) {
        await route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
        return;
      }
      if (url === googleStyleUrl || url === localStylesheetUrl) {
        await route.fulfill({ status: 200, contentType: "text/css", body: "" });
        return;
      }
      // Hermetic: anything else (e.g. a favicon probe) 404s rather than
      // falling through to whatever the real dev server happens to do with
      // an unrecognised path.
      await route.fulfill({ status: 404, body: "" });
    });

    await page.goto(docUrl);

    // The onload handler is the thing under test — wait for its effect
    // (media flips to "all") rather than a fixed timeout, so this fails fast
    // if the hash-source is wrong instead of racing a sleep.
    await expect(page.locator("#swap-target")).toHaveJSProperty("media", "all");

    // The settings crop editor previews a selected file through a blob URL.
    // Keep this in a real document under the exact response policy: jsdom and
    // a CSP string assertion cannot observe the browser blocking this image.
    const blobImageLoaded = await page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const image = new Image();
          const imageBytes = Uint8Array.from(
            atob(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            ),
            (character) => character.charCodeAt(0),
          );
          const blobUrl = URL.createObjectURL(new Blob([imageBytes], { type: "image/png" }));
          const finish = (loaded: boolean) => {
            URL.revokeObjectURL(blobUrl);
            resolve(loaded);
          };
          image.onload = () => finish(true);
          image.onerror = () => finish(false);
          image.src = blobUrl;
          document.body.append(image);
        }),
    );
    expect(blobImageLoaded).toBe(true);

    expect(cspViolations).toEqual([]);
  });

  test("the built login page causes no CSP violation", async ({ signedOutPage }) => {
    await expectNoViolation(signedOutPage, "/login", signedOutPage.getByLabel("Username or Email"));
  });

  test("the built home feed causes no CSP violation", async ({ page, db }) => {
    await db.seedPosts(await db.getUserId(ALICE.username), 1);
    // A feed opens with a write, which the API takes only from the web app's
    // origin. The server has a port of its own here, so the request names it.
    await page.route("**/api/v1/feeds/**", async (route) => {
      const headers = { ...route.request().headers(), origin: E2E.webUrl };
      await route.fulfill({ response: await route.fetch({ headers }) });
    });
    await expectNoViolation(
      page,
      "/",
      page.getByRole("button", { name: /^Like this post/ }).first(),
    );
  });

  test("the built game directory causes no CSP violation", async ({ page }) => {
    await expectNoViolation(page, "/games", page.getByRole("link", { name: /League of Legends/ }));
  });
});
