import { describe, expect, it } from "vitest";
import {
  createDatabaseQueryTracer,
  emitStructuredEvent,
  formatSafeStepFailure,
  parseClientErrorPayload,
  reportBackendFailure,
  reportGamingCallFailed,
  reportGamingIntentsDelivered,
  reportGamingLinksReconciled,
  safeErrorDetails,
  sanitizeRoutePath,
  type EventSink,
  type ObservabilityEvent,
} from "./index.js";

/** Values that must never reach Cloudflare Logs, one per kind of private data. */
const SECRETS = {
  resetToken: "q7Xb2LmN9pRt4VwY8zAc3DfG",
  lettersOnlyToken: "qXbLmNpRtVwYzAcDfGhJkMnP",
  appealToken: "eyJhY3Rpb25JZCI6IjEyMyJ9.c2lnbmF0dXJl",
  backupCode: "aB3dE-f7GhI",
  // Base32 of "not-a-real-two-factor-secret-ok!", as Better Auth writes a setup secret.
  twoFactorSecret: "NZXXILLBFVZGKYLMFV2HO3ZNMZQWG5DPOIWXGZLDOJSXILLPNMQQ",
  steamId: "76561198012345678",
  sql: `select "email" from "user" where "id" = $1`,
  email: "planted.person@example.com",
  conversationId: "0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10",
  r2Key: "messages/0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10.webp",
  fileName: "IMG_holiday.jpg",
  streamUrl: "https://customer-x.cloudflarestream.com/abc/manifest/video.m3u8",
  pushEndpoint: "https://fcm.googleapis.com/fcm/send/dQw4w9WgXcQ:APA91bH",
  message: "Cannot read properties of planted text",
};
const secrets = Object.entries(SECRETS);

type LoggedEvent = Parameters<EventSink["log"]>[0];

const anyNumber: unknown = expect.any(Number);

function capture() {
  const lines: { method: keyof EventSink; event: LoggedEvent }[] = [];
  return {
    lines,
    sink: {
      log: (event: LoggedEvent) => lines.push({ method: "log", event }),
      warn: (event: LoggedEvent) => lines.push({ method: "warn", event }),
      error: (event: LoggedEvent) => lines.push({ method: "error", event }),
    },
  };
}

function expectNoSecrets(text: string) {
  for (const [kind, secret] of secrets) expect(text, kind).not.toContain(secret);
}

/** An error carrying every secret everywhere an error can. */
function plantedError(): Error {
  const everything = Object.values(SECRETS).join(" ");
  const driver = Object.assign(new Error(everything), { code: "57014", detail: everything });
  driver.name = SECRETS.resetToken;
  const error = Object.assign(new Error(everything), { sql: SECRETS.sql, params: [everything] });
  Object.defineProperty(error, "cause", { value: driver, enumerable: false });
  error.stack = everything;
  return error;
}

describe("sanitizeRoutePath", () => {
  it.each([
    ["/", "/"],
    ["/settings/account", "/settings/account"],
    ["/api/v1/notifications/unread-count", "/api/v1/notifications/unread-count"],
    ["https://mytuums.com/search?q=private+words#hash", "/search"],
    [`/reset-password/${SECRETS.resetToken}`, "/reset-password/*"],
    [`/api/auth/reset-password/${SECRETS.resetToken}/more`, "/api/auth/reset-password/*"],
    [`/appeal/${SECRETS.appealToken}`, "/appeal/*"],
    [`/appeal?token=${SECRETS.appealToken}`, "/appeal"],
    [`/messages/${SECRETS.conversationId}`, "/messages/*"],
    [`/messages/new/${SECRETS.conversationId}`, "/messages/new/*"],
    [`/media/${SECRETS.r2Key}`, "/media/*"],
    ["/post/12345", "/post/*"],
    ["/@gabriel", "/@*"],
    ["/%40gabriel", "/*"],
    ["/api/v1/users/gabriel/followers", "/api/v1/users/*/followers"],
    [
      "/api/v1/me/gaming-accounts/AbCdEfGh01234567/refreshes",
      "/api/v1/me/gaming-accounts/*/refreshes",
    ],
    [
      `/settings/gaming/callback/steam?state=${SECRETS.resetToken}`,
      "/settings/gaming/callback/steam",
    ],
    ["/api/v1/me/email-change/approval/check", "/api/v1/me/email-change/approval/check"],
    ["/api/v1/me/email-change/confirmation", "/api/v1/me/email-change/confirmation"],
    [`/settings/email?step=approve&token=${SECRETS.resetToken}`, "/settings/email"],
    ["//evil.example/gabriel", "/*"],
    ["http://[", "/*"],
  ])("%s becomes %s", (input, expected) => {
    expect(sanitizeRoutePath(input)).toBe(expected);
    expect(sanitizeRoutePath(expected)).toBe(expected);
  });

  it("hides a handle that equals a route word", () => {
    expect(sanitizeRoutePath("/api/v1/users/posts/followers")).toBe("/api/v1/users/*/followers");
    expect(sanitizeRoutePath("/api/v1/users/media/followers")).toBe("/api/v1/users/*/followers");
  });

  it.each(secrets)("hides a planted %s", (_kind, secret) => {
    expectNoSecrets(sanitizeRoutePath(`/unknown/${secret}?q=${secret}#${secret}`));
    expectNoSecrets(sanitizeRoutePath(secret));
  });
});

