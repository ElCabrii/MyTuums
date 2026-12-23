import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CancelledError } from "@tanstack/react-query";
import type { ClientErrorPayload } from "@my-tuums/observability";
import { RestApiError, RestUnreachableError } from "@/api/rest-errors";
import {
  installGlobalErrorListeners,
  reportClientError,
  resetMonitoringStateForTesting,
  setMonitoringAdapterForTesting,
} from "@/lib/monitoring";
import { queryClient } from "@/lib/query-client";

const REQUEST_ID = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";
const SECRET = "alex@example.com typed this";
const reports: ClientErrorPayload[] = [];

beforeEach(() => {
  reports.length = 0;
  resetMonitoringStateForTesting();
  setMonitoringAdapterForTesting((payload) => reports.push(payload));
});

afterEach(() => {
  setMonitoringAdapterForTesting(null);
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

/** Fails one request through the app's own client, then returns what was reported. */
async function reportedFor(error: Error) {
  await queryClient
    .fetchQuery({ queryKey: ["user", SECRET], queryFn: () => Promise.reject(error), retry: false })
    .catch(() => undefined);
  return reports;
}

const serverError = (status: number, code: "NOT_FOUND" | "INTERNAL_SERVER_ERROR") =>
  new RestApiError(
    status,
    { code, message: SECRET },
    { route: "/api/v1/users/*", requestId: REQUEST_ID },
  );

describe("failed requests", () => {
  it.each([
    ["a cancelled request", new DOMException("Aborted", "AbortError")],
    ["a cancelled query", new CancelledError()],
    ["an unreachable server", new RestUnreachableError("Failed to fetch")],
    ["an unreachable server seen by another client", new TypeError("Failed to fetch")],
    ["a 4xx", serverError(404, "NOT_FOUND")],
    [
      "an outdated client",
      new RestApiError(426, {
        code: "CLIENT_TOO_OLD",
        message: "Please update.",
        details: { platform: "ios", minimum: "1.4.2" },
      }),
    ],
    [
      "planned maintenance",
      new RestApiError(503, {
        code: "SERVICE_UNAVAILABLE",
        message: "Back soon.",
        details: { reason: "writes-blocked", retryAfterSeconds: 60 },
      }),
    ],
    ["a refusal from Better Auth", Object.assign(new Error("Too many"), { status: 429 })],
  ])("does not report %s", async (_name, error) => {
    expect(await reportedFor(error)).toEqual([]);
  });

  it("reports a 5xx as a warning, with its request ID and route but no message or query key", async () => {
    expect(await reportedFor(serverError(502, "INTERNAL_SERVER_ERROR"))).toEqual([
      {
        level: "warn",
        area: "api",
        action: "server_error",
        errorClass: "RestApiError",
        status: 502,
        code: "INTERNAL_SERVER_ERROR",
        route: "/api/v1/users/*",
        requestId: REQUEST_ID,
      },
    ]);
    expect(JSON.stringify(reports)).not.toContain("alex");
  });

  it("reports an unexpected error by its class alone, from a query or a mutation", async () => {
    await reportedFor(new TypeError(SECRET));
    await queryClient
      .getMutationCache()
      .build(queryClient, { mutationFn: () => Promise.reject(new RangeError(SECRET)) })
      .execute(undefined)
      .catch(() => undefined);

    expect(reports).toEqual([
      { level: "error", area: "query", action: "unexpected_error", errorClass: "TypeError" },
      { level: "error", area: "query", action: "unexpected_error", errorClass: "RangeError" },
    ]);
  });
});

it.each([
  ["/reset-password?token=s3cr3t", "/reset-password"],
  ["/api/auth/reset-password/s3cr3t", "/api/auth/reset-password/*"],
  ["/messages/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b", "/messages/*"],
  ["/search?q=private+words#top", "/search"],
  ["/@alex", "/@*"],
])("strips what identifies someone from %s", (route, expected) => {
  reportClientError({ area: "ui", action: "test", route });
  expect(reports[0]?.route).toBe(expected);
});

describe("flood protection", () => {
  it("drops a repeat within 30 seconds, then reports it again", () => {
    vi.useFakeTimers();
    const report = () => reportClientError({ area: "react", action: "x", error: new Error("a") });
    report();
    report();
    vi.advanceTimersByTime(29_999);
    report();
    expect(reports).toHaveLength(1);
    vi.advanceTimersByTime(1);
    report();
    expect(reports).toHaveLength(2);
  });

  it("reports one error once, whoever sees it next", () => {
    const error = new Error("a");
    reportClientError({ area: "push", action: "first", error });
    reportClientError({ area: "query", action: "second", error });
    expect(reports.map(({ action }) => action)).toEqual(["first"]);
  });

  it("stops at 20 reports per page", () => {
    for (let index = 0; index < 50; index++) {
      reportClientError({ area: "ui", action: `action_${index}` });
    }
    expect(reports).toHaveLength(20);
  });
});

it("catches what nothing else did, except browser noise, until removed", () => {
  window.history.replaceState(null, "", "/reset-password?token=s3cr3t");
  const remove = installGlobalErrorListeners();
  const raise = (message: string, error: Error | null) =>
    window.dispatchEvent(new ErrorEvent("error", { message, error, cancelable: true }));
  const reject = (reason: Error) =>
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));

  raise("Script error.", null);
  raise("ResizeObserver loop completed with undelivered notifications.", new Error("loop"));
  expect(reports).toEqual([]);

  reject(new RangeError(SECRET));
  remove();
  reject(new SyntaxError(SECRET));
  expect(reports).toEqual([
    {
      level: "error",
      area: "ui",
      action: "unhandled_rejection",
      errorClass: "RangeError",
      route: "/reset-password",
    },
  ]);
});

describe("transport", () => {
  const sendBeacon = vi.fn<(url: string, body: Blob) => boolean>();
  const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  const report = () => reportClientError({ area: "sw", action: "registration_failed" });
  const body = { level: "error", area: "sw", action: "registration_failed", release: "0.10.7" };

  beforeEach(() => {
    setMonitoringAdapterForTesting(null);
    sendBeacon.mockReset().mockReturnValue(true);
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: sendBeacon });
    vi.stubEnv("MODE", "production");
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_APP_RELEASE", "0.10.7");
  });
  afterEach(() => {
    Reflect.deleteProperty(navigator, "sendBeacon");
  });

  it("sends a JSON beacon to /monitoring", async () => {
    report();
    const [url, blob] = sendBeacon.mock.calls[0];
    expect(url).toBe("/monitoring");
    expect(blob.type).toBe("application/json");
    const text = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blob);
    });
    expect(JSON.parse(String(text))).toEqual(body);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["is refused", () => false],
    [
      "throws",
      () => {
        throw new TypeError("blocked");
      },
    ],
  ])("falls back to a keepalive fetch when the beacon %s", (_name, answer) => {
    sendBeacon.mockImplementation(answer);
    report();
    expect(fetchMock).toHaveBeenCalledWith("/monitoring", {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  });

  it("sends nothing when switched off, and only logs in dev", () => {
    vi.stubEnv("VITE_MONITORING_ENABLED", "false");
    report();
    vi.stubEnv("VITE_MONITORING_ENABLED", undefined);
    vi.stubEnv("DEV", true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    report();
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
