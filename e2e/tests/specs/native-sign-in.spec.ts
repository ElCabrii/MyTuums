import { createHash, randomBytes } from "node:crypto";
import { request as playwrightRequest } from "@playwright/test";
import { z } from "zod";
import { expect, test } from "../../support/fixtures";
import { E2E } from "../../playwright.config";
import { ALICE } from "../../support/users";

/**
 * A native app's sign-in, played end to end by a test that acts as the app:
 * the system browser is the signed-in Playwright page (alice), the app's
 * loopback listener is a route interception, and the app's own HTTP client is a
 * cookie-less request context. Rules already pinned at a lower layer (the
 * allow-list, PKCE, single use, each revocation trigger) are not repeated here;
 * this proves the pieces work together through the real Worker and the browser.
 */
const LOOPBACK = "http://127.0.0.1:47123/callback";

test("the app signs in through the browser, calls the API, and is stopped when the web ends the login", async ({
  page,
  request,
}) => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");

  // The app's loopback listener: capture the redirect instead of serving it.
  const callback = page.waitForRequest((candidate) => candidate.url().startsWith(LOOPBACK));
  await page.route(`${LOOPBACK}**`, (route) =>
    route.fulfill({ status: 200, body: "You can close this tab." }),
  );

  const authorize = new URLSearchParams({
    platform: "desktop",
    redirect_uri: LOOPBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    device_name: "E2E laptop",
  });
  await page.goto(`/native/authorize?${authorize}`);
  await expect(page.getByText("E2E laptop")).toBeVisible();
  await page.getByRole("button", { name: "Allow" }).click();

  const returned = new URL((await callback).url());
  expect(returned.searchParams.get("state")).toBe(state);
  const code = returned.searchParams.get("code");
  expect(code).toBeTruthy();

  // The app has no cookie jar: it exchanges the code and then sends the token.
  const app = await playwrightRequest.newContext({
    baseURL: E2E.webUrl,
    // The project signs Playwright in as alice; the app has no cookies.
    storageState: { cookies: [], origins: [] },
  });
  const exchanged = await app.post("/api/v1/native/sessions", {
    data: { code, code_verifier: verifier, redirect_uri: LOOPBACK },
  });
  expect(exchanged.status()).toBe(200);
  const { token } = z.object({ token: z.string() }).parse(await exchanged.json());
  const bearer = { authorization: `Bearer ${token}` };

  const me = await app.get("/api/v1/me", { headers: bearer });
  expect(me.status()).toBe(200);
  expect(await me.json()).toMatchObject({ username: ALICE.username });

  // A code works once.
  const reused = await app.post("/api/v1/native/sessions", {
    data: { code, code_verifier: verifier, redirect_uri: LOOPBACK },
  });
  expect(reused.status()).toBe(400);

  // The token is refused outside the routes a native app needs.
  const changePassword = await app.post("/api/auth/change-password", {
    headers: bearer,
    data: { currentPassword: "x", newPassword: "y".repeat(12) },
  });
  expect(changePassword.status()).toBe(403);
  const mintMore = await app.post("/api/v1/native/authorizations", {
    headers: bearer,
    data: {
      platform: "desktop",
      redirect_uri: LOOPBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    },
  });
  expect(mintMore.status()).toBe(403);

  // A request carrying both the browser cookie and the token is refused.
  const both = await request.get("/api/v1/me", { headers: bearer });
  expect(both.status()).toBe(400);

  // The web lists the login and ends it; the app is stopped at its next request.
  const listed = await request.get("/api/auth/list-sessions");
  const sessions = z
    .array(z.object({ token: z.string(), clientPlatform: z.string().nullish() }))
    .parse(await listed.json());
  const native = sessions.find((entry) => entry.clientPlatform === "desktop");
  expect(native).toBeTruthy();
  const revoked = await request.post("/api/auth/revoke-session", {
    headers: { origin: E2E.webUrl },
    data: { token: native?.token },
  });
  expect(revoked.status()).toBe(200);

  expect((await app.get("/api/v1/me", { headers: bearer })).status()).toBe(401);
  await app.dispose();
});

test("an invalid redirect never reaches a consent button", async ({ page }) => {
  const authorize = new URLSearchParams({
    platform: "desktop",
    redirect_uri: "http://127.0.0.1.evil.example:47123/callback",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    state: "s",
  });
  await page.goto(`/native/authorize?${authorize}`);
  await expect(page.getByRole("heading", { name: "This sign-in link isn't valid" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
});

test("no auth response hands page script a session token", async () => {
  const visitor = await playwrightRequest.newContext({
    baseURL: E2E.webUrl,
    storageState: { cookies: [], origins: [] },
  });
  const signedIn = await visitor.post("/api/auth/sign-in/email", {
    headers: { origin: E2E.webUrl },
    data: { email: ALICE.email, password: ALICE.password },
  });
  expect(signedIn.status()).toBe(200);
  expect(signedIn.headersArray().some((header) => header.name.toLowerCase() === "set-cookie")).toBe(
    true,
  );
  const session = await visitor.get("/api/auth/get-session");
  expect(session.status()).toBe(200);
  for (const response of [signedIn, session]) {
    expect(response.headers()["set-auth-token"]).toBeUndefined();
    expect(response.headers()["access-control-expose-headers"] ?? "").not.toMatch(
      /set-auth-token/i,
    );
  }
  await visitor.dispose();
});
