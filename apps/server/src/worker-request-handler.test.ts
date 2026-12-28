import { describe, expect, it, afterEach, vi } from "vitest";
import {
  LARGE_BODY_MAX_BYTES,
  SMALL_BODY_MAX_BYTES,
  SIGNED_OUT_PATHS,
} from "@my-tuums/api/constants";
import {
  MAINTENANCE_MESSAGE as maintenanceMessage,
  MAINTENANCE_RETRY_AFTER_SECONDS,
} from "@my-tuums/api/maintenance";
import {
  boundedRequest,
  createWorkerRequestHandler,
  WORKER_AUTH_MAX_BODY_BYTES,
  WORKER_BODY_READ_TIMEOUT_MS,
  WORKER_UPLOAD_SLOT_WAIT_MS,
  WORKER_UPLOAD_WAITERS,
  WORKER_UPLOADS_PER_ADDRESS,
  type WorkerRequestDependencies,
} from "./worker-request-handler.js";
import { workerResponseHeaders } from "./worker-response-headers.js";
import { CLIENT_ERROR_MAX_BYTES } from "@my-tuums/observability";
import type { RateLimitPolicy } from "@my-tuums/api/rate-limit";

const origin = "https://preview.example.test";
const accessHeaders = {
  "cf-access-jwt-assertion": "synthetic-access",
  "cf-connecting-ip": "192.0.2.8",
};
function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(accessHeaders);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  return new Request(new URL(path, origin), { ...init, headers });
}

/** A REST handler that reports what the boundary handed it. */
const echoRest: WorkerRequestDependencies["handleRest"] = async (request, requestId) =>
  Response.json({
    route: "rest",
    requestId,
    body: await request.text(),
    ip: request.headers.get("x-mytuums-client-ip"),
  });

/** Lets an upload that found the slot taken wait as long as it is allowed to. */
async function afterSlotWait(answer: Promise<Response>): Promise<number> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_SLOT_WAIT_MS + 1_000);
  vi.useRealTimers();
  return (await answer).status;
}

async function fixture(overrides: Partial<WorkerRequestDependencies> = {}) {
  const deps: WorkerRequestDependencies = {
    origin,
    authorizeAccess: (request) =>
      Promise.resolve(request.headers.get("cf-access-jwt-assertion") === "synthetic-access"),
    pingDb: () => Promise.resolve(),
    resolveSession: () => Promise.resolve({ kind: "authenticated", userId: "viewer" }),
    async handleAuth(request) {
      return Response.json({ route: "auth", body: await request.text() });
    },
    handleRest: echoRest,
    resolveMedia: (key, viewer) => Promise.resolve(new Response(`${key}:${viewer}`)),
    streamMessageEvents: () =>
      Promise.resolve(
        new Response("retry: 5000\n\n", {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      ),
    fetchAsset(request) {
      const path = new URL(request.url).pathname;
      if (path === "/index.html")
        return Promise.resolve(
          new Response("<html><title>App</title></html>", {
            headers: { "content-type": "text/html" },
          }),
        );
      if (path === "/assets/ok.js")
        return Promise.resolve(
          // The policy Workers Assets gives every file.
          new Response("export {};", {
            headers: { "cache-control": "public, max-age=0, must-revalidate" },
          }),
        );
      return Promise.resolve(new Response("Not found", { status: 404 }));
    },
    async transformDocument(response) {
      return new Response((await response.text()).replace("App", "Public metadata"), {
        headers: response.headers,
      });
    },
    responseHeaders: await workerResponseHeaders({
      streamOrigins: ["https://customer-test.cloudflarestream.com"],
    }),
    rateLimiter: {
      consume: () => Promise.resolve({ allowed: true, remaining: 1, retryAfterSeconds: 0 }),
    },
    observe() {},
    ...overrides,
  };
  return createWorkerRequestHandler(deps);
}

it("routes an old native client to auth, media, and health without the REST gate", async () => {
  const handle = await fixture({
    clientMinimums: { ios: "1.0.0" },
  });
  const headers = { "x-mytuums-client": "ios/0.0.1" };
  expect((await handle(request("/api/v1/games", { headers }))).status).toBe(426);
  expect(
    (
      await handle(
        request("/api/v1/posts", {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "multipart/form-data; boundary=x",
            "content-length": String(SMALL_BODY_MAX_BYTES + 1),
          },
        }),
      )
    ).status,
  ).toBe(426);
  expect((await handle(request("/api/auth/sign-out", { method: "POST", headers }))).status).toBe(
    200,
  );
  expect((await handle(request("/media/image.jpg", { headers }))).status).toBe(200);
  expect((await handle(request("/health", { headers }))).status).toBe(200);
});

it("requires Access and the configured origin before every route, including health and assets", async () => {
  const handle = await fixture();
  for (const path of [
    "/live",
    "/health",
    "/api/auth/get-session",
    "/api/v1/games",
    "/media/private.jpg",
    "/assets/ok.js",
    "/login",
  ]) {
    expect(
      (await handle(request(path, { headers: { "cf-access-jwt-assertion": "invalid" } }))).status,
    ).toBe(404);
    expect((await handle(request(`https://alternate.workers.dev${path}`))).status).toBe(404);
  }
});

it("overwrites caller identity with the validated edge address and refuses missing edge identity", async () => {
  const handle = await fixture({ handleRest: echoRest });
  const response = await handle(
    request("/api/v1/games", {
      headers: {
        "x-mytuums-client-ip": "198.51.100.2",
        "x-forwarded-for": "198.51.100.3",
      },
    }),
  );
  expect(await response.json()).toMatchObject({
    ip: "192.0.2.8",
    requestId: response.headers.get("x-request-id"),
  });
  expect(
    (await handle(request("/api/v1/games", { headers: { "cf-connecting-ip": "" } }))).status,
  ).toBe(400);
  expect((await handle(request("/health", { headers: { "cf-connecting-ip": "" } }))).status).toBe(
    200,
  );
});

it("denies every normalized admin spelling before invoking Better Auth", async () => {
  const handle = await fixture();
  for (const path of [
    "/api/auth/admin",
    "/api/auth/admin/ban-user",
    "/api/auth/admin%2Fban-user",
    "/api//auth/%61dmin/ban-user",
    "/api/auth/x%2f..%2fadmin/ban-user",
  ]) {
    expect((await handle(request(path))).status).toBe(404);
  }
  expect((await handle(request("/api/auth/get-session"))).status).toBe(200);
});

it("rejects anonymous upload bodies before dispatch and cancels their stream", async () => {
  const handle = await fixture();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const upload = new Request(`${origin}/api/v1/me/images/avatar`, {
    method: "PUT",
    headers: accessHeaders,
    body,
    duplex: "half",
  });
  expect((await handle(upload)).status).toBe(401);
  expect(cancelled).toBe(true);
});

it("caps declared and actual REST bytes, including a falsely small Content-Length", async () => {
  const handle = await fixture();
  expect(
    (
      await handle(
        request("/api/v1/posts", {
          method: "POST",
          body: "x",
          headers: { "content-length": String(SMALL_BODY_MAX_BYTES + 1) },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/api/v1/posts", {
          method: "POST",
          body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
          headers: { "content-length": "1" },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/api/v1/posts", {
          method: "POST",
          body: "ok",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(200);
});

it("admits auth before buffering and bounds both declared and lengthless auth payloads", async () => {
  const handle = await fixture();
  expect(
    (
      await handle(
        request("/api/auth/sign-in/email", {
          method: "POST",
          body: "x",
          headers: { "content-length": String(WORKER_AUTH_MAX_BODY_BYTES + 1) },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/api/auth/sign-in/email", {
          method: "POST",
          body: "x".repeat(WORKER_AUTH_MAX_BODY_BYTES + 1),
        }),
      )
    ).status,
  ).toBe(413);
  let cancelled = false;
  const denied = await fixture({
    handleAuth: () => Promise.resolve(new Response("Too many requests", { status: 429 })),
  });
  expect(
    (
      await denied(
        new Request(`${origin}/api/auth/sign-in/email`, {
          method: "POST",
          headers: accessHeaders,
          body: new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          duplex: "half",
        }),
      )
    ).status,
  ).toBe(429);
  expect(cancelled).toBe(true);
});

it("bounds simultaneous large uploads while allowing small REST requests and releases admission after failure", async () => {
  let notifyStarted!: () => void;
  let notifyFinished!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    notifyFinished = resolve;
  });
  const handle = await fixture({
    async handleRest(request) {
      if ((await request.text()).length > SMALL_BODY_MAX_BYTES) {
        notifyStarted();
        await finish;
        throw new Error("synthetic upload failure");
      }
      return new Response("small REST request");
    },
  });
  const upload = () =>
    request("/api/v1/me/images/avatar", {
      method: "PUT",
      body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
      headers: {
        cookie: "__Secure-better-auth.session_token=valid",
        "content-length": String(SMALL_BODY_MAX_BYTES + 1),
      },
    });
  const pending = handle(upload());
  await started;
  expect(await afterSlotWait(handle(upload()))).toBe(503);
  expect((await handle(request("/api/v1/games"))).status).toBe(200);
  notifyFinished();
  expect((await pending).status).toBe(500);
  expect((await handle(upload())).status).toBe(500);
});

it("lets a large upload wait for the one before it, and stops when its client leaves", async () => {
  let started!: () => void;
  const reading = new Promise<void>((resolve) => (started = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  let uploads = 0;
  const handle = await fixture({
    async handleRest() {
      uploads += 1;
      started();
      await finished;
      return new Response("stored");
    },
  });
  const upload = (signal?: AbortSignal) =>
    handle(
      request("/api/v1/me/images/avatar", {
        method: "PUT",
        body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
        headers: largeUploadHeaders,
        signal,
      }),
    );
  const first = upload();
  await reading;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const client = new AbortController();
  const abandoned = upload(client.signal);
  const second = upload();
  await vi.advanceTimersByTimeAsync(WORKER_UPLOAD_SLOT_WAIT_MS / 2);
  expect(uploads).toBe(1);
  client.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await abandoned).status).toBe(503);

  finish();
  expect((await first).status).toBe(200);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await second).status).toBe(200);
  expect(uploads).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("looks a waiting upload's session up only once it has the slot, and refuses a crowd at once", async () => {
  let lookups = 0;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => (started = resolve));
  let finish!: () => void;
  let finished = new Promise<void>((resolve) => (finish = resolve));
  const handle = await fixture({
    // A lookup opens the request's database connection.
    resolveSession: () => {
      lookups += 1;
      return Promise.resolve({ kind: "authenticated", userId: "viewer" });
    },
    async handleRest() {
      started();
      await finished;
      return new Response("stored");
    },
  });
  const upload = (headers: Record<string, string> = largeUploadHeaders) =>
    handle(
      request("/api/v1/me/images/avatar", {
        method: "PUT",
        body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
        headers,
      }),
    );
  const first = upload();
  await reading;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // Different people: one address may not fill the queue (below).
  const waiting = Array.from({ length: WORKER_UPLOAD_WAITERS }, (_, index) =>
    upload({ ...largeUploadHeaders, "cf-connecting-ip": `198.51.100.${index}` }),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  expect(lookups).toBe(1);

  // No timer moves here: these two are answered without waiting.
  expect((await upload()).status).toBe(503);
  expect((await upload({ "content-length": String(SMALL_BODY_MAX_BYTES + 1) })).status).toBe(401);
  expect(lookups).toBe(1);

  finish();
  expect((await first).status).toBe(200);
  await vi.advanceTimersByTimeAsync(5_000);
  for (const answer of waiting) expect((await answer).status).toBe(200);
  expect(lookups).toBe(1 + WORKER_UPLOAD_WAITERS);

  // Everyone who waited has left the queue, so the next upload may wait too.
  finished = new Promise<void>((resolve) => (finish = resolve));
  const holder = upload();
  await vi.advanceTimersByTimeAsync(0);
  const next = upload();
  await vi.advanceTimersByTimeAsync(1_000);
  finish();
  expect((await holder).status).toBe(200);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await next).status).toBe(200);
});

it("lets one address hold three uploads, so a flood from it cannot refuse someone else's", async () => {
  let holding = true;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => (started = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const handle = await fixture({
    resolveSession: (request) =>
      Promise.resolve(
        request.headers.get("cookie")?.endsWith("=revoked")
          ? { kind: "anonymous" }
          : { kind: "authenticated", userId: "viewer" },
      ),
    async handleRest() {
      started();
      if (holding) await finished;
      return new Response("stored");
    },
  });
  const upload = (address: string, session = "valid", signal?: AbortSignal) =>
    handle(
      request("/api/v1/me/images/avatar", {
        method: "PUT",
        body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
        headers: {
          ...largeUploadHeaders,
          cookie: `__Secure-better-auth.session_token=${session}`,
          "cf-connecting-ip": address,
        },
        signal,
      }),
    );
  const first = upload("203.0.113.1");
  await reading;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  // One IPv6 customer owns a whole /64, so its addresses count as one.
  const client = new AbortController();
  const flood = Array.from({ length: WORKER_UPLOADS_PER_ADDRESS }, (_, index) =>
    upload(`2001:db8:1:2::${index + 1}`, "revoked", client.signal),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  // No timer moves here: over the cap is answered at once, like any full queue.
  const refused = await upload("2001:db8:1:2:ffff::9");
  expect([refused.status, await refused.text()]).toEqual([503, "Server busy"]);
  const neighbour = upload("2001:db8:1:3::1");
  await vi.advanceTimersByTimeAsync(1_000);

  // Clients that leave while waiting give their places back.
  client.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  for (const answer of flood) expect((await answer).status).toBe(503);
  const returning = Array.from({ length: WORKER_UPLOADS_PER_ADDRESS }, () =>
    upload("2001:db8:1:2::1", "revoked"),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  holding = false;
  finish();
  await vi.advanceTimersByTimeAsync(5_000);
  expect((await first).status).toBe(200);
  expect((await neighbour).status).toBe(200);
  // So do refused sessions, and finished uploads.
  for (const answer of returning) expect((await answer).status).toBe(401);
  for (let index = 0; index <= WORKER_UPLOADS_PER_ADDRESS; index += 1)
    expect((await upload("2001:db8:1:2::1")).status).toBe(200);
});

const largeUploadHeaders = {
  cookie: "__Secure-better-auth.session_token=valid",
  "content-length": String(SMALL_BODY_MAX_BYTES + 1),
};

function uploadWithBody(
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> = largeUploadHeaders,
) {
  return new Request(new URL("/api/v1/me/images/avatar", origin), {
    method: "PUT",
    headers: { ...accessHeaders, ...headers },
    body,
    duplex: "half",
  });
}

afterEach(() => {
  vi.useRealTimers();
});

it("times out a stalled upload, answers 408 and frees the large-upload slot", async () => {
  vi.useFakeTimers();
  const handle = await fixture();
  const stalled = handle(uploadWithBody(new ReadableStream<Uint8Array>({ start() {} })));

  await vi.advanceTimersByTimeAsync(WORKER_BODY_READ_TIMEOUT_MS);
  const response = await stalled;
  expect(response.status).toBe(408);
  expect(await response.text()).toBe("Request timeout");
  expect(vi.getTimerCount()).toBe(0);

  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
          headers: largeUploadHeaders,
        }),
      )
    ).status,
  ).toBe(200);
});