describe("safeErrorDetails", () => {
  it("keeps only the class and the SQLSTATE of a hidden cause", () => {
    expect(safeErrorDetails(plantedError())).toEqual({ errorClass: "Error", dbCode: "57014" });
  });

  it("names node-postgres and application errors by class", () => {
    class DatabaseError extends Error {
      code = "23505";
    }
    const database = new DatabaseError(SECRETS.message);
    database.name = "error";
    expect(safeErrorDetails(database)).toEqual({ errorClass: "DatabaseError", dbCode: "23505" });

    class AppError extends Error {
      code = "SERVICE_UNAVAILABLE";
      status = 503;
    }
    expect(safeErrorDetails(new AppError(SECRETS.message, { cause: database }))).toEqual({
      errorClass: "AppError",
      appCode: "SERVICE_UNAVAILABLE",
      status: 503,
      dbCode: "23505",
    });
  });

  it("keeps a connection errno and drops codes that are not the database's", () => {
    const withCode = (code: string) => safeErrorDetails(Object.assign(new Error("x"), { code }));
    expect(withCode("ECONNREFUSED").dbCode).toBe("ECONNREFUSED");
    for (const code of ["ERR_INVALID_URL", "TOKEN", ...Object.values(SECRETS)]) {
      expect(withCode(code)).toEqual({ errorClass: "Error" });
    }
  });

  it("survives non-errors and hostile errors", () => {
    expect(safeErrorDetails(SECRETS.message)).toEqual({ errorClass: "Error" });
    expect(safeErrorDetails(undefined)).toEqual({ errorClass: "Error" });
    const hostile = Object.defineProperty(new TypeError("x"), "code", {
      get() {
        throw new Error("getter");
      },
    });
    expect(safeErrorDetails(hostile)).toEqual({ errorClass: "TypeError" });
  });

  it("formats a Workflow step failure without its message", () => {
    const error = Object.assign(new Error(SECRETS.sql), { code: "57014" });
    error.name = "DatabaseQueryError";
    expect(formatSafeStepFailure("Video deadline recovery failed", error)).toBe(
      "Video deadline recovery failed (DatabaseQueryError 57014)",
    );
    expect(formatSafeStepFailure("Step failed", SECRETS.message)).toBe("Step failed (Error)");
  });
});

