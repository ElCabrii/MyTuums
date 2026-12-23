import { beforeEach, describe, expect, it, vi } from "vitest";
import { RestApiError, RestUnreachableError, restFetch } from "@/api/rest-client";
import { retryUnlessClientError } from "@/lib/api-types";
import { setMonitoringAdapterForTesting } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";

/** The bodies these tests answer with: one success payload and the two error shapes. */
type JsonBody =
  | string
  | { slug: string }
  | { error: { code: string; message: string; details?: { platform: string; minimum: string } } };

function respondWith(status: number, body: JsonBody): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const failure = () =>
  restFetch("/api/v1/games/hades", { method: "GET" }).catch((error: Error) => error);

describe("restFetch", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends cookies and resolves against the current origin", async () => {
    const fetchMock = respondWith(200, { slug: "hades" });

    await restFetch("/api/v1/games/hades", { method: "GET" });

    // SAFETY: the fake is called exactly once, with restFetch's own two arguments.
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${window.location.origin}/api/v1/games/hades`);
    expect(init.credentials).toBe("include");
  });

  it("sends a FormData body untouched, so the browser keeps its multipart boundary", async () => {
    const fetchMock = respondWith(200, { slug: "hades" });
    const body = new FormData();
    body.append("original", new File(["raw"], "original.png", { type: "image/png" }));
    body.append("display", new File(["small"], "display.webp", { type: "image/webp" }));

    await restFetch("/api/v1/me/images/avatar", { method: "PUT", body });

    // SAFETY: the fake is called exactly once, with restFetch's own two arguments.
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.credentials).toBe("include");
    expect(init.body).toBe(body);
    // Never JSON: a forced `content-type: application/json` would strip the
    // boundary the browser generates and the server could not parse the parts.
    expect(init.headers).not.toHaveProperty("content-type");
    expect(init.headers).not.toHaveProperty("Content-Type");
  });

  it("parses the contract's error body, and a 4xx is a client error", async () => {
    respondWith(404, { error: { code: "NOT_FOUND", message: "No such game" } });

    const error = await failure();

    expect(error).toBeInstanceOf(RestApiError);
    expect(error).toMatchObject({ status: 404, code: "NOT_FOUND", message: "No such game" });
    // A 404 is deterministic: the same slug will not start existing.
    if (error instanceof RestApiError) expect(retryUnlessClientError(0, error)).toBe(false);
  });

  it("preserves the separate 426 update error and its details", async () => {
    respondWith(426, {
      error: {
        code: "CLIENT_TOO_OLD",
        message: "Please update your app.",
        details: { platform: "ios", minimum: "1.4.2" },
      },
    });
    expect(await failure()).toMatchObject({
      status: 426,
      code: "CLIENT_TOO_OLD",
      details: { platform: "ios", minimum: "1.4.2" },
    });
  });

  it("keeps bounded retries for a 5xx", async () => {
    const body = { error: { code: "INTERNAL_SERVER_ERROR", message: "Boom" } };
    respondWith(500, body);

    const error = await failure();

    expect(error).toMatchObject({ status: 500, code: "INTERNAL_SERVER_ERROR" });
    if (!(error instanceof RestApiError)) return;
    expect(retryUnlessClientError(0, error)).toBe(true);
    expect(retryUnlessClientError(2, error)).toBe(false);
  });

  it("treats a body without the contract's shape as a server failure", async () => {
    respondWith(502, "bad gateway");

    const error = await failure();

    expect(error).toMatchObject({ status: 502, code: "INTERNAL_SERVER_ERROR" });
    if (error instanceof RestApiError) expect(retryUnlessClientError(0, error)).toBe(true);
  });

  it("never surfaces an empty message for a proxy error over HTTP/2, where statusText is empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("", { status: 502, statusText: "" }))),
    );

    const error = await failure();

    expect(error).toMatchObject({
      status: 502,
      code: "INTERNAL_SERVER_ERROR",
      message: m.common_something_went_wrong(),
    });
  });

  it("names a failure by the server's request ID and a route without the caller's values", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response("", { status: 500, headers: { "x-request-id": "req-1" } })),
      ),
    );

    expect(await failure()).toMatchObject({ requestId: "req-1", route: "/api/v1/games/*" });
  });

  it("reports a 2xx it cannot read, but not a body cut off on the way", async () => {
    const report = vi.fn();
    setMonitoringAdapterForTesting(report);
    const cutOff = new Response("{}");
    vi.spyOn(cutOff, "json").mockRejectedValue(new TypeError("network error"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(cutOff));
    await failure();
    expect(report).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response("<!doctype html>", { headers: { "x-request-id": "req-2" } }),
        ),
    );
    await failure();
    expect(report.mock.calls).toEqual([
      [
        {
          level: "error",
          area: "api",
          action: "invalid_json",
          status: 200,
          route: "/api/v1/games/*",
          requestId: "req-2",
        },
      ],
    ]);
    setMonitoringAdapterForTesting(null);
  });

  it("tells an unreachable server from a cancelled request", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")));
    expect(await failure()).toBeInstanceOf(RestUnreachableError);

    const cancelled = new DOMException("Aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(cancelled));
    expect(await failure()).toBe(cancelled);
  });

  it("keeps the proxy's own statusText when it has one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("", { status: 502, statusText: "Bad Gateway" }))),
    );

    expect(await failure()).toMatchObject({ status: 502, message: "Bad Gateway" });
  });
});