it("accepts a slow upload that finishes just under the limit", async () => {
  vi.useFakeTimers();
  const handle = await fixture();
  let push!: (bytes: Uint8Array) => void;
  let close!: () => void;
  const uploading = handle(
    uploadWithBody(
      new ReadableStream<Uint8Array>({
        start(controller) {
          push = (bytes) => controller.enqueue(bytes);
          close = () => controller.close();
        },
      }),
    ),
  );

  await vi.advanceTimersByTimeAsync(WORKER_BODY_READ_TIMEOUT_MS - 1_000);
  push(new Uint8Array(SMALL_BODY_MAX_BYTES + 1));
  close();

  expect((await uploading).status).toBe(200);
  expect(vi.getTimerCount()).toBe(0);
});

it("times out a stalled small body too", async () => {
  vi.useFakeTimers();
  const handle = await fixture();
  const stalled = handle(
    uploadWithBody(new ReadableStream<Uint8Array>({ start() {} }), { "content-length": "5" }),
  );

  await vi.advanceTimersByTimeAsync(WORKER_BODY_READ_TIMEOUT_MS);
  expect((await stalled).status).toBe(408);
});

it("frees the slot even when cancelling the timed-out body never settles", async () => {
  vi.useFakeTimers();
  const handle = await fixture();
  const stalled = handle(
    uploadWithBody(
      new ReadableStream<Uint8Array>({
        start() {},
        cancel() {
          return new Promise<void>(() => {});
        },
      }),
    ),
  );

  await vi.advanceTimersByTimeAsync(WORKER_BODY_READ_TIMEOUT_MS);
  expect((await stalled).status).toBe(408);
  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
          headers: largeUploadHeaders,
        }),
      )
    ).status,
  ).toBe(200);
});

it("does not wait for a cancel that never settles", async () => {
  vi.useFakeTimers();
  // Called directly: the handler's rebuilt Request hides its source's cancel in Node.
  const reading = boundedRequest(
    uploadWithBody(
      new ReadableStream<Uint8Array>({
        cancel: () => new Promise<void>(() => {}),
      }),
    ),
    LARGE_BODY_MAX_BYTES,
  );
  let settled = false;
  const result = reading.then(
    () => "read",
    () => "timed out",
  );
  void result.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(WORKER_BODY_READ_TIMEOUT_MS);
  expect(settled).toBe(true);
  expect(await result).toBe("timed out");
});

it("counts all the bytes of a body sent in pieces, whatever length was declared", async () => {
  let handled = 0;
  const handle = await fixture({
    handleRest() {
      handled += 1;
      return Promise.resolve(new Response("handled"));
    },
  });
  const piece = new Uint8Array(SMALL_BODY_MAX_BYTES - 1);
  const response = await handle(
    uploadWithBody(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(piece);
          controller.enqueue(piece);
          controller.close();
        },
      }),
      { "content-length": "2" },
    ),
  );
  expect(response.status).toBe(413);
  expect(handled).toBe(0);
});

