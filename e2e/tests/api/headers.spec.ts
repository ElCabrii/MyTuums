import { z } from "zod";
import { E2E_STREAM_ORIGIN } from "../../stream-fixture";
import { test, expect } from "@playwright/test";
import { request as httpRequest } from "node:http";
import { gunzipSync } from "node:zlib";
import { E2E } from "../../playwright.config";
import { SMALL_BODY_MAX_BYTES } from "@my-tuums/api/constants";
import { signUpVerifiedSession } from "../../support/auth";

// This project's baseURL is the server (E2E.serverUrl) — see the `api`
// project in playwright.config.ts.

function expectSecurityHeaders(headers: Record<string, string | string[] | undefined>): void {
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
  expectContentSecurityPolicy(headers);
}

/**
 * Asserts the enforced (not report-only — issue #61) CSP header is present
 * and carries the directives `apps/server/src/worker-response-headers.ts`
 * derives from what the app actually loads: same-origin by default, images
 * from this app and Stream only (video covers redirect there), and the `accounts.google.com` allowance Google One Tap
 * needs, and Cloudflare's Web Analytics beacon. The script-src hash is asserted by shape, not by literal value — it
 * moves whenever the shared onload-handler constant does.
 */
function expectContentSecurityPolicy(headers: Record<string, string | string[] | undefined>): void {
  const csp = z.string().parse(headers["content-security-policy"]);
  const directives = csp.split("; ");
  const mediaOrigins = [E2E_STREAM_ORIGIN];

  expect(directives).toContain("default-src 'self'");
  expect(directives).toContain("base-uri 'self'");
  expect(directives).toContain("object-src 'none'");
  expect(directives).toContain(["img-src 'self' blob:", ...mediaOrigins].join(" "));
  expect(directives).toContain("style-src 'self' 'unsafe-inline' https://accounts.google.com");
  // Issue #368: direct video transport adds only the configured Stream origin.
  expect(directives).toContain(
    [
      "connect-src 'self' https://accounts.google.com https://cloudflareinsights.com",
      ...mediaOrigins,
    ].join(" "),
  );
  expect(directives).toContain(["media-src 'self' blob:", ...mediaOrigins].join(" "));
  expect(directives).toContain("worker-src 'self' blob:");
  expect(directives).toContain("frame-src https://accounts.google.com");
  expect(directives).toContain("frame-ancestors 'none'");

  const scriptSrc = directives.find((d) => d.startsWith("script-src "));
  expect(scriptSrc).toContain("'self'");
  expect(scriptSrc).toContain("https://accounts.google.com");
  expect(scriptSrc?.split(" ")).toContain("https://static.cloudflareinsights.com");
  expect(scriptSrc).toContain("'unsafe-hashes'");
  expect(scriptSrc).toMatch(/'sha256-[\w+/]+=*'/);
  expect(scriptSrc).not.toContain("blob:");
  // The default E2E stack carries no GA measurement id, so its policy must
  // stay free of analytics-specific third-party origins.
  expect(scriptSrc).not.toContain("googletagmanager.com");
  expect(csp).not.toContain("google-analytics.com");

  expect(headers["content-security-policy-report-only"]).toBeUndefined();
}

/**
 * A raw `node:http` request — not Playwright's `request` fixture, whose
 * response bodies arrive transparently decompressed, which would make "did
 * the server compress?" unobservable. Raw bytes in, raw bytes out.
 */
function rawRequest(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  const url = new URL(path, E2E.serverUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: init.method ?? "GET",
        headers: init.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

test.describe("security headers", () => {
  test("GET /health carries all five, on the health-check path", async ({ request }) => {
    const response = await request.get("/health");

    expect(response.status()).toBe(200);
    expectSecurityHeaders(response.headers());
  });

  test("a 404 carries them too, on the plain-text path", async ({ request }) => {
    const response = await request.get("/assets/definitely-not-a-route.js");

    expect(response.status()).toBe(404);
    expectSecurityHeaders(response.headers());
  });

  test("a REST response carries them as well", async ({ request }) => {
    const response = await request.get("/api/v1/me", {});

    expect(response.status()).toBe(401);
    expectSecurityHeaders(response.headers());
  });
});

test.describe("request body cap", () => {
  test("a signed-in chunked REST body over the cap is refused with 413", async ({ request }) => {
    // After the pre-auth gate, only an authenticated caller can put a chunked
    // body in flight at all; the native Worker bounds actual bytes
    // at the same ceiling as its declared-length check. This test signs in precisely so it
    // can reach that plugin past the gate.
    //
    await signUpVerifiedSession(request, "bc");
    const { cookies } = await request.storageState();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    const wire = await rawRequest("/api/v1/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: cookieHeader,
      },
      body: "x".repeat(SMALL_BODY_MAX_BYTES + 1024),
    });

    expect(wire.status).toBe(413);
    expect(JSON.parse(wire.body.toString())).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  });
});

test.describe("JSON response compression", () => {
  // The feed response has to clear the server's 1 KB compression threshold,
  // which an empty or sparse feed never would (post.list on an empty DB is
  // ~30 bytes). Seed a throwaway user with three maximum-length posts — the
  // rate limiter is per-identity, so a fresh user's write budget is untouched
  // by the other specs hammering their own identities.
  test("a large REST feed response is gzip-compressed on the wire", async ({ request }) => {
    await signUpVerifiedSession(request, "hd");

    // 490-char bodies stay under POST_MAX_LENGTH (500) while keeping three
    // posts comfortably past the server's 1 KB compression threshold.
    const contents = [0, 1, 2].map((i) => `${"x".repeat(489)}${i}`);
    for (const content of contents) {
      const created = await request.post("/api/v1/posts", {
        multipart: { content },
      });
      expect(created.status(), await created.text()).toBe(200);
    }

    // `post.list` is `protectedProcedure` now (issue #36), and `rawRequest`
    // below is a raw `node:http` client — deliberately, so the gzip assertion
    // can see undecoded bytes — which shares no cookie jar with the `request`
    // fixture above. The session cookie has to be forwarded by hand.
    const { cookies } = await request.storageState();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    const wire = await rawRequest("/api/v1/feeds/global", {
      headers: {
        "accept-encoding": "gzip",
        cookie: cookieHeader,
      },
    });

    expect(wire.status).toBe(200);
    expect(wire.headers["content-encoding"]).toBe("gzip");
    // The CORS plugin already sets a Vary for the preflight headers; the
    // decorator appends rather than clobbers it.
    expect(wire.headers.vary).toContain("Accept-Encoding");
    const body = gunzipSync(wire.body).toString();
    expect(JSON.parse(body)).toBeDefined();
    for (const content of contents) {
      expect(body).toContain(content);
    }
  });
});
