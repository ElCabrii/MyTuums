import { expect, it } from "vitest";
import {
  RPC_MAX_BODY_BYTES,
  RPC_SMALL_BODY_BYTES,
  SIGNED_OUT_PATHS,
} from "@my-tuums/api/constants";
import {
  createWorkerRequestHandler,
  WORKER_AUTH_MAX_BODY_BYTES,
  type WorkerRequestDependencies,
} from "./worker-request-handler.js";
import { workerResponseHeaders } from "./worker-response-headers.js";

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

async function fixture(overrides: Partial<WorkerRequestDependencies> = {}) {
  const deps: WorkerRequestDependencies = {
    origin,
    authorizeAccess: (request) =>
      Promise.resolve(request.headers.get("cf-access-jwt-assertion") === "synthetic-access"),
    pingDb: () => Promise.resolve(),
    resolveSession: (request) =>
      Promise.resolve({
        kind: "authenticated",
        userId: "viewer",
        sessionId: request.headers.get("cookie") ?? "no-cookie",
      }),
    sessionCookieName: "better-auth.session_token",
    async authorizeAppClient(request) {
      return Response.json({ route: "authorize", body: await request.text() });
    },
    async handleAuth(request) {
      return Response.json({ route: "auth", body: await request.text() });
    },
    async handleRpc(request, requestId) {
      return Response.json({
        route: "rpc",
        requestId,
        body: await request.text(),
        ip: request.headers.get("x-mytuums-client-ip"),
      });
    },
    async handleClientApi(request, requestId) {
      return Response.json({
        route: "client",
        requestId,
        body: await request.text(),
        cookie: request.headers.get("cookie"),
      });
    },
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
          new Response("export {};", {
            headers: { "cache-control": "public, max-age=31536000, immutable" },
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
    observe() {},
    ...overrides,
  };
  return createWorkerRequestHandler(deps);
}

it("requires Access and the configured origin before every route, including health and assets", async () => {
  const handle = await fixture();
  for (const path of [
    "/live",
    "/health",
    "/api/auth/get-session",
    "/rpc/post/list",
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
  const handle = await fixture();
  const response = await handle(
    request("/rpc/post/list", {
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
    (await handle(request("/rpc/post/list", { headers: { "cf-connecting-ip": "" } }))).status,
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
  const upload = new Request(`${origin}/rpc/profile/uploadImage`, {
    method: "POST",
    headers: accessHeaders,
    body,
    duplex: "half",
  });
  expect((await handle(upload)).status).toBe(401);
  expect(cancelled).toBe(true);
});

it("caps declared and actual RPC bytes, including a falsely small Content-Length", async () => {
  const handle = await fixture();
  expect(
    (
      await handle(
        request("/rpc/post/create", {
          method: "POST",
          body: "x",
          headers: { "content-length": String(RPC_MAX_BODY_BYTES + 1) },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/rpc/post/create", {
          method: "POST",
          body: "x".repeat(RPC_SMALL_BODY_BYTES + 1),
          headers: { "content-length": "1" },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/rpc/post/create", {
          method: "POST",
          body: "ok",
          headers: { "content-length": "2" },
        }),
      )
    ).status,
  ).toBe(200);
});

it("serves the client surface without ambient credentials or CORS, under the RPC byte caps", async () => {
  const handle = await fixture();
  const response = await handle(
    request("/api/v1/me", {
      method: "POST",
      body: "{}",
      headers: {
        cookie: "better-auth.session_token=browser-session",
        origin: "https://attacker.example",
        "content-length": "2",
      },
    }),
  );
  expect(await response.json()).toMatchObject({ route: "client", cookie: null });
  expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual(
    [],
  );

  const declared = await handle(
    request("/api/v1/post/create", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(RPC_MAX_BODY_BYTES + 1) },
    }),
  );
  expect(declared.status).toBe(413);
  // The OpenAPI encoding's envelope is the error object itself, not RPC's `{ json }`.
  expect(await declared.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE", status: 413 });
  expect(
    (
      await handle(
        request("/api/v1/post/create", {
          method: "POST",
          body: "x".repeat(RPC_SMALL_BODY_BYTES + 1),
          headers: { "content-length": "1" },
        }),
      )
    ).status,
  ).toBe(413);

  let dispatched = false;
  const anonymous = await fixture({
    resolveSession: () => Promise.resolve({ kind: "anonymous" }),
    handleClientApi: () => {
      dispatched = true;
      return Promise.resolve(new Response("unexpected"));
    },
  });
  const upload = await anonymous(
    request("/api/v1/user/uploadImage", {
      method: "POST",
      body: "x".repeat(RPC_SMALL_BODY_BYTES + 1),
    }),
  );
  expect(upload.status).toBe(401);
  expect(dispatched).toBe(false);
});

it("answers apps below their platform floor with 426 and a stable code, and never refuses the web", async () => {
  const handle = await fixture({ minimumClientVersions: { android: "1.2.0" } });
  const call = (client?: string, path = "/api/v1/me") => {
    const headers = new Headers();
    if (client) headers.set("x-mytuums-client", client);
    const init: RequestInit = path.endsWith("/config")
      ? { method: "GET", headers }
      : { method: "POST", body: "{}", headers };
    return handle(request(path, init));
  };

  const outdated = await call("android/1.1.9 (119)");
  expect(outdated.status).toBe(426);
  expect(await outdated.json()).toMatchObject({
    code: "CLIENT_UPGRADE_REQUIRED",
    data: { code: "CLIENT_UPGRADE_REQUIRED", minimumVersion: "1.2.0" },
  });
  expect((await call("android/1.2.0 (120)")).status).toBe(200);
  expect((await call("ios/0.0.1 (1)")).status).toBe(200);
  expect((await call()).status).toBe(200);
  // An outdated app may still read the configuration that tells it to upgrade.
  expect((await call("android/1.0.0 (100)", "/api/v1/client/config")).status).toBe(200);

  const malformed = await call("android 1.2");
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ data: { code: "INVALID_CLIENT_HEADER" } });
});

const bearerToken = `${"a".repeat(32)}.${"b".repeat(43)}=`;

it("honours a bearer credential on /api/v1, /media and /events/messages only, as the session cookie", async () => {
  let streamedSession: string | null = null;
  const handle = await fixture({
    handleRpc: (request) =>
      Promise.resolve(
        Response.json({
          cookie: request.headers.get("cookie"),
          authorization: request.headers.get("authorization"),
        }),
      ),
    streamMessageEvents(_userId, sessionId) {
      streamedSession = sessionId;
      return Promise.resolve(new Response("stream"));
    },
  });
  const bearer = { authorization: `Bearer ${bearerToken}` };

  const client = await handle(
    request("/api/v1/me", {
      method: "POST",
      body: "{}",
      headers: { ...bearer, "content-length": "2" },
    }),
  );
  expect(await client.json()).toMatchObject({
    cookie: `better-auth.session_token=${bearerToken}`,
  });
  expect(await (await handle(request("/media/x.png", { headers: bearer }))).text()).toBe(
    "x.png:viewer",
  );
  await handle(request("/events/messages", { headers: bearer }));
  expect(streamedSession).toBe(`better-auth.session_token=${bearerToken}`);

  // /rpc and the page gate stay cookie-only: the header never reaches them.
  const rpc = await handle(
    request("/rpc/post/list", {
      method: "POST",
      body: "{}",
      headers: { ...bearer, "content-length": "2" },
    }),
  );
  expect(await rpc.json()).toEqual({ cookie: null, authorization: null });
  const page = await handle(request("/settings/account", { headers: bearer }));
  expect(page.status).toBe(302);
});

it("refuses a malformed bearer credential instead of treating it as anonymous", async () => {
  const handle = await fixture();
  const malformed = { authorization: "Bearer not-a-session-token" };
  const client = await handle(
    request("/api/v1/me", { method: "POST", body: "{}", headers: malformed }),
  );
  expect(client.status).toBe(401);
  expect(await client.json()).toMatchObject({ code: "UNAUTHORIZED" });
  expect((await handle(request("/media/x.png", { headers: malformed }))).status).toBe(401);
  expect((await handle(request("/events/messages", { headers: malformed }))).status).toBe(401);
});

it("issues app sign-in codes only to a same-origin top-level form navigation", async () => {
  const handle = await fixture();
  const navigation = {
    origin,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "content-type": "application/x-www-form-urlencoded",
  };
  const submit = (headers: Record<string, string>) =>
    handle(
      request("/api/app-auth/authorize", {
        method: "POST",
        body: "client_id=mytuums-android",
        headers: { "content-length": "25", ...headers },
      }),
    );

  expect(await (await submit(navigation)).json()).toMatchObject({ route: "authorize" });
  for (const refused of [
    { ...navigation, "sec-fetch-mode": "cors" }, // fetch() from page script
    { ...navigation, "sec-fetch-dest": "iframe" }, // a framed form
    { ...navigation, "sec-fetch-site": "cross-site" }, // another site's form
    { ...navigation, origin: "https://attacker.example" },
  ])
    expect((await submit(refused)).status).toBe(403);
  expect((await submit({ ...navigation, "content-type": "application/json" })).status).toBe(415);
  expect((await handle(request("/api/app-auth/authorize"))).status).toBe(405);
});

it("moves a browser that no app captured off the callback URL carrying the code", async () => {
  const handle = await fixture();
  const response = await handle(request("/app/callback/android?code=secret&state=s"));
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/authorize/complete");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
});

it("keeps appeal bodies small even when encoded or sent without a declared length", async () => {
  const handle = await fixture();
  expect(
    (await handle(request("/rpc/moderation%2FappealOpen", { method: "POST", body: "{}" }))).status,
  ).toBe(411);
  expect(
    (
      await handle(
        request("/rpc/moderation/appealOpen", {
          method: "POST",
          body: "{}",
          headers: { "content-length": String(RPC_SMALL_BODY_BYTES + 1) },
        }),
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await handle(
        request("/rpc/moderation/appealOpen", {
          method: "POST",
          body: "{}",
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

it("bounds simultaneous large uploads while allowing small RPCs and releases admission after failure", async () => {
  let notifyStarted!: () => void;
  let notifyFinished!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    notifyFinished = resolve;
  });
  const handle = await fixture({
    async handleRpc(request) {
      if ((await request.text()).length > RPC_SMALL_BODY_BYTES) {
        notifyStarted();
        await finish;
        throw new Error("synthetic upload failure");
      }
      return new Response("small RPC");
    },
  });
  const upload = () =>
    request("/rpc/profile/uploadImage", {
      method: "POST",
      body: "x".repeat(RPC_SMALL_BODY_BYTES + 1),
      headers: {
        cookie: "__Secure-better-auth.session_token=valid",
        "content-length": String(RPC_SMALL_BODY_BYTES + 1),
      },
    });
  const pending = handle(upload());
  await started;
  expect((await handle(upload())).status).toBe(503);
  expect((await handle(request("/rpc/post/list"))).status).toBe(200);
  notifyFinished();
  expect((await pending).status).toBe(500);
  expect((await handle(upload())).status).toBe(500);
});

it("fails media closed on a session outage while allowing only the page shell", async () => {
  const handle = await fixture({ resolveSession: () => Promise.resolve({ kind: "unavailable" }) });
  const headers = { cookie: "__Secure-better-auth.session_token=valid" };
  expect((await handle(request("/media/private.jpg", { headers }))).status).toBe(503);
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
  expect((await handle(request("/assets/ok.js"))).headers.get("cache-control")).toContain(
    "immutable",
  );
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
    handleRpc: () => Promise.reject(new Error("private SQL values")),
    observe: (event) => {
      events.push(event);
    },
  });
  const response = await handle(request("/rpc/post/list?token=private-capability"));
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal server error");
  expect(events).toEqual([
    { event: "request_failed", requestId: response.headers.get("x-request-id") },
  ]);
});

it("serves the app association files to anonymous fetchers as JSON, never redirected, and 404s unconfigured ones", async () => {
  const handle = await fixture({
    // A signed-out fetcher: the page gate would redirect it to /login.
    resolveSession: () => Promise.resolve({ kind: "anonymous" }),
    appAssociations: { assetLinks: '[{"relation":[]}]', appleAppSiteAssociation: null },
  });

  const links = await handle(request("/.well-known/assetlinks.json"));
  expect(links.status).toBe(200);
  expect(links.headers.get("content-type")).toBe("application/json");
  expect(links.headers.get("cache-control")).toBe("public, max-age=3600");
  expect(await links.text()).toBe('[{"relation":[]}]');

  expect((await handle(request("/.well-known/apple-app-site-association"))).status).toBe(404);
  expect((await handle(request("/.well-known/assetlinks.json", { method: "POST" }))).status).toBe(
    405,
  );
});
