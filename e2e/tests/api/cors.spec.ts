import { test, expect } from "@playwright/test";
import { E2E } from "../../playwright.config";

// This project's baseURL is the server (E2E.serverUrl) — see the `api`
// project in playwright.config.ts.

test.describe("CORS", () => {
  test("the REST API does not grant cross-origin access to the configured web origin", async ({
    request,
  }) => {
    const response = await request.fetch("/api/v1/games", {
      method: "OPTIONS",
      headers: {
        Origin: E2E.webUrl,
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "content-type",
      },
    });

    const headers = response.headers();
    expect(headers["access-control-allow-origin"]).toBeUndefined();
    expect(headers["access-control-allow-credentials"]).toBeUndefined();
  });

  test("the same preflight from a foreign origin does not get an allow-origin for it", async ({
    request,
  }) => {
    const response = await request.fetch("/api/v1/games", {
      method: "OPTIONS",
      headers: {
        Origin: "http://evil.example.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "content-type",
      },
    });

    // No `access-control-allow-origin` at all for an untrusted origin — not
    // "a different value".
    expect(response.headers()["access-control-allow-origin"]).toBeUndefined();
  });

  test("/health carries no CORS headers", async ({ request }) => {
    const response = await request.get("/health", { headers: { Origin: E2E.webUrl } });

    expect(response.headers()["access-control-allow-origin"]).toBeUndefined();
    expect(response.headers()["access-control-allow-credentials"]).toBeUndefined();
  });

  test("/api/auth/* carries no CORS headers either", async ({ request }) => {
    const response = await request.get("/api/auth/get-session", {
      headers: { Origin: E2E.webUrl },
    });

    expect(response.headers()["access-control-allow-origin"]).toBeUndefined();
    expect(response.headers()["access-control-allow-credentials"]).toBeUndefined();
  });
});
