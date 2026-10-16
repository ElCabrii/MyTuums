import { createHash, randomBytes } from "node:crypto";
import { test, expect, request as playwrightRequest } from "@playwright/test";
import { E2E } from "../../playwright.config";
import { signUpVerifiedSession } from "../../support/auth";

// This project's baseURL is the server (E2E.serverUrl) — see the `api`
// project in playwright.config.ts. The Worker itself serves E2E.webUrl.

const REDIRECT_URI = `${E2E.webUrl}/app/callback/android`;
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The headers a browser sends when a person presses the authorize page's button. */
const NAVIGATION = {
  Origin: E2E.webUrl,
  "Sec-Fetch-Site": "same-origin",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};

test("an app signs in through the web, uses its token on every bearer route, and is revoked", async ({
  request,
}) => {
  await signUpVerifiedSession(request, "appsignin");
  const { verifier, challenge } = pkce();
  const state = randomBytes(16).toString("hex");

  // 1. The person confirms on the authorize page: a form navigation with the web session.
  const confirmation = await request.post("/api/app-auth/authorize", {
    headers: NAVIGATION,
    form: {
      client_id: "mytuums-android",
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      decision: "allow",
    },
    maxRedirects: 0,
  });
  expect(confirmation.status()).toBe(303);
  const callback = new URL(confirmation.headers().location);
  expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT_URI);
  expect(callback.searchParams.get("state")).toBe(state);
  const code = callback.searchParams.get("code") ?? "";

  // 2. The app, with no cookies at all, exchanges the code.
  const baseURL = test.info().project.use.baseURL;
  const app = await playwrightRequest.newContext({ baseURL });
  try {
    const exchanged = await app.post("/api/v1/appAuth/exchange", {
      headers: { "X-MyTuums-Client": "android/1.0.0 (1)" },
      data: {
        code,
        codeVerifier: verifier,
        redirectUri: REDIRECT_URI,
        clientId: "mytuums-android",
        deviceLabel: "E2E Pixel",
      },
    });
    expect(exchanged.status()).toBe(200);
    // SAFETY: the grant's fields are asserted immediately below.
    const grant = (await exchanged.json()) as { token: string; tokenType: string };
    expect(grant.tokenType).toBe("Bearer");
    const bearer = {
      Authorization: `Bearer ${grant.token}`,
      "X-MyTuums-Client": "android/1.0.0 (1)",
    };

    // 3. The token works on /api/v1 ...
    const me = await app.post("/api/v1/me", { headers: bearer, data: {} });
    expect(me.status()).toBe(200);

    // ... including a multipart upload, whose fields are coerced to their types ...
    const created = await app.post("/api/v1/post/create", {
      headers: bearer,
      multipart: {
        content: "Only my followers can see this",
        isPrivate: "true",
        "attachments[0]": { name: "pixel.png", mimeType: "image/png", buffer: PNG_1X1 },
      },
    });
    expect(created.status()).toBe(200);
    // SAFETY: the created post's attachment URL is used immediately below.
    const post = (await created.json()) as { attachments: { url: string }[] };
    const mediaPath = post.attachments[0]?.url ?? "";

    // ... on /media, where the private attachment needs the viewer's session ...
    expect((await app.get(mediaPath, { headers: bearer })).status()).toBe(200);
    expect((await app.get(mediaPath)).status()).toBe(404);

    // ... and on the event stream.
    const controller = new AbortController();
    const stream = await fetch(new URL("/events/messages", baseURL), {
      headers: bearer,
      signal: controller.signal,
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    controller.abort();

    // 4. Signing out revokes the token on its next request.
    expect(
      (await app.post("/api/v1/session/signOut", { headers: bearer, data: {} })).status(),
    ).toBe(200);
    expect((await app.post("/api/v1/me", { headers: bearer, data: {} })).status()).toBe(401);
    expect((await app.get(mediaPath, { headers: bearer })).status()).toBe(404);
  } finally {
    await app.dispose();
  }
});

test("the confirmation endpoint refuses script and cross-site requests", async ({ request }) => {
  await signUpVerifiedSession(request, "appsignin-refused");
  const { challenge } = pkce();
  const form = {
    client_id: "mytuums-android",
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-0123456789",
    decision: "allow",
  };

  const fromScript = await request.post("/api/app-auth/authorize", {
    headers: { ...NAVIGATION, "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" },
    form,
    maxRedirects: 0,
  });
  expect(fromScript.status()).toBe(403);

  const crossSite = await request.post("/api/app-auth/authorize", {
    headers: { ...NAVIGATION, Origin: "https://attacker.example", "Sec-Fetch-Site": "cross-site" },
    form,
    maxRedirects: 0,
  });
  expect(crossSite.status()).toBe(403);
});