describe("emitStructuredEvent", () => {
  it("routes each level and keeps safe fields as they are", () => {
    const { lines, sink } = capture();
    const base = { event: "probe", service: "server", requestId: SECRETS.conversationId } as const;
    emitStructuredEvent({ ...base, level: "info", durationMs: 1.5, cached: true }, sink);
    emitStructuredEvent({ ...base, level: "warn", component: undefined }, sink);
    emitStructuredEvent({ ...base, level: "error", route: "/post/42" }, sink);
    expect(lines).toEqual([
      { method: "log", event: { ...base, level: "info", durationMs: 1.5, cached: true } },
      { method: "warn", event: { ...base, level: "warn" } },
      { method: "error", event: { ...base, level: "error", route: "/post/*" } },
    ]);
  });

  it.each(secrets)("redacts a planted %s in any text field", (_kind, secret) => {
    const { lines, sink } = capture();
    emitStructuredEvent(
      {
        event: "probe",
        level: "error",
        service: "jobs",
        component: secret,
        operation: secret,
        route: `/x/${secret}`,
        errorClass: secret,
        extra: secret,
        // SAFETY: a value the types refuse, as an untyped caller could pass.
        nested: { secret } as never,
      },
      sink,
    );
    expect(lines).toHaveLength(1);
    expectNoSecrets(JSON.stringify(lines));
  });

  it("keeps a name that only has the shape of a secret", () => {
    const { lines, sink } = capture();
    // A job named like a backup code, and a passkey error named like a setup secret.
    for (const operation of ["clean-media", "ERROR_MALFORMED_PUBKEYCREDPARAMS"]) {
      emitStructuredEvent({ event: "probe", level: "info", service: "jobs", operation }, sink);
      expect(lines.at(-1)?.event.operation).toBe(operation);
    }
  });

  it("reports a failure's safe details, and never throws", () => {
    const { lines, sink } = capture();
    reportBackendFailure({ event: "failed", service: "server" }, plantedError(), sink);
    expect(lines).toEqual([
      {
        method: "error",
        event: {
          event: "failed",
          service: "server",
          level: "error",
          errorClass: "Error",
          dbCode: "57014",
        },
      },
    ]);
    const broken = () => {
      throw new Error("sink down");
    };
    reportBackendFailure({ event: "failed", service: "server" }, undefined, {
      log: broken,
      warn: broken,
      error: broken,
    });
  });
});

describe("the gaming events", () => {
  it("carry their fixed fields and nothing a caller adds", () => {
    const { lines, sink } = capture();
    const extra = { linkId: "AbCdEfGh01234567", displayName: "Gordon" };
    const failure = { method: "linkAccount", outcome: "timeout", durationMs: 12_000 } as const;
    const counts = {
      attempted: 3,
      delivered: 2,
      failed: 1,
      stuckAttemptsCleaned: 0,
      oldestPendingHours: 5,
    };
    reportGamingCallFailed("server", { ...failure, ...extra }, sink);
    reportGamingIntentsDelivered({ ...counts, ...extra }, sink);
    const drift = {
      outcome: "refused",
      listed: 40,
      orphans: 30,
      ended: 2,
      checked: 0,
      outdated: 0,
      missing: 0,
    } as const;
    reportGamingLinksReconciled({ ...drift, ...extra }, sink);
    expect(lines).toEqual([
      {
        method: "warn",
        event: { event: "gaming_call_failed", level: "warn", service: "server", ...failure },
      },
      {
        method: "warn",
        event: { event: "gaming_intents_delivered", level: "warn", service: "jobs", ...counts },
      },
      {
        method: "error",
        event: { event: "gaming_links_reconciled", level: "error", service: "jobs", ...drift },
      },
    ]);
  });

  it("log every method name of the contract as it is", () => {
    const { lines, sink } = capture();
    for (const method of [
      "beginLink",
      "linkAccount",
      "unlinkAccount",
      "updateLinkPreferences",
      "getUserGamingSummary",
      "getSteamLibrary",
      "requestRefresh",
      "reconcileLinks",
      "listRecentMatches",
      "getMatchCard",
      "getSharedMatches",
    ]) {
      reportGamingCallFailed("jobs", { method, outcome: "threw", durationMs: 1 }, sink);
      expect(lines.at(-1)?.event.method).toBe(method);
    }
  });
});

