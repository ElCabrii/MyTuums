import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createPgWorker } from "./worker-harness.js";

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

beforeAll(async () => {
  worker = await createPgWorker();
  cookie = await worker.mintSessionCookie();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

it("serves an asset, a 404, a refused host, /live and a signed-out page without opening a connection", async () => {
  expect((await worker.fetch("/apple-touch-icon.png")).status).toBe(200);
  expect(await worker.settleWorkerConnections()).toBe(0);

  expect((await worker.fetch("/assets/missing.js")).status).toBe(404);
  expect(await worker.settleWorkerConnections()).toBe(0);

  const refused = await worker.fetchOrigin("https://evil.example/login");
  expect(refused.status).toBe(404);
  expect(await worker.settleWorkerConnections()).toBe(0);

  expect((await worker.fetch("/live")).status).toBe(200);
  expect(await worker.settleWorkerConnections()).toBe(0);

  const login = await worker.fetch("/login");
  expect(login.status).toBe(200);
  await login.text();
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("ships no provider SDK, image or HTTP library inside the Worker bundle", () => {
  // Wrangler's sourcemap names every bundled module; the non-empty check keeps
  // an absent map from passing the exclusion vacuously.
  expect(worker.bundleInputs.length).toBeGreaterThan(0);
  expect(
    worker.bundleInputs.filter((name) => /node_modules\/(?:@aws-sdk|sharp|undici)\//.test(name)),
  ).toEqual([]);
});

it("opens for /health, names the deployed release, and closes after the answer", async () => {
  const response = await worker.fetch("/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok", release: "0.10.7+f273c208" });
  expect(await worker.settleWorkerConnections()).toBe(0);
  expect(await (await worker.fetch("/live")).json()).toEqual({ status: "ok" });
});

it("opens for a signed-in API read, answers, and closes", async () => {
  const response = await worker.fetch("/api/v1/messages/unread-count", { headers: { cookie } });
  expect(response.status).toBe(200);
  const body = z.object({ unreadCount: z.number() }).parse(await response.json());
  expect(body.unreadCount).toBeGreaterThanOrEqual(0);
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("does not hold a connection while the message stream stays open", async () => {
  const response = await worker.fetch("/events/messages", { headers: { cookie } });
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  // The stream is still open: the request's database must already be closed.
  expect(await worker.settleWorkerConnections()).toBe(0);
  await reader?.cancel().catch(() => {});
});

it("refuses a malformed media path not with an outage", async () => {
  expect((await worker.fetch("/media/%E0%A4%A")).status).toBe(400);
  expect((await worker.fetch("/media/a%00b")).status).toBe(404);
  expect((await worker.fetch("/live")).status).toBe(200);
});

it("reads the session once for a large signed-in upload", async () => {
  const before = await worker.sessionReads();
  // Not an image, so the route refuses it; the session is read once either way.
  const body = new FormData();
  body.set("content", "padding");
  body.append(
    "attachments",
    new File([new Uint8Array(200_000)], "large.png", { type: "image/png" }),
  );
  const response = await worker.fetchForm(
    "/api/v1/posts",
    { origin: "https://mytuums.com", cookie },
    body,
  );
  expect(response.status).toBe(400);
  await response.text();
  expect(await worker.settleWorkerConnections()).toBe(0);
  expect((await worker.sessionReads()) - before).toBe(1);
});

it("leaves browser session renewal to the answer that also renews the cookie", async () => {
  // Two days old: past Better Auth's one-day renewal age, far from expiry.
  const expiry = async () =>
    (
      await worker.database.pool.query<{ expires_at: Date }>(
        "select expires_at from session where client_platform is null",
      )
    ).rows[0].expires_at.getTime();
  await worker.database.pool.query(
    `update session set updated_at = now() - interval '2 days',
                        expires_at = now() + interval '5 days'`,
  );
  const aged = await expiry();

  expect((await worker.fetch("/api/v1/me", { headers: { cookie } })).status).toBe(200);
  expect(await expiry()).toBe(aged);

  const renewed = await worker.fetch("/api/auth/get-session", { headers: { cookie } });
  expect(renewed.headers.get("set-cookie")).toMatch(/session_token=.*Max-Age=604800/);
  expect(await expiry()).toBeGreaterThan(aged);
});

it("answers a password reset before the mail is sent, and still sends it", async () => {
  const reset = await worker.fetch("/api/auth/request-password-reset", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://mytuums.com" },
    body: JSON.stringify({ email: "pg-worker@example.test" }),
  });
  expect(reset.status).toBe(200);
  // Waiting for the mail would tell a caller that the address has an account.
  expect(await worker.sentEmails()).toEqual([]);
  await expect
    .poll(() => worker.sentEmails(), { timeout: 5_000 })
    .toEqual(["pg-worker@example.test"]);
  expect(await worker.settleWorkerConnections()).toBe(0);
});

it("accepts a native login only as a bearer token, never as the browser's cookie", async () => {
  const origin = "https://mytuums.com";
  const json = (body: Record<string, string | null>) => ({
    method: "POST",
    body: JSON.stringify(body),
  });
  const verifier = "v".repeat(43);
  const authorization = json({
    platform: "ios",
    redirect_uri: "mytuums://auth/callback",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "state",
  });
  const headers = { origin, "content-type": "application/json" };
  const approved = await worker.fetch("/api/v1/native/authorizations", {
    ...authorization,
    headers: { ...headers, cookie },
  });
  const { redirectUrl } = z.object({ redirectUrl: z.string() }).parse(await approved.json());
  const exchanged = await worker.fetch("/api/v1/native/sessions", {
    ...json({
      code: new URL(redirectUrl).searchParams.get("code"),
      code_verifier: verifier,
      redirect_uri: "mytuums://auth/callback",
    }),
    headers,
  });
  const { token } = z.object({ token: z.string() }).parse(await exchanged.json());
  // Past the one-day extension age, so any accepted request would extend it.
  await worker.database.pool.query(
    `update session set expires_at = now() + interval '20 days' where client_platform is not null`,
  );
  const expiry = async () =>
    (
      await worker.database.pool.query<{ expires_at: Date }>(
        "select expires_at from session where client_platform is not null",
      )
    ).rows[0].expires_at.getTime();
  const aged = await expiry();

  const requests = {
    "/api/v1/me": undefined,
    "/events/messages": undefined,
    "/settings/account": undefined,
    "/api/v1/native/authorizations": authorization,
    "/api/auth/list-sessions": undefined,
    "/api/auth/passkey/generate-register-options": undefined,
    "/api/auth/update-user": json({ name: "PG Worker" }),
  };
  const statuses = async (sent: string) => {
    const answers: Record<string, number> = {};
    for (const [path, init] of Object.entries(requests)) {
      const response = await worker.fetch(path, {
        ...init,
        redirect: "manual",
        headers: { ...headers, cookie: sent },
      });
      answers[path] = response.status;
      await response.body?.cancel();
    }
    return answers;
  };

  const name = cookie.slice(0, cookie.indexOf("="));
  expect(name).toBe("__Secure-better-auth.session_token");
  // Better Auth trims cookie names, so a space before "=" is the same cookie to it.
  for (const sent of [`${name}=${token}`, `PARAGLIDE_LOCALE=fr; ${name} =${token}; theme=dark`]) {
    expect.soft(await statuses(sent), sent.replace(token, "<token>")).toEqual({
      "/api/v1/me": 401,
      "/events/messages": 401,
      "/settings/account": 302,
      "/api/v1/native/authorizations": 401,
      "/api/auth/list-sessions": 403,
      "/api/auth/passkey/generate-register-options": 403,
      "/api/auth/update-user": 403,
    });
  }
  expect.soft(await expiry(), "a refused login is not extended").toBe(aged);
  // Exempt on purpose: a native login may read itself, whichever way it is sent.
  const exempt = await worker.fetch("/api/auth/get-session", {
    headers: { cookie: `${name}=${token}` },
  });
  expect(exempt.status).toBe(200);
  expect(await exempt.json()).toMatchObject({ session: { clientPlatform: "ios" } });

  const bearer = { headers: { authorization: `Bearer ${token}` } };
  const own = await worker.fetch("/api/auth/get-session", bearer);
  expect(own.status).toBe(200);
  expect(await own.json()).toMatchObject({ session: { clientPlatform: "ios" } });
  expect((await worker.fetch("/api/v1/me", bearer)).status).toBe(200);
  expect(await expiry()).toBeGreaterThan(aged);

  expect(await statuses(cookie)).toEqual(
    Object.fromEntries(Object.keys(requests).map((path) => [path, 200])),
  );

  const ended = await worker.fetch("/api/auth/sign-out", {
    ...json({}),
    headers: { ...headers, ...bearer.headers },
  });
  expect(ended.status).toBe(200);
  expect((await worker.fetch("/api/v1/me", bearer)).status).toBe(401);
});

it("holds one connection however many uploads wait, and frees the slot when a connection is reset", async () => {
  const origin = "https://mytuums.com";
  const upload = (address: string) =>
    worker.startUpload({ origin, cookie, "cf-connecting-ip": address });
  const first = await upload("198.51.100.1");
  await expect.poll(() => worker.workerConnections()).toBe(1);
  // The first address holds the three uploads it may; the others are other people's.
  const waiting = await Promise.all(
    ["1", "1", "2", "3", "4"].map((n) => upload(`198.51.100.${n}`)),
  );
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await worker.workerConnections()).toBe(1);

  // Neither a waiting upload nor the one holding the slot may keep it.
  for (const upload of [...waiting, first]) upload.reset();
  const body = new FormData();
  body.append("attachments", new File([new Uint8Array(200_000)], "large.png"));
  const started = Date.now();
  const headers = { origin, cookie, "cf-connecting-ip": "198.51.100.1" };
  const next = await worker.fetchForm("/api/v1/posts", headers, body);
  expect(next.status).toBe(400);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(await worker.settleWorkerConnections()).toBe(0);
}, 60_000);
