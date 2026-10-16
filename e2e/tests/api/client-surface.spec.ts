import { test, expect } from "@playwright/test";
import { E2E } from "../../playwright.config";
import { signUpVerifiedSession } from "../../support/auth";

// This project's baseURL is the server (E2E.serverUrl) — see the `api`
// project in playwright.config.ts.

/** The CSRF header the real web client sends on `/rpc` (see rpc-contract.spec.ts). */
const RPC_HEADERS = { "x-csrf-token": "orpc" };

test.describe("the app-client surface (/api/v1)", () => {
  test("a public procedure returns the same data over /api/v1 and /rpc", async ({ request }) => {
    const rpc = await request.post("/rpc/game/list", {
      headers: RPC_HEADERS,
      data: { json: { sort: "name", limit: 5 } },
    });
    const v1 = await request.post("/api/v1/game/list", { data: { sort: "name", limit: 5 } });

    expect(rpc.status()).toBe(200);
    expect(v1.status()).toBe(200);
    // SAFETY: both bodies are asserted to be equal immediately below; the RPC
    // encoding wraps its payload in `json`, the OpenAPI encoding does not.
    const rpcBody = (await rpc.json()) as { json: unknown };
    expect(await v1.json()).toEqual(rpcBody.json);
  });

  test("a request carrying only a session cookie is anonymous", async ({ request }) => {
    await signUpVerifiedSession(request, "v1cookie");

    // The cookie is a valid web session on /rpc...
    const rpc = await request.post("/rpc/me", { headers: RPC_HEADERS, data: { json: {} } });
    expect(rpc.status()).toBe(200);

    // ...and nothing on the client surface, which ignores ambient credentials.
    const v1 = await request.post("/api/v1/me", { data: {} });
    expect(v1.status()).toBe(401);
    expect(await v1.json()).toMatchObject({ code: "UNAUTHORIZED", status: 401 });
  });

  test("sends no CORS headers, so no web page can call it with credentials", async ({
    request,
  }) => {
    const preflight = await request.fetch("/api/v1/post/list", {
      method: "OPTIONS",
      headers: {
        Origin: E2E.webUrl,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, authorization",
      },
    });
    expect(preflight.headers()["access-control-allow-origin"]).toBeUndefined();

    const config = await request.get("/api/v1/client/config", { headers: { Origin: E2E.webUrl } });
    expect(config.status()).toBe(200);
    expect(config.headers()["access-control-allow-origin"]).toBeUndefined();
  });

  test("answers an unknown route with the OpenAPI error envelope", async ({ request }) => {
    const response = await request.post("/api/v1/no/such/procedure", { data: {} });
    expect(response.status()).toBe(404);
    expect(await response.json()).toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});