describe("createDatabaseQueryTracer", () => {
  function tracer(slowQueryMs?: number) {
    const events: ObservabilityEvent[] = [];
    const trace = createDatabaseQueryTracer({
      service: "server",
      slowQueryMs,
      emit: (event) => events.push(event),
    });
    return { events, trace };
  }

  it("says nothing about a fast query", async () => {
    const { events, trace } = tracer();
    expect(await trace("select", () => Promise.resolve("rows"))).toBe("rows");
    expect(events).toEqual([]);
  });

  it("warns about a slow query", async () => {
    const { events, trace } = tracer(0);
    expect(await trace("select", () => Promise.resolve("rows"))).toBe("rows");
    expect(events).toEqual([
      {
        event: "db_slow_query",
        level: "warn",
        service: "server",
        operation: "select",
        durationMs: anyNumber,
      },
    ]);
  });

  it("reports a failed query content-free and rethrows the same error", async () => {
    const { events, trace } = tracer(0);
    const failure = plantedError();
    await expect(trace("insert", () => Promise.reject(failure))).rejects.toBe(failure);
    expect(events).toEqual([
      {
        event: "db_query_failed",
        level: "error",
        service: "server",
        operation: "insert",
        durationMs: anyNumber,
        errorClass: "Error",
        dbCode: "57014",
      },
    ]);
  });

  it("never lets a throwing emitter change the outcome", async () => {
    const trace = createDatabaseQueryTracer({
      service: "jobs",
      slowQueryMs: 0,
      emit() {
        throw new Error("emitter down");
      },
    });
    expect(await trace("select", () => Promise.resolve(1))).toBe(1);
    await expect(trace("select", () => Promise.reject(new Error("query")))).rejects.toThrow(
      "query",
    );
  });
});

describe("parseClientErrorPayload", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const minimal = { level: "error", area: "video", action: "playback.fatal" } as const;
  const parse = (fields: { [field: string]: string | number | null | string[] | undefined }) =>
    parseClientErrorPayload(encode(JSON.stringify({ ...minimal, ...fields })));

  it("accepts allowlisted fields, templates the route and drops the rest", () => {
    const safe = {
      errorClass: "NotAllowedError",
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      requestId: SECRETS.conversationId,
      release: "0.10.7+f273c208",
      stage: "manifest",
      attempt: 0,
      detailCode: "bufferStalledError",
    };
    const result = parse({
      ...safe,
      route: `https://mytuums.com/messages/${SECRETS.conversationId}?q=x`,
      message: SECRETS.message,
      email: SECRETS.email,
    });
    expect(result).toEqual({ ok: true, payload: { ...minimal, ...safe, route: "/messages/*" } });
    expect(Object.keys(result.ok ? result.payload : {})).not.toContain("message");
  });

  it("accepts the smallest payload and a commit as the release", () => {
    expect(parse({})).toEqual({ ok: true, payload: minimal });
    // The last is a short commit that happens to hold no letter.
    for (const release of ["f273c208a7fc4d68e2ba939d8b582bc6b0547f44", "0.10.7+12345678"]) {
      expect(parse({ release })).toEqual({ ok: true, payload: { ...minimal, release } });
    }
  });

  it("refuses an oversized body before reading it, and bad JSON", () => {
    const refused = (reason: string) => ({ ok: false, reason });
    expect(parseClientErrorPayload(encode("x".repeat(4097)))).toEqual(refused("too-large"));
    expect(parseClientErrorPayload(encode("{}"), 1)).toEqual(refused("too-large"));
    expect(parseClientErrorPayload(encode("{"))).toEqual(refused("invalid-json"));
    expect(parseClientErrorPayload(new Uint8Array([0x22, 0xff, 0x22]))).toEqual(
      refused("invalid-json"),
    );
    for (const body of ["null", "[]", '"text"', "{}"]) {
      expect(parseClientErrorPayload(encode(body))).toEqual(refused("invalid-payload"));
    }
  });

  it.each(secrets)("refuses a planted %s in every text field", (kind, secret) => {
    for (const field of ["level", "area", "action", "errorClass", "code", "stage", "detailCode"]) {
      expect(parse({ [field]: secret }), field).toEqual({ ok: false, reason: "invalid-payload" });
    }
    expect(parse({ release: secret }).ok).toBe(false);
    // A conversation ID and a request ID are both UUIDs, so this field cannot tell them apart.
    expect(parse({ requestId: secret }).ok).toBe(kind === "conversationId");
  });

  it("refuses values of the wrong type or range", () => {
    for (const fields of [
      { status: 99 },
      { status: 600 },
      { status: "500" },
      { attempt: -1 },
      { attempt: 1.5 },
      { action: 1 },
      { action: ["a"] },
      { action: "a".repeat(65) },
      { action: "Upper" },
      { route: 7 },
      { code: null },
    ]) {
      expect(parse(fields), JSON.stringify(fields)).toEqual({
        ok: false,
        reason: "invalid-payload",
      });
    }
  });
});