it("leaves no body-read timer after success, a too-large body or a handler error", async () => {
  vi.useFakeTimers();
  const handle = await fixture({ handleRest: echoRest });
  expect(
    (
      await handle(
        request("/api/v1/games", {
          method: "POST",
          body: "{}",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(200);
  expect(vi.getTimerCount()).toBe(0);

  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "x".repeat(LARGE_BODY_MAX_BYTES + 1),
          headers: {
            cookie: "__Secure-better-auth.session_token=valid",
            "content-length": String(LARGE_BODY_MAX_BYTES),
          },
        }),
      )
    ).status,
  ).toBe(413);
  expect(vi.getTimerCount()).toBe(0);

  const broken = await fixture({ handleRest: () => Promise.reject(new Error("synthetic")) });
  expect(
    (
      await broken(
        request("/api/v1/games", {
          method: "POST",
          body: "{}",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(500);
  expect(vi.getTimerCount()).toBe(0);
});

it("fails media closed on a session outage while allowing only the page shell", async () => {
  const handle = await fixture({ resolveSession: () => Promise.resolve({ kind: "unavailable" }) });
  const headers = { cookie: "__Secure-better-auth.session_token=valid" };
  expect((await handle(request("/media/private.jpg", { headers }))).status).toBe(503);
  // Public for everyone, so a signed-in reader needs no session lookup either.
  expect((await handle(request("/media/games/1-co1.v1.jpg", { headers }))).status).toBe(200);
  expect((await handle(request("/media/link-cards/a.webp", { headers }))).status).toBe(200);
  expect((await handle(request("/settings", { headers }))).status).toBe(200);
  expect((await handle(request("/media/public.jpg"))).status).toBe(200);
  expect((await handle(request("/media/public.jpg", { method: "POST" }))).status).toBe(405);
});

it("serves the message-event stream only to a GET with a live session, bound to that user", async () => {
  const seen: string[] = [];
  const handle = await fixture({
    streamMessageEvents: (userId) => {
      seen.push(userId);
      return Promise.resolve(
        new Response("retry: 5000\n\n", {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      );
    },
  });
  const session = { cookie: "__Secure-better-auth.session_token=valid" };
  const stream = await handle(request("/events/messages", { headers: session }));
  expect(stream.status).toBe(200);
  expect(stream.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(seen).toEqual(["viewer"]);
  // No session cookie, anonymous session, and non-GET methods never reach
  // the hub; an auth outage fails closed like media, not open like the shell.
  expect((await handle(request("/events/messages"))).status).toBe(401);
  expect(
    (
      await handle(
        request("/events/messages", {
          headers: session,
          method: "POST",
        }),
      )
    ).status,
  ).toBe(405);
  expect(
    (
      await handle(
        request("/events/messages", {
          headers: { cookie: "better-auth.session_token=valid" },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await (
        await fixture({ resolveSession: () => Promise.resolve({ kind: "unavailable" }) })
      )(request("/events/messages", { headers: session }))
    ).status,
  ).toBe(503);
  expect(
    (
      await (
        await fixture({ resolveSession: () => Promise.resolve({ kind: "anonymous" }) })
      )(request("/events/messages", { headers: session }))
    ).status,
  ).toBe(401);
  // Only the stream route family answers here; a sibling path is an
  // ordinary gated page, and the route's own subpaths share its 401.
  expect((await handle(request("/events/other"))).status).toBe(302);
  expect((await handle(request("/events/messages/x"))).status).toBe(401);
});

it("preserves public page exceptions, gated redirects, public heads and missing asset 404s", async () => {
  const handle = await fixture();
  for (const path of [...SIGNED_OUT_PATHS, "/post/public-id", "/games/public-game"]) {
    const response = await handle(request(path));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Public metadata");
  }
  const gated = await handle(request("/settings?tab=profile.js"));
  expect(gated.status).toBe(302);
  expect(gated.headers.get("location")).toBe("/login?redirect=%2Fsettings%3Ftab%3Dprofile.js");
  expect((await handle(request("/assets/missing.js"))).status).toBe(404);
  expect(
    (
      await handle(
        request("/assets/missing", { headers: { cookie: "better-auth.session_token=valid" } }),
      )
    ).status,
  ).toBe(404);
  expect((await handle(request("/api/missing"))).status).toBe(404);
});

it("adds security headers and safe cache defaults to errors, preserves asset caching and strips HEAD bodies", async () => {
  const handle = await fixture();
  const response = await handle(request("/assets/missing.js", { method: "HEAD" }));
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("content-security-policy")).toContain(
    "media-src 'self' blob: https://customer-test.cloudflarestream.com",
  );
  expect(response.headers.get("content-security-policy")).not.toContain("script-src 'self' blob:");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
});

it("lets browsers keep hashed build files for a year, and nothing else", async () => {
  const revalidate = "public, max-age=0, must-revalidate";
  const handle = await fixture({
    fetchAsset: (request) => {
      const path = new URL(request.url).pathname;
      const status = path.endsWith("missing.js") ? 404 : path.endsWith("known.js") ? 304 : 200;
      return Promise.resolve(
        new Response(status === 304 ? null : "file", {
          status,
          headers: { "cache-control": revalidate, etag: '"file"' },
        }),
      );
    },
  });
  const policy = async (path: string) => (await handle(request(path))).headers.get("cache-control");
  const year = "public, max-age=31536000, immutable";
  expect(await policy("/assets/app-Ab12Cd34.js")).toBe(year);
  expect(await policy("/assets/known.js")).toBe(year);
  expect(await policy("/assets/missing.js")).toBe(revalidate);
  // Files outside /assets/ keep their name between releases.
  expect(await policy("/sw.js")).toBe(revalidate);
  expect(await policy("/apple-touch-icon.png")).toBe(revalidate);
});

it("gives every HTML response a fresh script nonce for Cloudflare edge injections", async () => {
  const handle = await fixture();
  const firstPolicy = (await handle(request("/login"))).headers.get("content-security-policy");
  const directDocument = await handle(request("/index.html"));
  const secondPolicy = directDocument.headers.get("content-security-policy");
  const nonce = (policy: string | null) => /script-src 'nonce-([^']+)'/.exec(policy ?? "")?.[1];

  expect(nonce(firstPolicy)).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(nonce(secondPolicy)).toMatch(/^[A-Za-z0-9+/]+=*$/);
  expect(nonce(firstPolicy)).not.toBe(nonce(secondPolicy));
  expect(directDocument.headers.get("cache-control")).toBe("private, no-store");
});

it("never reports query tokens or raw dependency errors", async () => {
  const events: object[] = [];
  const handle = await fixture({
    handleRest: () => Promise.reject(new Error("private SQL values")),
    observe: (event) => {
      events.push(event);
    },
  });
  const response = await handle(request("/api/v1/games?token=private-capability"));
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal server error");
  expect(events).toEqual([
    {
      event: "request_failed",
      service: "server",
      requestId: response.headers.get("x-request-id"),
      method: "GET",
      route: "/api/v1/games",
      status: 500,
    },
  ]);
});

it("treats /health as an exact match: a query string is an ordinary gated page", async () => {
  let pings = 0;
  const handle = await fixture({
    pingDb: () => {
      pings += 1;
      return Promise.resolve();
    },
  });
  const response = await handle(request("/health?x=1"));
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe("/login?redirect=%2Fhealth%3Fx%3D1");
  expect(pings).toBe(0);
  expect((await handle(request("/health"))).status).toBe(200);
  expect(pings).toBe(1);
});

it("checks the real session before showing a page, so a stale cookie still redirects", async () => {
  const cookie = { cookie: "__Secure-better-auth.session_token=stale" };
  const stale = await fixture({ resolveSession: () => Promise.resolve({ kind: "anonymous" }) });
  const redirect = await stale(request("/settings", { headers: cookie }));
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe("/login?redirect=%2Fsettings");
  const live = await fixture();
  expect((await live(request("/settings", { headers: cookie }))).status).toBe(200);
});

it("keeps the public page prefixes exact: bare /post and encoded spellings stay gated", async () => {
  const handle = await fixture();
  for (const path of ["/post", "/post%2Fpublic-id", "/games%2Fpublic-game", "/%70ost/public-id"]) {
    expect((await handle(request(path))).status).toBe(302);
  }
  // The signed-out appeal link is the one surface a banned user has.
  expect((await handle(request("/appeal"))).status).toBe(200);
});

it("does not run the page gate for a write verb on a page path", async () => {
  const handle = await fixture();
  const response = await handle(request("/settings", { method: "POST", body: "{}" }));
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("GET, HEAD");
});

it("gives media a decoded, query-free key and the viewer, or null when anonymous", async () => {
  const seen: [string, string | null][] = [];
  const handle = await fixture({
    resolveMedia: (key, viewer) => {
      seen.push([key, viewer]);
      return Promise.resolve(key.includes("..") ? null : new Response("bytes"));
    },
  });
  const session = { cookie: "__Secure-better-auth.session_token=valid" };
  await handle(request("/media/avatars/user-1/abc.webp?v=2", { headers: session }));
  // The resolver must see the decoded form its key check is written against.
  const traversal = await handle(
    request("/media/avatars%2F..%2Fsecret.webp", { headers: session }),
  );
  await handle(request("/media/posts/public.webp"));
  const stale = await fixture({
    resolveSession: () => Promise.resolve({ kind: "anonymous" }),
    resolveMedia: (key, viewer) => {
      seen.push([key, viewer]);
      return Promise.resolve(new Response("bytes"));
    },
  });
  await stale(request("/media/posts/public.webp", { headers: session }));
  expect(traversal.status).toBe(404);
  expect(seen).toEqual([
    ["avatars/user-1/abc.webp", "viewer"],
    ["avatars/../secret.webp", "viewer"],
    ["posts/public.webp", null],
    ["posts/public.webp", null],
  ]);
});

it("gives every response, including a 404, an x-request-id", async () => {
  const handle = await fixture();
  const missing = await handle(request("/api/missing"));
  expect(missing.status).toBe(404);
  expect(missing.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
});

it("admits a REST upload exactly at the ceiling once signed in, and checks the session only for large bodies", async () => {
  let lookups = 0;
  const handle = await fixture({
    resolveSession: () => {
      lookups += 1;
      return Promise.resolve({ kind: "authenticated", userId: "viewer" });
    },
  });
  const cookie = { cookie: "__Secure-better-auth.session_token=valid" };
  expect(
    (
      await handle(
        request("/api/v1/posts", {
          method: "POST",
          body: "{}",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(200);
  expect(lookups).toBe(0);
  const atCeiling = await handle(
    request("/api/v1/me/images/avatar", {
      method: "PUT",
      body: "x".repeat(LARGE_BODY_MAX_BYTES),
      headers: { ...cookie, "content-length": String(LARGE_BODY_MAX_BYTES) },
    }),
  );
  expect(atCeiling.status).toBe(200);
  expect(lookups).toBe(1);
  const chunked = await handle(
    new Request(`${origin}/api/v1/me/images/avatar`, {
      method: "PUT",
      headers: { ...accessHeaders, ...cookie },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("chunked"));
          controller.close();
        },
      }),
      duplex: "half",
    }),
  );
  expect(await chunked.json()).toMatchObject({ route: "rest", body: "chunked" });
});

it("refuses an upload-sized body with a stale session cookie, and 404s an unhandled REST route", async () => {
  const stale = await fixture({ resolveSession: () => Promise.resolve({ kind: "anonymous" }) });
  expect(
    (
      await stale(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
          headers: { cookie: "__Secure-better-auth.session_token=stale" },
        }),
      )
    ).status,
  ).toBe(401);
  const unhandled = await fixture({ handleRest: () => Promise.resolve(null) });
  expect((await unhandled(request("/api/v1/nothing/here"))).status).toBe(404);
});

it("replays a chunked auth body at exactly the limit with the validated client identity", async () => {
  let received = 0;
  let ip: string | null = null;
  const handle = await fixture({
    async handleAuth(request) {
      received = (await request.arrayBuffer()).byteLength;
      ip = request.headers.get("x-mytuums-client-ip");
      return new Response("ok");
    },
  });
  const response = await handle(
    new Request(`${origin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { ...accessHeaders, "x-mytuums-client-ip": "198.51.100.2" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(WORKER_AUTH_MAX_BODY_BYTES));
          controller.close();
        },
      }),
      duplex: "half",
    }),
  );
  expect(response.status).toBe(200);
  expect(received).toBe(WORKER_AUTH_MAX_BODY_BYTES);
  expect(ip).toBe("192.0.2.8");
});

it("passes a non-admin auth path through even when its raw spelling has a dot segment", async () => {
  const handle = await fixture();
  expect((await handle(request("/api/auth/admin/../get-session"))).status).toBe(200);
});

// The tests below pin the rules the Hono rewrite had to keep (plan 001).

const sessionCookie = { cookie: "__Secure-better-auth.session_token=valid" };

/** A request whose body stream records whether the boundary cancelled it unread. */
function unreadBody(path: string, init: RequestInit = {}) {
  const state = { cancelled: false };
  const headers = new Headers(accessHeaders);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      state.cancelled = true;
    },
  });
  const target = path.startsWith("https://") ? path : new URL(path, origin).href;
  return {
    state,
    request: new Request(target, { method: "POST", ...init, headers, body, duplex: "half" }),
  };
}

function expectSecurityHeaders(response: Response) {
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("strict-transport-security")).toContain("max-age=");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toContain("Accept-Encoding");
  expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
}

it("gives every kind of refusal and failure the same security headers", async () => {
  const handle = await fixture();
  const broken = await fixture({ handleRest: () => Promise.reject(new Error("synthetic")) });
  const cases: [Promise<Response>, number][] = [
    [handle(request("https://alternate.workers.dev/login")), 404],
    [handle(request("/login", { headers: { "cf-access-jwt-assertion": "invalid" } })), 404],
    [handle(request("/%E0%A4%A")), 400],
    [handle(request("/api/v1/games", { headers: { "cf-connecting-ip": "nope" } })), 400],
    [handle(request("/api/v1/games", { headers: { "content-length": "1e3" } })), 400],
    [handle(request("/api/auth/admin/ban-user")), 404],
    [handle(request("/api/missing")), 404],
    [handle(request("/settings")), 302],
    [handle(request("/live", { method: "POST" })), 405],
    [handle(request("/events/messages")), 401],
    [
      handle(
        request("/api/auth/sign-in/email", {
          method: "POST",
          body: "x",
          headers: { "content-length": String(WORKER_AUTH_MAX_BODY_BYTES + 1) },
        }),
      ),
      413,
    ],
    [broken(request("/api/v1/games")), 500],
  ];
  for (const [pending, status] of cases) {
    const response = await pending;
    expect(response.status).toBe(status);
    expectSecurityHeaders(response);
  }
});

it("overrides an asset's own cache policy on documents and keeps its policy and Vary", async () => {
  const handle = await fixture({
    fetchAsset: (request) =>
      Promise.resolve(
        new URL(request.url).pathname === "/assets/redirect.js"
          ? // Response.redirect has immutable headers, like a fetched asset in Workers.
            Response.redirect("https://preview.example.test/elsewhere", 302)
          : new Response("<html></html>", {
              headers: {
                "content-type": "text/html",
                "cache-control": "public, max-age=3600",
                "content-security-policy": "default-src 'none'; script-src 'self'",
                vary: "Cookie",
              },
            }),
      ),
  });
  const page = await handle(request("/login"));
  expect(page.headers.get("cache-control")).toBe("private, no-store");
  expect(page.headers.get("vary")).toBe("Cookie, Accept-Encoding");
  expect(page.headers.get("content-security-policy")).toMatch(
    /^default-src 'none'; script-src 'nonce-[^']+' 'self'$/,
  );
  const redirect = await handle(request("/assets/redirect.js"));
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe("https://preview.example.test/elsewhere");
  expectSecurityHeaders(redirect);
});

it("serves the probes to GET and HEAD only, and a database failure leaks nothing", async () => {
  let pings = 0;
  const failure = new Error("password=hunter2");
  const reports: { event: object; cause: unknown }[] = [];
  const handle = await fixture({
    pingDb: () => {
      pings += 1;
      return Promise.reject(failure);
    },
    observe: (event, cause) => reports.push({ event, cause }),
  });
  for (const path of ["/live", "/health"]) {
    const refused = await handle(request(path, { method: "POST", body: "{}" }));
    expect(refused.status).toBe(405);
    expect(refused.headers.get("allow")).toBe("GET, HEAD");
  }
  const head = await handle(request("/live", { method: "HEAD" }));
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect((await handle(request("/live/"))).status).toBe(200);
  expect(pings).toBe(0);
  const down = await handle(request("/health/"));
  expect(down.status).toBe(503);
  expect(await down.json()).toEqual({ status: "error", reason: "database unreachable" });
  expect(pings).toBe(1);
  expect(reports).toEqual([
    {
      event: {
        event: "health_check_failed",
        service: "server",
        component: "health",
        requestId: down.headers.get("x-request-id"),
        method: "GET",
        route: "/health",
        status: 503,
      },
      cause: failure,
    },
  ]);
});

it("answers malformed percent-encoding with 400 after Access, never a 500 or a page", async () => {
  const handle = await fixture();
  expect((await handle(request("/%E0%A4%A"))).status).toBe(400);
  expect((await handle(request("/media/%zz", { headers: sessionCookie }))).status).toBe(400);
  const denied = request("/%E0%A4%A", { headers: { "cf-access-jwt-assertion": "invalid" } });
  expect((await handle(denied)).status).toBe(404);
});

it("never reaches Better Auth for any spelling of an admin path", async () => {
  const reached: string[] = [];
  const handle = await fixture({
    handleAuth(request) {
      reached.push(new URL(request.url).pathname);
      return Promise.resolve(new Response("auth"));
    },
  });
  const spellings = [
    "/api/auth/admin/",
    "/api/auth/admin//ban-user",
    "/api/auth//admin",
    "/api/auth/./admin/ban-user",
    "/api/auth/%2E/admin/ban-user",
    "/api/auth/%2e%2e/auth/admin/ban-user",
    "/api/auth/admin%2fban-user",
    "/api/auth/admin%2Fban-user/",
    "/api/auth/%61%64%6d%69%6e/ban-user",
    "/api/auth/admin/x%0Ay",
    "/api/auth/admin/%E2%80%A8",
    "/api/auth/x/../admin/ban-user",
  ];
  for (const method of ["GET", "POST", "OPTIONS", "DELETE"]) {
    for (const path of spellings) {
      const init = method === "POST" ? { method, body: "{}" } : { method };
      expect((await handle(request(path, init))).status, `${method} ${path}`).toBe(404);
    }
  }
  expect(reached).toEqual([]);
  expect((await handle(request("/api/auth/get-session"))).status).toBe(200);
  expect(reached).toEqual(["/api/auth/get-session"]);
});

it("never serves the web page for an unknown /api or /rpc path, signed in or not", async () => {
  const handle = await fixture({ handleRest: () => Promise.resolve(null) });
  const paths = [
    "/api",
    "/api/",
    "/api/v1/posts",
    "/api/authx",
    "/rpc",
    "/rpc/",
    "/rpc/nothing/here",
    "/rpcx",
    "/rpc.json",
    "/%72pc/post/list",
    "/rpc%2F..%2Fevents%2Fmessages",
  ];
  for (const headers of [{}, sessionCookie, { cookie: "better-auth.session_token=stale" }]) {
    for (const path of paths) {
      const response = await handle(request(path, { headers }));
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).toBe("Not found");
    }
  }
});

it("routes /api/v1 to the REST handler behind Access, with the request id and response headers", async () => {
  const seen: { requestId: string; method: string; path: string }[] = [];
  const handle = await fixture({
    handleRest(request, requestId) {
      seen.push({ requestId, method: request.method, path: new URL(request.url).pathname });
      return Promise.resolve(Response.json({ route: "rest" }));
    },
  });
  for (const path of ["/api/v1", "/api/v1/games", "/api/v1/me/favorite-games/game-2"]) {
    const response = await handle(
      request(path, { method: path.endsWith("game-2") ? "PUT" : "GET" }),
    );
    expect(response.status, path).toBe(200);
    expect(await response.json(), path).toEqual({ route: "rest" });
    expect(response.headers.get("x-request-id"), path).toBeTruthy();
    expect(seen.at(-1)?.path, path).toBe(path);
    expect(seen.at(-1)?.requestId, path).toBe(response.headers.get("x-request-id"));
  }
  // No Access token: the REST surface is behind Access admission.
  const denied = await handle(
    request("/api/v1/games", { headers: { "cf-access-jwt-assertion": "" } }),
  );
  expect(denied.status).toBe(404);
});

it("bounds /api/v1 bodies with the small-request cap in the REST error format", async () => {
  let calls = 0;
  const handle = await fixture({
    handleRest() {
      calls += 1;
      return Promise.resolve(Response.json({ route: "rest" }));
    },
  });
  const envelope = {
    error: { code: "PAYLOAD_TOO_LARGE", message: "Payload too large." },
  };

  // A declared length over the cap is refused before any read.
  const declared = await handle(
    request("/api/v1/me/favorite-games/game-2", {
      method: "PUT",
      body: "x",
      headers: { "content-length": String(SMALL_BODY_MAX_BYTES + 1) },
    }),
  );
  expect(declared.status).toBe(413);
  expect(await declared.json()).toEqual(envelope);

  // A streamed body with no declared length is capped while reading.
  const streamed = await handle(
    new Request(new URL("/api/v1/me/favorite-games/game-2", origin), {
      method: "PUT",
      headers: accessHeaders,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(SMALL_BODY_MAX_BYTES + 1));
          controller.close();
        },
      }),
      duplex: "half",
    }),
  );
  expect(streamed.status).toBe(413);
  expect(await streamed.json()).toEqual(envelope);
  expect(calls).toBe(0);
});

it("keeps the REST appeal body small, declared, and open to a signed-out caller", async () => {
  let sessionLookups = 0;
  const received: string[] = [];
  const handle = await fixture({
    resolveSession: () => {
      sessionLookups += 1;
      return Promise.resolve({ kind: "authenticated", userId: "viewer" });
    },
    async handleRest(request) {
      received.push(await request.text());
      return Response.json({ route: "rest" });
    },
  });
  const appeal = (init: RequestInit) => request("/api/v1/appeals", { method: "POST", ...init });

  // A body without a declared length is refused.
  const lengthless = await handle(appeal({ body: "{}" }));
  expect(lengthless.status).toBe(411);
  expect(await lengthless.json()).toEqual({
    error: { code: "BAD_REQUEST", message: "Length required." },
  });
  const oversized = await handle(
    appeal({ body: "{}", headers: { "content-length": String(SMALL_BODY_MAX_BYTES + 1) } }),
  );
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toEqual({
    error: { code: "PAYLOAD_TOO_LARGE", message: "Payload too large." },
  });
  expect(received).toEqual([]);

  // A small declared body passes with no session lookup: no cookie, no session.
  expect((await handle(appeal({ body: "{}", headers: { "content-length": "2" } }))).status).toBe(
    200,
  );
  expect(received).toEqual(["{}"]);
  expect(sessionLookups).toBe(0);
});

it("admits only a profile-image PUT above the small REST cap, after a session check", async () => {
  let lookups = 0;
  const received: number[] = [];
  const handle = await fixture({
    resolveSession: () => {
      lookups += 1;
      return Promise.resolve({ kind: "authenticated", userId: "viewer" });
    },
    async handleRest(request) {
      received.push((await request.arrayBuffer()).byteLength);
      return Response.json({ route: "rest" });
    },
  });

  // A small image PUT is not gated by the worker; the REST app checks it.
  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "{}",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(200);
  expect(lookups).toBe(0);

  // An upload-sized one is admitted with a live session, up to the large-body ceiling.
  const large = "x".repeat(SMALL_BODY_MAX_BYTES + 1);
  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: large,
          headers: { ...sessionCookie, "content-length": String(large.length) },
        }),
      )
    ).status,
  ).toBe(200);
  expect(lookups).toBe(1);
  expect(received.at(-1)).toBe(large.length);

  expect(
    (
      await handle(
        request("/api/v1/me/images/banner", {
          method: "PUT",
          body: "x".repeat(LARGE_BODY_MAX_BYTES),
          headers: { ...sessionCookie, "content-length": String(LARGE_BODY_MAX_BYTES) },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await handle(
        request("/api/v1/me/images/banner", {
          method: "PUT",
          body: "x",
          headers: { ...sessionCookie, "content-length": String(LARGE_BODY_MAX_BYTES + 1) },
        }),
      )
    ).status,
  ).toBe(413);

  // Only PUT earns the large path: a DELETE image body stays small-capped.
  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "DELETE",
          body: large,
          headers: { ...sessionCookie, "content-length": String(large.length) },
        }),
      )
    ).status,
  ).toBe(413);

  // No session cookie and a stale session both refuse before dispatch.
  expect(
    (
      await handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: large,
          headers: { "content-length": String(large.length) },
        }),
      )
    ).status,
  ).toBe(401);
  const stale = await fixture({ resolveSession: () => Promise.resolve({ kind: "anonymous" }) });
  expect(
    (
      await stale(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: large,
          headers: { ...sessionCookie, "content-length": String(large.length) },
        }),
      )
    ).status,
  ).toBe(401);
});

it("admits only multipart POST /api/v1/posts above the small REST cap, sharing the upload slot", async () => {
  let notifyStarted!: () => void;
  let notifyFinished!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    notifyFinished = resolve;
  });
  const handle = await fixture({
    async handleRest(request) {
      if ((await request.arrayBuffer()).byteLength > SMALL_BODY_MAX_BYTES) {
        notifyStarted();
        await finish;
      }
      return new Response("rest");
    },
  });
  const large = SMALL_BODY_MAX_BYTES + 1;
  const post = (headers: Record<string, string>, path = "/api/v1/posts", length = large) =>
    request(path, {
      method: "POST",
      body: "x".repeat(length),
      headers: { ...headers, "content-length": String(length) },
    });
  const multipart = { "content-type": "multipart/form-data; boundary=x" };

  // Anything but a multipart post is small-capped; so is a multipart POST elsewhere.
  expect(
    (await handle(post({ ...sessionCookie, "content-type": "application/json" }))).status,
  ).toBe(413);
  expect((await handle(post({ ...sessionCookie, ...multipart }, "/api/v1/posts/x"))).status).toBe(
    413,
  );
  // A session is required, and the ceiling is the large-body one.
  expect((await handle(post(multipart))).status).toBe(401);
  expect(
    (
      await handle(
        post({ ...sessionCookie, ...multipart }, "/api/v1/posts", LARGE_BODY_MAX_BYTES + 1),
      )
    ).status,
  ).toBe(413);

  // One large upload at a time across profile images and posts.
  const pending = handle(post({ ...sessionCookie, ...multipart }));
  await started;
  expect(await afterSlotWait(handle(post({ ...sessionCookie, ...multipart })))).toBe(503);
  expect(
    await afterSlotWait(
      handle(
        request("/api/v1/me/images/avatar", {
          method: "PUT",
          body: "x".repeat(large),
          headers: { ...sessionCookie, "content-length": String(large) },
        }),
      ),
    ),
  ).toBe(503);
  notifyFinished();
  expect((await pending).status).toBe(200);
});

it("admits only multipart POST /api/v1/messages above the small REST cap, sharing the upload slot", async () => {
  let notifyStarted!: () => void;
  let notifyFinished!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    notifyFinished = resolve;
  });
  const handle = await fixture({
    async handleRest(request) {
      if ((await request.arrayBuffer()).byteLength > SMALL_BODY_MAX_BYTES) {
        notifyStarted();
        await finish;
      }
      return new Response("rest");
    },
  });
  const large = SMALL_BODY_MAX_BYTES + 1;
  const send = (
    headers: Record<string, string>,
    path = "/api/v1/messages",
    length = large,
    method = "POST",
  ) =>
    request(path, {
      method,
      body: "x".repeat(length),
      headers: { ...headers, "content-length": String(length) },
    });
  const multipart = { "content-type": "multipart/form-data; boundary=x" };

  // A JSON send, another path and another method keep the small cap.
  expect(
    (await handle(send({ ...sessionCookie, "content-type": "application/json" }))).status,
  ).toBe(413);
  expect(
    (await handle(send({ ...sessionCookie, ...multipart }, "/api/v1/messages/x"))).status,
  ).toBe(413);
  expect(
    (await handle(send({ ...sessionCookie, ...multipart }, "/api/v1/messages", large, "PUT")))
      .status,
  ).toBe(413);
  // A session is required, and the ceiling is the large-body one.
  expect((await handle(send(multipart))).status).toBe(401);
  expect(
    (
      await handle(
        send({ ...sessionCookie, ...multipart }, "/api/v1/messages", LARGE_BODY_MAX_BYTES + 1),
      )
    ).status,
  ).toBe(413);

  // One large upload at a time, across messages and posts.
  const pending = handle(send({ ...sessionCookie, ...multipart }));
  await started;
  expect(await afterSlotWait(handle(send({ ...sessionCookie, ...multipart })))).toBe(503);
  expect(
    await afterSlotWait(handle(send({ ...sessionCookie, ...multipart }, "/api/v1/posts"))),
  ).toBe(503);
  notifyFinished();
  expect((await pending).status).toBe(200);
});

it("refuses a cross-site large REST upload before the session lookup or the upload slot", async () => {
  let lookups = 0;
  let restCalls = 0;
  const handle = await fixture({
    resolveSession: () => {
      lookups += 1;
      return Promise.resolve({ kind: "authenticated", userId: "viewer" });
    },
    handleRest: () => {
      restCalls += 1;
      return Promise.resolve(new Response("rest"));
    },
  });
  const large = SMALL_BODY_MAX_BYTES + 1;
  const upload = (path: string, method: string, headers: Record<string, string>) =>
    request(path, {
      method,
      body: "x".repeat(large),
      headers: {
        ...sessionCookie,
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(large),
        ...headers,
      },
    });
  const targets = [
    ["/api/v1/posts", "POST"],
    ["/api/v1/messages", "POST"],
    ["/api/v1/me/images/avatar", "PUT"],
  ] as const;

  const crossSiteHeaders: Record<string, string>[] = [
    { origin: "https://other.example.test" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ];
  for (const headers of crossSiteHeaders) {
    for (const [path, method] of targets) {
      const response = await handle(upload(path, method, headers));
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: "FORBIDDEN", message: "Cross-origin writes are not allowed." },
      });
    }
  }
  expect(lookups).toBe(0);
  expect(restCalls).toBe(0);

  // The same origin, and a client that sends neither header, still upload.
  for (const [path, method] of targets) {
    expect((await handle(upload(path, method, { origin }))).status).toBe(200);
    expect((await handle(upload(path, method, { "sec-fetch-site": "same-origin" }))).status).toBe(
      200,
    );
  }
  expect(lookups).toBe(6);
});

it("bounds simultaneous large REST uploads and releases the slot after failure", async () => {
  let notifyStarted!: () => void;
  let notifyFinished!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    notifyFinished = resolve;
  });
  const handle = await fixture({
    async handleRest(request) {
      if ((await request.arrayBuffer()).byteLength > SMALL_BODY_MAX_BYTES) {
        notifyStarted();
        await finish;
        throw new Error("synthetic upload failure");
      }
      return new Response("small rest");
    },
  });
  const upload = () =>
    request("/api/v1/me/images/avatar", {
      method: "PUT",
      body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
      headers: { ...sessionCookie, "content-length": String(SMALL_BODY_MAX_BYTES + 1) },
    });
  const pending = handle(upload());
  await started;
  expect(await afterSlotWait(handle(upload()))).toBe(503);
  expect((await handle(request("/api/v1/me"))).status).toBe(200);
  notifyFinished();
  expect((await pending).status).toBe(500);
  // The slot is free again after the failure.
  expect((await handle(upload())).status).toBe(500);
});

it("hands media its key decoded once and otherwise exactly as sent", async () => {
  const seen: string[] = [];
  const ranges: (string | null)[] = [];
  const handle = await fixture({
    resolveMedia(key, _viewer, request) {
      seen.push(key);
      ranges.push(request.headers.get("range"));
      return Promise.resolve(
        new Response("part", { status: 206, headers: { "content-range": "bytes 0-3/10" } }),
      );
    },
  });
  for (const path of [
    "/media/a//b/./c%2Fd.webp",
    "/media/a%252Fb.webp",
    "/media/avatars/x.webp/",
    "/media/%41/%e2%82%ac.webp",
  ])
    await handle(request(path, { headers: sessionCookie }));
  const ranged = await handle(request("/media/posts/p.webp", { headers: { range: "bytes=0-3" } }));
  expect(seen).toEqual([
    "a//b/c/d.webp",
    "a%2Fb.webp",
    "avatars/x.webp/",
    "A/€.webp",
    "posts/p.webp",
  ]);
  expect(ranges.at(-1)).toBe("bytes=0-3");
  expect(ranged.status).toBe(206);
  expect(ranged.headers.get("content-range")).toBe("bytes 0-3/10");
});

it("never forwards a caller-supplied client address, and refuses an invalid edge address", async () => {
  const forwarded: Record<string, string | null> = {};
  const note = (name: string, request: Request) => {
    forwarded[name] = request.headers.get("x-mytuums-client-ip");
  };
  const handle = await fixture({
    handleAuth(request) {
      note("auth", request);
      return Promise.resolve(new Response("auth"));
    },
    handleRest(request) {
      note("rest", request);
      return Promise.resolve(new Response("rest"));
    },
    resolveMedia(_key, _viewer, request) {
      note("media", request);
      return Promise.resolve(new Response("media"));
    },
    streamMessageEvents(_userId, request) {
      note("events", request);
      return Promise.resolve(new Response("events"));
    },
    fetchAsset(request) {
      note("asset", request);
      return Promise.resolve(new Response("asset"));
    },
  });
  const spoofed = { "x-mytuums-client-ip": "198.51.100.2", ...sessionCookie };
  for (const path of [
    "/api/auth/get-session",
    "/api/v1/games",
    "/media/posts/p.webp",
    "/events/messages",
    "/assets/ok.js",
  ])
    expect((await handle(request(path, { headers: spoofed }))).status, path).toBe(200);
  expect(forwarded).toEqual({
    auth: "192.0.2.8",
    rest: "192.0.2.8",
    media: "192.0.2.8",
    events: "192.0.2.8",
    asset: "192.0.2.8",
  });
  const ipv6 = await handle(
    request("/api/v1/games", { headers: { "cf-connecting-ip": "2001:db8::1" } }),
  );
  expect(ipv6.status).toBe(200);
  expect(forwarded["rest"]).toBe("2001:db8::1");
  for (const bad of ["not-an-ip", "999.1.1.1", "192.0.2.8, 198.51.100.1"])
    for (const path of ["/api/auth/get-session", "/api/v1/games", "/media/p.webp", "/settings"])
      expect(
        (await handle(request(path, { headers: { ...spoofed, "cf-connecting-ip": bad } }))).status,
        `${bad} ${path}`,
      ).toBe(400);
});

it("refuses an upload-sized request when the session check is down, while pages still load", async () => {
  const handle = await fixture({ resolveSession: () => Promise.resolve({ kind: "unavailable" }) });
  const upload = request("/api/v1/me/images/avatar", {
    method: "PUT",
    body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
    headers: sessionCookie,
  });
  expect((await handle(upload)).status).toBe(503);
  expect((await handle(request("/settings", { headers: sessionCookie }))).status).toBe(200);
});

it("cancels an unread upload on every early refusal", async () => {
  const handle = await fixture();
  const refused = [
    ["/%E0%A4%A", 400, {}],
    ["/api/auth/admin/ban-user", 404, {}],
    ["/live", 405, {}],
    ["/media/p.webp", 405, {}],
    ["/events/messages", 405, sessionCookie],
    ["/settings", 405, {}],
    ["https://alternate.workers.dev/api/v1/posts", 404, {}],
    ["/api/v1/posts", 404, { "cf-access-jwt-assertion": "invalid" }],
    ["/api/v1/posts", 400, { "cf-connecting-ip": "nope" }],
    ["/api/v1/posts", 400, { "content-length": "-1" }],
    [
      "/api/v1/posts",
      401,
      {
        "content-type": "multipart/form-data; boundary=x",
        "content-length": String(SMALL_BODY_MAX_BYTES + 1),
      },
    ],
  ] as const;
  for (const [path, status, headers] of refused) {
    const { request: upload, state } = unreadBody(path, { headers });
    expect((await handle(upload)).status, path).toBe(status);
    expect(state.cancelled, path).toBe(true);
  }
});

it("streams the message events as they arrive and passes a client disconnect through", async () => {
  let upstreamCancelled = false;
  const handle = await fixture({
    streamMessageEvents: () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            // Never closes: a buffering boundary would wait for the end of this body.
            start(controller) {
              controller.enqueue(new TextEncoder().encode("retry: 5000\n\n"));
            },
            cancel() {
              upstreamCancelled = true;
            },
          }),
          { headers: { "content-type": "text/event-stream; charset=utf-8" } },
        ),
      ),
  });
  const response = await handle(request("/events/messages", { headers: sessionCookie }));
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  const reader = response.body?.getReader();
  const first: unknown = (await reader?.read())?.value;
  expect(first instanceof Uint8Array ? new TextDecoder().decode(first) : first).toBe(
    "retry: 5000\n\n",
  );
  await reader?.cancel();
  expect(upstreamCancelled).toBe(true);
});

it("answers 500 without details for anything a dependency throws, not only Errors", async () => {
  const events: object[] = [];
  // Typed as an Error for the lint rule, but a plain object at runtime: Hono only
  // routes real Errors to onError.
  const notAnError: Error = { name: "NotAnError", message: "token=private" };
  const handle = await fixture({
    handleRest: () => Promise.reject(notAnError),
    observe: (event) => {
      events.push(event);
    },
  });
  const response = await handle(request("/api/v1/games"));
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal server error");
  expectSecurityHeaders(response);
  expect(events).toEqual([
    {
      event: "request_failed",
      service: "server",
      requestId: response.headers.get("x-request-id"),
      method: "GET",
      route: "/api/v1/games",
      status: 500,
    },
  ]);
});

it("drops a forged client address where no edge address is required, so it never reaches the page code", async () => {
  const seen: string[] = [];
  const handle = await fixture({
    fetchAsset(request) {
      seen.push(request.headers.get("x-mytuums-client-ip") ?? "absent");
      return Promise.resolve(new Response("asset"));
    },
  });
  // A query string makes /health and /live ordinary pages, which still skip the edge-address check.
  for (const path of ["/health?x=1", "/live?x=1"])
    for (const edge of ["", "not-an-ip"]) {
      const forged = { ...sessionCookie, "cf-connecting-ip": edge };
      const response = await handle(
        request(path, { headers: { ...forged, "x-mytuums-client-ip": "198.51.100.2" } }),
      );
      expect(response.status, `${path} ${edge}`).toBe(200);
      expect(seen.splice(0), `${path} ${edge}`).toEqual(["absent"]);
    }
});

it("keeps every Set-Cookie header once on GET, HEAD and POST", async () => {
  const cookies = [
    "a=1; Path=/; HttpOnly",
    "b=2; Path=/",
    "c=3; Expires=Thu, 01 Jan 2032 00:00:00 GMT",
  ];
  const handle = await fixture({
    handleAuth() {
      const headers = new Headers();
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      return Promise.resolve(new Response("ok", { headers }));
    },
  });
  for (const method of ["GET", "HEAD", "POST"]) {
    const response = await handle(request("/api/auth/get-session", { method }));
    expect(response.headers.getSetCookie(), method).toEqual(cookies);
  }
});

it("refuses HEAD on the message stream without opening it", async () => {
  let opened = 0;
  const handle = await fixture({
    streamMessageEvents() {
      opened += 1;
      return Promise.resolve(new Response("stream"));
    },
  });
  const response = await handle(
    request("/events/messages", { method: "HEAD", headers: sessionCookie }),
  );
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("GET");
  expect(opened).toBe(0);
});

describe("maintenance mode", () => {
  it("answers 503 for every write and never reaches its handler", async () => {
    let authCalls = 0;
    let restCalls = 0;
    const handle = await fixture({
      writesBlocked: true,
      handleAuth() {
        authCalls += 1;
        return Promise.resolve(new Response("auth"));
      },
      handleRest() {
        restCalls += 1;
        return Promise.resolve(new Response("rest"));
      },
    });

    // Every unsafe REST method is a write, refused before a body byte is
    // buffered — including the large multipart profile upload.
    for (const [path, method] of [
      ["/api/v1/users/someone/follow", "PUT"],
      ["/api/v1/me/images/avatar", "PUT"],
      ["/api/v1/me/follow-requests/someone", "DELETE"],
      ["/api/v1/posts", "POST"],
      ["/api/v1/messages", "POST"],
      ["/api/v1/conversations/someone/read-cursor", "PUT"],
      ["/api/v1/posts/someone", "PATCH"],
      ["/api/v1/posts/someone", "DELETE"],
      ["/api/v1/posts/someone/likes", "PUT"],
      ["/api/v1/posts/someone/bookmarks", "DELETE"],
      ["/api/v1/feeds/global/snapshots", "POST"],
      ["/api/v1/link-cards", "POST"],
    ] as const) {
      const response = await handle(request(path, { method, body: "not read" }));
      expect(response.status, path).toBe(503);
      expect(response.headers.get("retry-after"), path).toBe(
        String(MAINTENANCE_RETRY_AFTER_SECONDS),
      );
      expect(await response.json(), path).toMatchObject({
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: maintenanceMessage,
          details: {
            reason: "writes-blocked",
            retryAfterSeconds: MAINTENANCE_RETRY_AFTER_SECONDS,
          },
        },
      });
    }

    for (const path of [
      "/api/auth/sign-in/email",
      "/api/auth/sign-up/email",
      "/api/auth/sign-out",
    ]) {
      const response = await handle(request(path, { method: "POST", body: "{}" }));
      expect(response.status, path).toBe(503);
      expect(await response.json(), path).toMatchObject({
        reason: "writes-blocked",
        message: maintenanceMessage,
      });
    }
    // Callbacks from a provider or an email, and passkey challenges, are GETs that write.
    for (const path of [
      "/api/auth/callback/google",
      "/api/auth/verify-email?token=x",
      "/api/auth/delete-user/callback?token=x",
      "/api/auth/passkey/generate-authenticate-options",
      "/api/auth/passkey/generate-register-options",
    ]) {
      expect((await handle(request(path))).status, path).toBe(503);
    }

    expect(authCalls).toBe(0);
    expect(restCalls).toBe(0);
  });

  it("keeps every read working", async () => {
    const handle = await fixture({
      writesBlocked: true,
      handleRest: () => Promise.resolve(Response.json({ route: "rest" })),
    });
    for (const path of [
      "/api/v1/me",
      "/api/v1/users/native",
      "/api/v1/users/native/followers",
      "/api/auth/get-session",
      "/media/posts/1.jpg",
      "/login",
      "/live",
      "/health",
    ]) {
      expect((await handle(request(path))).status, path).toBe(200);
    }
    expect((await handle(request("/events/messages", { headers: sessionCookie }))).status).toBe(
      200,
    );
  });

  it("changes nothing when the mode is off", async () => {
    const handle = await fixture({ writesBlocked: false });
    expect(
      (
        await handle(
          request("/api/v1/posts", { method: "POST", headers: sessionCookie, body: "{}" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (await handle(request("/api/auth/sign-in/email", { method: "POST", body: "{}" }))).status,
    ).toBe(200);
  });
});

describe("native bearer tokens", () => {
  const bearer = { authorization: "Bearer app.token" };

  function spies() {
    const calls = { auth: 0, rest: 0, session: 0, asset: 0, stream: 0 };
    const deps: Partial<WorkerRequestDependencies> = {
      handleAuth: () => {
        calls.auth += 1;
        return Promise.resolve(Response.json({ route: "auth" }));
      },
      handleRest: () => {
        calls.rest += 1;
        return Promise.resolve(Response.json({ route: "rest" }));
      },
      resolveSession: () => {
        calls.session += 1;
        return Promise.resolve({ kind: "authenticated", userId: "viewer" });
      },
      streamMessageEvents: () => {
        calls.stream += 1;
        return Promise.resolve(new Response("stream"));
      },
    };
    return { calls, deps };
  }

  it("is accepted on the REST API, media and the two session endpoints", async () => {
    const { calls, deps } = spies();
    const handle = await fixture(deps);
    const accepted: [string, string][] = [
      ["GET", "/api/v1/me"],
      ["POST", "/api/v1/native/sessions"],
      ["GET", "/media/posts/a.jpg"],
      ["GET", "/api/auth/get-session"],
      ["POST", "/api/auth/sign-out"],
    ];
    for (const [method, path] of accepted) {
      const response = await handle(request(path, { method, headers: bearer }));
      expect(response.status, `${method} ${path}`).toBe(200);
    }
    expect(calls).toMatchObject({ rest: 2, auth: 2, session: 1 });
  });

  it("resolves the login for media and for a large upload by its bearer token", async () => {
    const { calls, deps } = spies();
    const handle = await fixture({
      ...deps,
      resolveMedia: (_key, viewer) => Promise.resolve(new Response(`viewer:${viewer}`)),
    });
    const media = await handle(request("/media/messages/a.jpg", { headers: bearer }));
    expect(await media.text()).toBe("viewer:viewer");
    const upload = await handle(
      request("/api/v1/posts", {
        method: "POST",
        headers: {
          ...bearer,
          "content-type": "multipart/form-data; boundary=x",
          "content-length": String(SMALL_BODY_MAX_BYTES + 1),
        },
        body: "x".repeat(SMALL_BODY_MAX_BYTES + 1),
      }),
    );
    expect(upload.status).toBe(200);
    expect(calls.session).toBe(2);
  });

  it("is refused everywhere else, before any handler runs", async () => {
    const { calls, deps } = spies();
    const handle = await fixture(deps);
    const refused: [string, string][] = [
      ["GET", "/"],
      ["GET", "/settings/account"],
      ["GET", "/login"],
      ["GET", "/native/authorize"],
      ["GET", "/assets/ok.js"],
      ["GET", "/events/messages"],
      ["POST", "/api/auth/sign-up/email"],
      ["POST", "/api/auth/sign-in/email"],
      ["POST", "/api/auth/change-password"],
      ["POST", "/api/auth/change-email"],
      ["POST", "/api/auth/update-user"],
      ["POST", "/api/auth/delete-user"],
      ["POST", "/api/auth/two-factor/enable"],
      ["POST", "/api/auth/two-factor/disable"],
      ["GET", "/api/auth/passkey/generate-register-options"],
      // A stolen app token cannot see or end the account's web sessions.
      ["GET", "/api/auth/list-sessions"],
      ["POST", "/api/auth/revoke-session"],
      ["POST", "/api/auth/revoke-sessions"],
      ["POST", "/api/auth/revoke-other-sessions"],
      ["POST", "/api/auth/link-social"],
      // The allowed endpoints with the wrong method, and aliases of refused ones.
      ["GET", "/api/auth/sign-out"],
      ["POST", "/api/auth/get-session"],
      ["POST", "/api/auth/sign-out/../change-password"],
      ["POST", "/api/auth/sign-out/%2e%2e/change-password"],
      ["POST", "/api/auth/sign-out%2F..%2Fchange-password"],
      ["POST", "/api/auth/sign-out/extra"],
      // Minting more logins is for the browser session only.
      ["POST", "/api/v1/native/authorizations"],
      // So is the address that password resets go to.
      ["POST", "/api/v1/me/email-change"],
      ["POST", "/api/v1/me/email-change/approval"],
      ["POST", "/api/v1/me/email-change/approval/check"],
      ["POST", "/api/v1/me/email-change/confirmation"],
      ["POST", "/api/v1/me/email-change/"],
      ["POST", "/api/v1/me/x/../email-change%2Fconfirmation"],
    ];
    for (const [method, path] of refused) {
      const response = await handle(request(path, { method, headers: bearer }));
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json(), `${method} ${path}`).toMatchObject({
        error: { code: "FORBIDDEN" },
      });
    }
    expect(calls).toEqual({ auth: 0, rest: 0, session: 0, asset: 0, stream: 0 });
  });

  it("keeps the admin endpoints a plain 404", async () => {
    const { calls, deps } = spies();
    const handle = await fixture(deps);
    const response = await handle(
      request("/api/auth/admin/list-users", { method: "POST", headers: bearer }),
    );
    expect(response.status).toBe(404);
    expect(calls.auth).toBe(0);
  });

  it("refuses a request that carries both a session cookie and a bearer token", async () => {
    const { calls, deps } = spies();
    const handle = await fixture(deps);
    const headers = { ...bearer, cookie: "__Secure-better-auth.session_token=cookie.value" };
    for (const [method, path] of [
      ["GET", "/api/v1/me"],
      ["GET", "/media/posts/a.jpg"],
      ["GET", "/api/auth/get-session"],
      ["POST", "/api/auth/sign-out"],
    ]) {
      const response = await handle(request(path, { method, headers }));
      expect(response.status, `${method} ${path}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
    expect(calls).toEqual({ auth: 0, rest: 0, session: 0, asset: 0, stream: 0 });
  });

  it("reads the scheme as Better Auth does, and ignores other schemes", async () => {
    const { calls, deps } = spies();
    const handle = await fixture(deps);
    for (const authorization of ["bearer app.token", "BEARER app.token", "Bearer\tapp.token"]) {
      const response = await handle(request("/settings", { headers: { authorization } }));
      expect(response.status, authorization).toBe(403);
    }
    const basic = await handle(
      request("/api/v1/me", { headers: { authorization: "Basic dXNlcjpwYXNz" } }),
    );
    expect(basic.status).toBe(200);
    expect(calls.rest).toBe(1);
  });
});

describe("set-auth-token", () => {
  /** What Better Auth's bearer plugin adds to every response that sets the session cookie. */
  function leakyAuth(exposed: string | null): Partial<WorkerRequestDependencies> {
    return {
      handleAuth: () => {
        const headers = new Headers({ "set-auth-token": "session.signature" });
        headers.append("set-cookie", "better-auth.session_token=session.signature; HttpOnly");
        headers.append("set-cookie", "better-auth.last_used_login_method=email; Path=/");
        if (exposed !== null) headers.set("access-control-expose-headers", exposed);
        return Promise.resolve(Response.json({ ok: true }, { headers }));
      },
    };
  }

  it("never leaves an auth response, and the cookies stay", async () => {
    const handle = await fixture(leakyAuth("set-auth-token"));
    for (const [method, path] of [
      ["POST", "/api/auth/sign-in/email"],
      ["GET", "/api/auth/get-session"],
      ["POST", "/api/auth/two-factor/verify-totp"],
    ]) {
      const response = await handle(request(path, { method }));
      expect(response.headers.get("set-auth-token"), path).toBeNull();
      expect(response.headers.get("access-control-expose-headers"), path).toBeNull();
      expect(response.headers.getSetCookie(), path).toHaveLength(2);
      expect(await response.json()).toEqual({ ok: true });
    }
  });

  it("removes only its own name from a shared expose list", async () => {
    const handle = await fixture(leakyAuth("X-Other, set-auth-token, Retry-After"));
    const response = await handle(request("/api/auth/sign-in/email", { method: "POST" }));
    expect(response.headers.get("access-control-expose-headers")).toBe("X-Other, Retry-After");
    expect(response.headers.get("set-auth-token")).toBeNull();
  });
});

describe("POST /monitoring", () => {
  afterEach(() => vi.restoreAllMocks());

  function captureLogs() {
    return {
      error: vi.spyOn(console, "error").mockImplementation(() => {}),
      warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
      log: vi.spyOn(console, "log").mockImplementation(() => {}),
    };
  }
  const report = { level: "error", area: "react", action: "render" };
  const beacon = (body: string, headers: Record<string, string> = {}) =>
    request("/monitoring", {
      method: "POST",
      body,
      headers: { "content-type": "application/json", ...headers },
    });

  it.each(["error", "warn"] as const)(
    "logs a signed-out browser's %s during maintenance, and nothing about the person",
    async (level) => {
      const logs = captureLogs();
      const handle = await fixture({
        writesBlocked: true,
        resolveSession: () => Promise.reject(new Error("A report needs no session.")),
      });
      const response = await handle(
        beacon(
          JSON.stringify({
            ...report,
            level,
            route: "/users/private-handle?token=private-token",
            errorClass: "TypeError",
            message: "private-message",
          }),
          {
            cookie: "session=private-cookie",
            referer: "https://preview.example.test/private-referer",
            "user-agent": "private-agent",
          },
        ),
      );
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("strict-transport-security")).toContain("max-age=");
      expect(logs[level].mock.calls).toEqual([
        [
          {
            event: "client_error_reported",
            service: "web",
            level,
            area: "react",
            action: "render",
            route: "/users/*",
            errorClass: "TypeError",
          },
        ],
      ]);
      expect(logs[level === "error" ? "warn" : "error"]).not.toHaveBeenCalled();
      expect(logs.log).not.toHaveBeenCalled();
    },
  );

  it("accepts POST only", async () => {
    const handle = await fixture();
    for (const method of ["GET", "HEAD", "PUT", "OPTIONS"]) {
      const response = await handle(request("/monitoring", { method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it.each([
    ["another origin", { origin: "https://evil.example" }, 403],
    ["a cross-site page that withholds its origin", { "sec-fetch-site": "cross-site" }, 403],
    ["a sibling subdomain", { "sec-fetch-site": "same-site" }, 403],
    ["a form-friendly content type", { "content-type": "text/plain" }, 415],
    ["a content type that only starts like JSON", { "content-type": "application/jsonp" }, 415],
    ["our own page", { origin, "sec-fetch-site": "same-origin" }, 204],
    ["a JSON charset", { "content-type": "application/json; charset=utf-8" }, 204],
  ])("answers a report from %s", async (_name, headers, status) => {
    const logs = captureLogs();
    const consume = vi.fn(() =>
      Promise.resolve({ allowed: true, remaining: 1, retryAfterSeconds: 0 }),
    );
    const handle = await fixture({ rateLimiter: { consume } });
    expect((await handle(beacon(JSON.stringify(report), headers))).status).toBe(status);
    // A refused report costs its sender's address nothing: they did not choose to send it.
    const accepted = status === 204 ? 1 : 0;
    expect(consume).toHaveBeenCalledTimes(accepted);
    expect(logs.error).toHaveBeenCalledTimes(accepted);
  });

  it("refuses oversized, malformed and free-text reports without logging them", async () => {
    const logs = captureLogs();
    const handle = await fixture();
    const oversized = "x".repeat(CLIENT_ERROR_MAX_BYTES + 1);
    expect((await handle(beacon(oversized))).status).toBe(413);
    expect((await handle(beacon(oversized, { "content-length": "1" }))).status).toBe(413);
    expect(
      (await handle(beacon("{}", { "content-length": String(CLIENT_ERROR_MAX_BYTES + 1) }))).status,
    ).toBe(413);
    for (const body of [
      "",
      "not json",
      "[]",
      JSON.stringify({ ...report, action: "Could not load the post by bob" }),
      JSON.stringify({ ...report, code: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln" }),
    ])
      expect((await handle(beacon(body))).status, body).toBe(400);
    for (const spy of Object.values(logs)) expect(spy).not.toHaveBeenCalled();
  });

  it("limits each address, and still accepts reports when the counter is down", async () => {
    const logs = captureLogs();
    const seen: { key: string; policy: RateLimitPolicy }[] = [];
    const limited = await fixture({
      rateLimiter: {
        consume(key, policy) {
          seen.push({ key, policy });
          return Promise.resolve({ allowed: false, remaining: 0, retryAfterSeconds: 17 });
        },
      },
    });
    const refused = await limited(beacon(JSON.stringify(report)));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("17");
    expect(logs.error).not.toHaveBeenCalled();
    expect(seen).toEqual([
      {
        key: "clientError:ip:192.0.2.8",
        policy: { name: "clientError", limit: 60, windowMs: 60_000 },
      },
    ]);

    const down = await fixture({
      rateLimiter: { consume: () => Promise.reject(new Error("counter down")) },
    });
    expect((await down(beacon(JSON.stringify(report)))).status).toBe(204);
    expect(logs.error).toHaveBeenCalledTimes(1);
  });
});
